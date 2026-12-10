/**
 * Open Waters — Bathymetry overlay + per-port Tides / Currents
 * Bathymetry uses a custom Leaflet layer that hosts MapLibre and syncs via jumpTo
 * (no maplibre-gl-leaflet bridge — that breaks on MapLibre v4 transform API).
 */
(function (global) {
  "use strict";

  const TIDES_EXTREMES = "https://api.openwaters.io/tides/extremes";
  const TIDES_TIMELINE = "https://api.openwaters.io/tides/timeline";
  const CURRENTS_EVENTS = "https://api.openwaters.io/currents/events";

  // Prefer already-loaded <script> from index.html; then same-origin files (no CDN — SW/CDN flakes)
  const ML_BUNDLES = [
    {
      css: "assets/Auto%20NtM%20Plotting/maplibre-gl.css?v=5.51",
      js: "assets/Auto%20NtM%20Plotting/maplibre-gl.js?v=5.51"
    }
  ];
  // Open Waters seascape tiles are 512px; Leaflet basemap tiles are 256px → MapLibre zoom = Leaflet zoom − 1
  const GL_ZOOM_OFFSET = 1;

  // ECDIS-like depth bands: deep/mid blues, pale green for shoals / very shallow (< ~10 m).
  // Elevation is negative underwater (terrarium DEM). Land (≥0) stays transparent.
  // Shoal threshold: depth_abs < 10 m → pale ECDIS green (#c5dfb8 family).
  const BATHY_COLOR_RELIEF = [
    "interpolate",
    ["linear"],
    ["elevation"],
    -10000, "#e8f4fc",
    -50.01, "#e8f4fc",
    -50, "#93c5fd",
    -20.01, "#93c5fd",
    -20, "#38bdf8",
    -10.01, "#38bdf8",
    -10, "#b9d6a8",
    -5.01, "#b9d6a8",
    -5, "#c8e0b6",
    -2.01, "#c8e0b6",
    -2, "#d5e9c6",
    -0.01, "#d5e9c6",
    0, "rgba(247,240,221,0)",
    2, "rgba(247,240,221,0)"
  ];

  let readyPromise = null;
  let OwGlLayerClass = null;

  function loadCss(href) {
    if (document.querySelector('link[data-ow-href="' + href + '"]')) return;
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    link.setAttribute("data-ow-ml", "1");
    link.setAttribute("data-ow-href", href);
    document.head.appendChild(link);
  }

  function loadScript(src, timeoutMs) {
    return new Promise((resolve, reject) => {
      const existing = document.querySelector('script[data-ow-src="' + src + '"]');
      if (existing) {
        if (existing.getAttribute("data-ow-loaded") === "1") return resolve();
        existing.addEventListener("load", () => resolve());
        existing.addEventListener("error", () => reject(new Error("Failed " + src)));
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error("Timeout loading MapLibre (" + Math.round((timeoutMs || 15000) / 1000) + "s)"));
      }, timeoutMs || 15000);
      const s = document.createElement("script");
      s.src = src;
      s.async = true;
      s.setAttribute("data-ow-src", src);
      s.onload = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        s.setAttribute("data-ow-loaded", "1");
        resolve();
      };
      s.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error("Failed to load " + src));
      };
      document.head.appendChild(s);
    });
  }

  function flashOwStatus(msg, isErr) {
    try {
      let el = document.getElementById("setsailOwLayerStatus");
      if (!el) {
        el = document.createElement("div");
        el.id = "setsailOwLayerStatus";
        el.setAttribute("role", "status");
        el.style.cssText =
          "position:absolute;top:56px;right:12px;z-index:950;max-width:min(320px,70vw);" +
          "padding:8px 10px;border-radius:8px;font:600 12px/1.35 system-ui,sans-serif;" +
          "pointer-events:none;box-shadow:0 8px 24px rgba(0,0,0,.45);transition:opacity .25s ease;";
        const host = document.getElementById("ntmMapContainer") || document.body;
        host.appendChild(el);
      }
      el.style.background = isErr ? "rgba(127,29,29,0.94)" : "rgba(8,47,73,0.94)";
      el.style.color = isErr ? "#fecaca" : "#e0f2fe";
      el.style.border = isErr ? "1px solid rgba(248,113,113,0.55)" : "1px solid rgba(56,189,248,0.45)";
      el.textContent = msg;
      el.style.opacity = "1";
      clearTimeout(el._hideTimer);
      el._hideTimer = setTimeout(() => {
        el.style.opacity = "0";
      }, isErr ? 8000 : 3200);
    } catch (e) {}
  }

  function ensureOwGlLayerClass() {
    if (OwGlLayerClass) return OwGlLayerClass;
    if (typeof L === "undefined") throw new Error("Leaflet required");

    OwGlLayerClass = L.Layer.extend({
      options: {
        style: null,
        opacity: 1,
        attribution: "Open Waters"
      },

      initialize: function (options) {
        L.setOptions(this, options);
      },

      onAdd: function (map) {
        this._map = map;
        // Overlay on the map container (NOT a CSS-transformed tile pane) so we fully own alignment.
        // Continuous jumpTo on move/zoom keeps Bathymetry locked to the basemap.
        // Depths / bathymetry must sit just above basemap tiles (200) and BELOW
        // Buoys / seamarks / notices / markers — never cover navigational marks.
        // Elevation contours use ecdisElevPane (above ECDIS land fill, below place labels).
        const paneName = this.options.pane || "owBathyPane";
        const paneZ = this.options.paneZIndex != null ? this.options.paneZIndex : 250;
        if (!map.getPane(paneName)) {
          const pane = map.createPane(paneName);
          pane.style.zIndex = paneZ;
          pane.style.pointerEvents = "none";
        } else {
          try {
            map.getPane(paneName).style.zIndex = paneZ;
            map.getPane(paneName).style.pointerEvents = "none";
          } catch (eZ) {}
        }
        const root = (this._container = L.DomUtil.create("div", "setsail-ow-gl-root leaflet-zoom-hide"));
        root.style.cssText =
          "position:absolute;left:0;top:0;width:100%;height:100%;" +
          "pointer-events:none;overflow:hidden;background:transparent;transform-origin:0 0;";
        map.getPane(paneName).appendChild(root);

        const center = map.getCenter();
        const glZoom = Math.max(0, map.getZoom() - GL_ZOOM_OFFSET);
        const lowEnd = !!(global._setsailLowEndMap);
        const dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;

        this._glMap = new global.maplibregl.Map({
          container: root,
          style: this.options.style,
          center: [center.lng, center.lat],
          zoom: glZoom,
          bearing: 0,
          pitch: 0,
          interactive: false,
          attributionControl: false,
          fadeDuration: 0,
          trackResize: false,
          antialias: false,
          // Match Leaflet noWrap:false — keep bathymetry continuous across ±180°
          renderWorldCopies: true,
          refreshExpiredTiles: true,
          maxTileCacheSize: lowEnd ? 64 : 160,
          pixelRatio: lowEnd ? Math.min(1, dpr) : Math.min(1.25, dpr)
        });

        this._syncRaf = 0;
        this._detailRaf = 0;
        this._lastSyncKey = "";
        this._boundSchedule = this._scheduleSync.bind(this);
        this._boundScheduleIdle = this._scheduleSyncIdle.bind(this);
        this._boundResize = this._resizeGl.bind(this);
        this._boundZoomAnim = this._handleZoomAnim.bind(this);

        // Continuous sync during pan — but progressive detail only after settle
        // (contours/labels on every move frame + route SVG = major hitch)
        map.on("move", this._boundSchedule);
        map.on("zoom", this._boundSchedule);
        map.on("moveend", this._boundScheduleIdle);
        map.on("zoomend", this._boundScheduleIdle);
        map.on("zoomanim", this._boundZoomAnim);
        map.on("resize", this._boundResize);
        map.on("viewreset", this._boundSchedule);

        this._glMap.on("load", () => {
          this._resizeGl();
          this._syncView(true);
          this._applyProgressiveDetail(map.getZoom());
        });
        this._glMap.on("error", (e) => {
          const msg = (e && e.error && e.error.message) || (e && e.message) || "tile/style error";
          console.warn("[SetSail] MapLibre error:", msg, e);
        });

        if (map.attributionControl && this.options.attribution) {
          map.attributionControl.addAttribution(this.options.attribution);
        }

        setTimeout(() => this._resizeGl(), 40);
        setTimeout(() => this._resizeGl(), 250);
      },

      onRemove: function (map) {
        map.off("move", this._boundSchedule);
        map.off("zoom", this._boundSchedule);
        map.off("moveend", this._boundScheduleIdle);
        map.off("zoomend", this._boundScheduleIdle);
        map.off("zoomanim", this._boundZoomAnim);
        map.off("resize", this._boundResize);
        map.off("viewreset", this._boundSchedule);
        if (this._syncRaf) {
          try { cancelAnimationFrame(this._syncRaf); } catch (e) {}
          this._syncRaf = 0;
        }
        if (this._detailRaf) {
          try { cancelAnimationFrame(this._detailRaf); } catch (e2) {}
          this._detailRaf = 0;
        }
        if (map.attributionControl && this.options.attribution) {
          map.attributionControl.removeAttribution(this.options.attribution);
        }
        try {
          if (this._glMap) {
            this._glMap.remove();
            this._glMap = null;
          }
        } catch (e) {}
        if (this._container && this._container.parentNode) {
          this._container.parentNode.removeChild(this._container);
        }
        this._container = null;
        this._map = null;
      },

      getMaplibreMap: function () {
        return this._glMap;
      },

      _glZoomFromLeaflet: function (leafletZoom) {
        const z = Number.isFinite(leafletZoom) ? leafletZoom : this._map.getZoom();
        return Math.max(0, z - GL_ZOOM_OFFSET);
      },

      _scheduleSync: function () {
        if (this._syncRaf) return;
        this._syncRaf = requestAnimationFrame(() => {
          this._syncRaf = 0;
          this._syncView(false);
        });
      },

      _scheduleSyncIdle: function () {
        this._scheduleSync();
        if (this._detailRaf) return;
        this._detailRaf = requestAnimationFrame(() => {
          this._detailRaf = 0;
          if (this._map) this._applyProgressiveDetail(this._map.getZoom());
        });
      },

      _handleZoomAnim: function (e) {
        // Keep MapLibre locked during Leaflet CSS zoom animation
        if (!this._glMap || !this._map || !e) return;
        try {
          const center = e.center || this._map.getCenter();
          const z = this._glZoomFromLeaflet(e.zoom);
          this._glMap.jumpTo({
            center: [center.lng, center.lat],
            zoom: z,
            bearing: 0,
            pitch: 0
          });
          this._lastSyncKey =
            center.lng.toFixed(5) + "," + center.lat.toFixed(5) + "," + z.toFixed(3);
        } catch (err) {}
      },

      _syncView: function (force) {
        if (!this._glMap || !this._map) return;
        try {
          // Pin GL container to the visible map viewport (cancels any pane CSS transform drift)
          const topLeft = this._map.containerPointToLayerPoint([0, 0]);
          L.DomUtil.setPosition(this._container, topLeft);

          const c = this._map.getCenter();
          const z = this._glZoomFromLeaflet(this._map.getZoom());
          const key = c.lng.toFixed(5) + "," + c.lat.toFixed(5) + "," + z.toFixed(3);
          if (!force && key === this._lastSyncKey) return;
          this._lastSyncKey = key;
          this._glMap.jumpTo({
            center: [c.lng, c.lat],
            zoom: z,
            bearing: 0,
            pitch: 0
          });
        } catch (e) {}
      },

      /** Progressive bathymetry detail: tint first, contours/labels/soundings as zoom rises. */
      _applyProgressiveDetail: function (leafletZoom) {
        if (!this._glMap || !this._glMap.getLayer) return;
        const z = Number(leafletZoom) || 0;
        const setVis = (id, vis) => {
          try {
            if (this._glMap.getLayer(id)) {
              this._glMap.setLayoutProperty(id, "visibility", vis ? "visible" : "none");
            }
          } catch (e) {}
        };
        // Always show color relief; unlock detail with zoom (faster tile budget at low z)
        setVis("ow-bathy-color-relief", true);
        setVis("ow-bathy-contours", z >= 5);
        setVis("ow-bathy-contour-labels", z >= 7);
        setVis("ow-bathy-soundings", z >= 10);
        try {
          if (this._glMap.getLayer("ow-bathy-color-relief")) {
            // Cap opacity so depth tint never visually smothers seamarks / light sectors above.
            this._glMap.setPaintProperty(
              "ow-bathy-color-relief",
              "color-relief-opacity",
              z < 4 ? 0.48 : z < 7 ? 0.56 : 0.62
            );
          }
        } catch (e) {}
      },

      _resizeGl: function () {
        if (!this._glMap || !this._map || !this._container) return;
        try {
          const size = this._map.getSize();
          this._container.style.width = size.x + "px";
          this._container.style.height = size.y + "px";
          this._glMap.resize();
          this._syncView(true);
        } catch (e) {}
      }
    });

    return OwGlLayerClass;
  }

  function ensureMapLibreReady() {
    if (readyPromise) return readyPromise;
    readyPromise = (async () => {
      if (typeof global.maplibregl === "undefined") {
        let lastErr = null;
        for (let i = 0; i < ML_BUNDLES.length; i++) {
          const b = ML_BUNDLES[i];
          try {
            loadCss(b.css);
            await loadScript(b.js, 18000);
            if (typeof global.maplibregl !== "undefined") break;
            lastErr = new Error("maplibregl global missing after " + b.js);
          } catch (err) {
            lastErr = err;
          }
        }
        if (typeof global.maplibregl === "undefined") {
          throw lastErr || new Error("MapLibre failed to load");
        }
      }
      // Self-hosted worker (avoids blob/CDN worker flakes)
      try {
        if (global.maplibregl && !global.maplibregl.workerUrl) {
          const workerUrl = new URL(
            "assets/Auto%20NtM%20Plotting/maplibre-gl-csp-worker.js",
            global.location.href
          ).href;
          global.maplibregl.workerUrl = workerUrl;
        }
      } catch (e) {}
      if (typeof L === "undefined") throw new Error("Leaflet required");
      ensureOwGlLayerClass();
    })().catch((err) => {
      readyPromise = null;
      throw err;
    });
    return readyPromise;
  }

  /**
   * Bathymetry overlay: ECDIS-like depth bands + subtle isobath borders + numerical labels.
   * Contours come from Open Waters Seascape vector tiles (MVT; MapLibre ≥5.14 also accepts MLT).
   */
  function buildBathymetryOverlayStyle() {
    return {
      version: 8,
      name: "SetSail Bathymetry overlay",
      glyphs: "https://tiles.openwaters.io/fonts/{fontstack}/{range}.pbf",
      sources: {
        "seascape-dem": {
          type: "raster-dem",
          tiles: ["https://tiles.openwaters.io/seascape/{z}/{x}/{y}.webp"],
          tileSize: 512,
          maxzoom: 14,
          encoding: "terrarium",
          attribution: "Open Waters Bathymetry"
        },
        "seascape-vector": {
          type: "vector",
          tiles: ["https://tiles.openwaters.io/seascape/{z}/{x}/{y}.pbf"],
          minzoom: 4,
          maxzoom: 15
        }
      },
      layers: [
        {
          id: "ow-transparent-bg",
          type: "background",
          paint: { "background-color": "rgba(0,0,0,0)" }
        },
        {
          id: "ow-bathy-color-relief",
          type: "color-relief",
          source: "seascape-dem",
          paint: {
            "color-relief-color": BATHY_COLOR_RELIEF,
            "color-relief-opacity": 0.58
          }
        },
        {
          id: "ow-bathy-contours",
          type: "line",
          source: "seascape-vector",
          "source-layer": "contours",
          filter: ["!=", ["get", "sys"], "ft"],
          minzoom: 5,
          layout: { "line-join": "round", "line-cap": "round" },
          paint: {
            "line-color": [
              "case",
              ["in", ["get", "depth_abs_m"], ["literal", [10, 20, 50]]],
              "rgba(15, 55, 90, 0.45)",
              "rgba(30, 70, 110, 0.32)"
            ],
            "line-width": [
              "interpolate",
              ["linear"],
              ["zoom"],
              4,
              ["case", ["in", ["get", "depth_abs_m"], ["literal", [10, 20, 50]]], 0.75, 0.4],
              11,
              ["case", ["in", ["get", "depth_abs_m"], ["literal", [10, 20, 50]]], 1.1, 0.6]
            ]
          }
        },
        {
          id: "ow-bathy-contour-labels",
          type: "symbol",
          source: "seascape-vector",
          "source-layer": "contours",
          filter: ["!=", ["get", "sys"], "ft"],
          minzoom: 7,
          layout: {
            "symbol-placement": "line",
            "symbol-spacing": 220,
            "text-field": ["to-string", ["coalesce", ["get", "depth_abs_m"], ["get", "depth_m"]]],
            "text-size": ["interpolate", ["linear"], ["zoom"], 6, 11, 10, 13, 14, 15],
            "text-font": ["Noto Sans Regular"],
            "text-letter-spacing": 0.04,
            "text-max-angle": 35,
            "text-padding": 12,
            "text-allow-overlap": false,
            "text-optional": true,
            "text-rotation-alignment": "map",
            "text-pitch-alignment": "viewport"
          },
          paint: {
            "text-color": "#082f49",
            "text-halo-color": "rgba(255, 255, 255, 0.95)",
            "text-halo-width": 2,
            "text-halo-blur": 0.15
          }
        },
        {
          id: "ow-bathy-soundings",
          type: "symbol",
          source: "seascape-vector",
          "source-layer": "soundings",
          minzoom: 10,
          layout: {
            "text-field": ["to-string", ["round", ["get", "depth_m"]]],
            "text-size": ["interpolate", ["linear"], ["zoom"], 9, 10, 13, 13],
            "text-font": ["Noto Sans Regular"],
            "text-padding": 10,
            "text-optional": true,
            "text-allow-overlap": false
          },
          paint: {
            "text-color": "#0c4a6e",
            "text-halo-color": "rgba(255, 255, 255, 0.9)",
            "text-halo-width": 1.5
          }
        }
      ]
    };
  }

  function waitForGlStyle(layer, timeoutMs) {
    return new Promise((resolve, reject) => {
      const gl = layer && layer.getMaplibreMap && layer.getMaplibreMap();
      if (!gl) {
        reject(new Error("MapLibre map not created"));
        return;
      }
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          gl.off("load", onLoad);
          gl.off("idle", onIdle);
          gl.off("error", onErr);
        } catch (e) {}
        if (err) reject(err);
        else resolve();
      };
      // Style "load" alone is too early (DEM/contours still streaming) — wait for idle.
      const onLoad = () => {};
      const onIdle = () => finish(null);
      const onErr = (e) => {
        const msg = (e && e.error && e.error.message) || (e && e.message) || "";
        const s = String(msg);
        // Tile stream errors shouldn't kill the overlay after style is accepted
        if (/Unimplemented type|Unable to parse the tile|Failed to load tile/i.test(s)) {
          console.warn("[SetSail] MapLibre tile warning:", s);
          return;
        }
        if (/raster-dem source can only|unsupported layer type|unknown layer type/i.test(s)) {
          finish(new Error(s || "MapLibre style error"));
        }
      };
      const timer = setTimeout(() => {
        try {
          // Prefer success if anything rendered; avoid infinite spinner
          if (gl.isStyleLoaded && gl.isStyleLoaded()) finish(null);
          else finish(null); // still show layer; tiles may continue streaming
        } catch (e) {
          finish(null);
        }
      }, timeoutMs || 12000);
      try {
        if (gl.loaded && gl.loaded() && gl.areTilesLoaded && gl.areTilesLoaded()) {
          finish(null);
          return;
        }
      } catch (e) {}
      gl.on("load", onLoad);
      gl.on("idle", onIdle);
      gl.on("error", onErr);
    });
  }

  /**
   * Bathymetry ready = style + DEM/vector tiles + (when zoom allows) isobath numeral labels painted.
   * Labels layer minzoom is 7 — below that we wait for contours/color-relief idle only.
   */
  function waitForBathymetryReady(layer, timeoutMs) {
    return new Promise((resolve) => {
      const gl = layer && layer.getMaplibreMap && layer.getMaplibreMap();
      if (!gl) {
        resolve();
        return;
      }
      let settled = false;
      let pollTimer = null;
      let idleArmed = false;
      const LABEL_LAYER = "ow-bathy-contour-labels";
      const CONTOUR_LAYER = "ow-bathy-contours";
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        if (pollTimer) clearInterval(pollTimer);
        try {
          gl.off("idle", onIdle);
          gl.off("data", onData);
          gl.off("error", onErr);
        } catch (e) {}
        resolve();
      };
      const labelsExpected = () => {
        try {
          return (typeof gl.getZoom === "function" ? gl.getZoom() : 0) >= 7;
        } catch (e) {
          return false;
        }
      };
      const countLabelFeatures = () => {
        try {
          if (!gl.getLayer || !gl.getLayer(LABEL_LAYER)) return 0;
          const feats = gl.queryRenderedFeatures
            ? gl.queryRenderedFeatures({ layers: [LABEL_LAYER] })
            : [];
          return feats && feats.length ? feats.length : 0;
        } catch (e) {
          return 0;
        }
      };
      const countContourFeatures = () => {
        try {
          if (!gl.getLayer || !gl.getLayer(CONTOUR_LAYER)) return 0;
          const feats = gl.queryRenderedFeatures
            ? gl.queryRenderedFeatures({ layers: [CONTOUR_LAYER] })
            : [];
          return feats && feats.length ? feats.length : 0;
        } catch (e) {
          return 0;
        }
      };
      const tilesReady = () => {
        try {
          if (gl.isStyleLoaded && !gl.isStyleLoaded()) return false;
          if (gl.areTilesLoaded && !gl.areTilesLoaded()) return false;
          return true;
        } catch (e) {
          return false;
        }
      };
      let emptyViewStreak = 0;
      const isFullyReady = () => {
        if (!tilesReady() || !idleArmed) return false;
        const contours = countContourFeatures();
        if (labelsExpected()) {
          const labels = countLabelFeatures();
          if (labels > 0) return true;
          // Deep ocean / no contour geometry in view — nothing to label; don't spin forever
          if (contours === 0) {
            emptyViewStreak++;
            return emptyViewStreak >= 6; // ~2.4s of empty idle polls
          }
          emptyViewStreak = 0;
          return false;
        }
        // Below label minzoom (7): DEM + contour lines idle is the full layer for this zoom
        return contours > 0 || (gl.loaded && gl.loaded());
      };
      const onIdle = () => {
        idleArmed = true;
        if (isFullyReady()) finish();
      };
      const onData = (e) => {
        // Keep spinner until vector/DEM tiles for bathymetry settle
        if (e && e.dataType === "source" && e.isSourceLoaded && tilesReady()) {
          try {
            gl.once("idle", onIdle);
          } catch (err) {}
        }
      };
      const onErr = (e) => {
        const msg = (e && e.error && e.error.message) || (e && e.message) || "";
        const s = String(msg);
        if (/Unimplemented type|Unable to parse the tile|Failed to load tile/i.test(s)) {
          console.warn("[SetSail] Bathymetry tile warning:", s);
          return;
        }
      };
      const hardTimer = setTimeout(() => finish(), timeoutMs || 45000);
      pollTimer = setInterval(() => {
        if (isFullyReady()) finish();
      }, 400);
      try {
        gl.on("idle", onIdle);
        gl.on("data", onData);
        gl.on("error", onErr);
        if (tilesReady()) {
          idleArmed = true;
          if (isFullyReady()) finish();
        }
      } catch (e) {
        finish();
      }
    });
  }

  function wireGlLayerResize(layer, map) {
    if (!layer || !map) return;
    const kick = () => {
      try {
        if (typeof layer._resizeGl === "function") layer._resizeGl();
        else {
          const gl = layer.getMaplibreMap && layer.getMaplibreMap();
          if (gl && typeof gl.resize === "function") gl.resize();
        }
        map.invalidateSize({ animate: false });
      } catch (e) {}
    };
    setTimeout(kick, 40);
    setTimeout(kick, 280);
  }

  function createMapLibreLayer(style, attribution, extraOpts) {
    const Cls = ensureOwGlLayerClass();
    return new Cls(Object.assign({
      style: style,
      attribution: attribution || "Open Waters"
    }, extraOpts || {}));
  }

  async function createBathymetryLayer() {
    await ensureMapLibreReady();
    return createMapLibreLayer(buildBathymetryOverlayStyle(), "Open Waters Bathymetry");
  }

  /* ── ECDIS land elevation contours (lines + m labels only; no land recolor) ── */
  const ML_CONTOUR_SRC = "assets/Auto%20NtM%20Plotting/maplibre-contour.min.js?v=5.223";
  const ECDIS_ELEV_MIN_ZOOM = 9; // Leaflet zoom — keep light at overview
  let _mlContourReady = null;
  let _elevDemSource = null;
  let _ecdisElevLayer = null;
  let _ecdisElevWanted = false;
  let _ecdisElevBusy = null;

  function ensureMaplibreContour() {
    if (global.mlcontour) return Promise.resolve();
    if (_mlContourReady) return _mlContourReady;
    _mlContourReady = loadScript(ML_CONTOUR_SRC, 20000).then(() => {
      if (!global.mlcontour) throw new Error("mlcontour global missing");
    }).catch((err) => {
      _mlContourReady = null;
      throw err;
    });
    return _mlContourReady;
  }

  function buildEcdisElevationContourStyle(demSource) {
    // Contours generated client-side from Terrarium DEM (AWS Tilezen / Joerd).
    // Land fill stays ECDIS #EFB562 — we only draw brown isolines + metre labels.
    const contourTiles = demSource.contourProtocolUrl({
      multiplier: 1,
      thresholds: {
        // MapLibre zoom (≈ Leaflet − 1): minor / major intervals in metres
        8: [200, 1000],
        9: [100, 500],
        10: [50, 200],
        11: [50, 200],
        12: [20, 100],
        13: [20, 100],
        14: [10, 50],
        15: [10, 50]
      },
      elevationKey: "ele",
      levelKey: "level",
      contourLayer: "contours"
    });
    return {
      version: 8,
      name: "SetSail ECDIS land elevation contours",
      glyphs: "https://tiles.openwaters.io/fonts/{fontstack}/{range}.pbf",
      sources: {
        "ecdis-elev-contours": {
          type: "vector",
          tiles: [contourTiles],
          maxzoom: 15
        }
      },
      layers: [
        {
          id: "ow-transparent-bg",
          type: "background",
          paint: { "background-color": "rgba(0,0,0,0)" }
        },
        {
          id: "ecdis-elev-lines",
          type: "line",
          source: "ecdis-elev-contours",
          "source-layer": "contours",
          // Skip sea-level / underwater — land elevations only
          filter: [">", ["get", "ele"], 0],
          minzoom: 8,
          layout: { "line-join": "round", "line-cap": "round" },
          paint: {
            "line-color": [
              "match",
              ["get", "level"],
              1, "rgba(90, 61, 40, 0.55)",
              "rgba(90, 61, 40, 0.32)"
            ],
            "line-width": [
              "interpolate",
              ["linear"],
              ["zoom"],
              8, ["match", ["get", "level"], 1, 0.7, 0.35],
              12, ["match", ["get", "level"], 1, 1.15, 0.55],
              15, ["match", ["get", "level"], 1, 1.35, 0.7]
            ]
          }
        },
        {
          id: "ecdis-elev-labels",
          type: "symbol",
          source: "ecdis-elev-contours",
          "source-layer": "contours",
          filter: ["all", [">", ["get", "ele"], 0], [">", ["get", "level"], 0]],
          minzoom: 9,
          layout: {
            "symbol-placement": "line",
            "symbol-spacing": 260,
            "text-field": ["concat", ["to-string", ["get", "ele"]], " m"],
            "text-size": ["interpolate", ["linear"], ["zoom"], 9, 10, 13, 12, 15, 13],
            "text-font": ["Noto Sans Regular"],
            "text-letter-spacing": 0.02,
            "text-max-angle": 30,
            "text-padding": 14,
            "text-allow-overlap": false,
            "text-optional": true,
            "text-rotation-alignment": "map",
            "text-pitch-alignment": "viewport"
          },
          paint: {
            "text-color": "#5A3D28",
            "text-halo-color": "rgba(239, 181, 98, 0.92)",
            "text-halo-width": 1.6,
            "text-halo-blur": 0.1
          }
        }
      ]
    };
  }

  async function createEcdisElevationContourLayer() {
    await ensureMapLibreReady();
    await ensureMaplibreContour();
    if (!_elevDemSource) {
      _elevDemSource = new global.mlcontour.DemSource({
        // Global Terrarium DEM (land elevation). Oceans ≈ 0 → filtered out in style.
        url: "https://elevation-tiles-prod.s3.amazonaws.com/terrarium/{z}/{x}/{y}.png",
        encoding: "terrarium",
        maxzoom: 13,
        worker: true,
        cacheSize: 72,
        timeoutMs: 10000
      });
      _elevDemSource.setupMaplibre(global.maplibregl);
    }
    return createMapLibreLayer(
      buildEcdisElevationContourStyle(_elevDemSource),
      "Land elevation contours · AWS Terrarium",
      { pane: "ecdisElevPane", paneZIndex: 360 }
    );
  }

  /**
   * Auto-managed with ECDIS basemap: show contour lines only when zoomed in (z ≥ 9).
   * Does not alter ECDIS land/water colors — isolines + metre labels only.
   */
  async function syncEcdisLandElevationContours(map, ecdisOn) {
    _ecdisElevWanted = !!ecdisOn;
    if (!map) return false;
    const z = map.getZoom ? map.getZoom() : 0;
    const shouldShow = _ecdisElevWanted && z >= ECDIS_ELEV_MIN_ZOOM;

    if (!shouldShow) {
      try {
        if (_ecdisElevLayer && map.hasLayer(_ecdisElevLayer)) map.removeLayer(_ecdisElevLayer);
      } catch (eRm) {}
      return false;
    }

    if (_ecdisElevBusy) return _ecdisElevBusy;
    _ecdisElevBusy = (async () => {
      try {
        if (!_ecdisElevLayer) {
          _ecdisElevLayer = await createEcdisElevationContourLayer();
        }
        if (!_ecdisElevWanted) return false;
        const z2 = map.getZoom ? map.getZoom() : 0;
        if (z2 < ECDIS_ELEV_MIN_ZOOM) return false;
        if (!map.hasLayer(_ecdisElevLayer)) {
          _ecdisElevLayer.addTo(map);
          wireGlLayerResize(_ecdisElevLayer, map);
        } else {
          try {
            if (typeof _ecdisElevLayer._applyProgressiveDetail === "function") {
              _ecdisElevLayer._applyProgressiveDetail(z2);
            }
            if (typeof _ecdisElevLayer._resizeGl === "function") _ecdisElevLayer._resizeGl();
          } catch (eSync) {}
        }
        return true;
      } catch (err) {
        console.warn("[SetSail] ECDIS elevation contours failed:", err);
        return false;
      } finally {
        _ecdisElevBusy = null;
      }
    })();
    return _ecdisElevBusy;
  }

  const TIDES_STATIONS = "https://api.openwaters.io/tides/stations";
  const ALMANAC_ESM = "https://cdn.jsdelivr.net/npm/@openwaters/almanac@0.8.0/+esm";
  const OW_PORT_HUBS = [
    [1.26, 103.85], [51.5, 0.1], [40.7, -74.0], [35.65, 139.75],
    [22.3, 114.17], [-33.85, 151.2], [25.0, 55.3], [53.55, 9.97],
    [31.2, 121.5], [-23.95, -46.3], [-6.1, 106.88], [13.7, 100.5],
    [37.8, -122.4], [48.4, -4.5], [41.0, 28.98], [25.77, -80.18],
    [35.1, 129.04], [19.07, 72.87], [-36.84, 174.76], [1.15, 104.0],
    [33.75, -118.25], [51.95, 1.32], [22.61, 120.29], [24.83, 66.97],
    [51.95, 4.14], [29.73, -95.12], [6.94, 79.84], [-20.31, 118.58],
    [36.14, -5.43], [18.95, 72.95], [36.07, 120.32], [-33.85, 18.43]
  ];

  let almanacModPromise = null;
  let owPortsExpandPromise = null;

  function escHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  /** Always English nautical formatting; optional IANA tz or lon-based local offset. */
  function formatOwTime(iso, opts, tzCtx) {
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return String(iso || "");
      const base = Object.assign(
        { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false },
        opts || {}
      );
      const tz = resolvePortTimeZone(tzCtx);
      if (tz && tz.iana) {
        return d.toLocaleString("en-GB", Object.assign({}, base, { timeZone: tz.iana }));
      }
      if (tz && Number.isFinite(tz.offsetMin)) {
        const shifted = new Date(d.getTime() + tz.offsetMin * 60000);
        return shifted.toLocaleString("en-GB", Object.assign({}, base, { timeZone: "UTC" }));
      }
      return d.toLocaleString("en-GB", base);
    } catch (e) {
      return String(iso || "");
    }
  }

  function resolvePortTimeZone(tzCtx) {
    if (!tzCtx) return null;
    if (typeof tzCtx === "string" && tzCtx.trim()) return { iana: tzCtx.trim() };
    const iana = tzCtx.timezone || tzCtx.tz || "";
    if (iana) return { iana: String(iana) };
    const lon = Number(tzCtx.lon != null ? tzCtx.lon : tzCtx.longitude);
    if (Number.isFinite(lon)) {
      return { offsetMin: Math.round(lon / 15) * 60 };
    }
    return null;
  }

  function portDayStartUtc(dateStr, tzCtx) {
    const ymd = String(dateStr || "").slice(0, 10);
    const tz = resolvePortTimeZone(tzCtx);
    if (tz && tz.iana) {
      // Binary-search UTC instant of local midnight for ymd in IANA zone
      let lo = Date.parse(ymd + "T00:00:00Z") - 14 * 3600000;
      let hi = Date.parse(ymd + "T00:00:00Z") + 14 * 3600000;
      for (let i = 0; i < 40; i++) {
        const mid = Math.floor((lo + hi) / 2);
        const parts = new Intl.DateTimeFormat("en-CA", {
          timeZone: tz.iana,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false
        }).formatToParts(new Date(mid));
        const get = (t) => (parts.find((p) => p.type === t) || {}).value;
        const localYmd = get("year") + "-" + get("month") + "-" + get("day");
        const localMin = Number(get("hour")) * 60 + Number(get("minute"));
        if (localYmd < ymd || (localYmd === ymd && localMin > 0)) hi = mid;
        else if (localYmd > ymd) lo = mid;
        else if (localMin === 0) return new Date(mid);
        else hi = mid;
      }
      return new Date(lo);
    }
    const offsetMin = tz && Number.isFinite(tz.offsetMin) ? tz.offsetMin : 0;
    return new Date(Date.parse(ymd + "T00:00:00Z") - offsetMin * 60000);
  }

  function minutesOfDayInTz(date, tzCtx) {
    const tz = resolvePortTimeZone(tzCtx);
    if (tz && tz.iana) {
      const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: tz.iana,
        hour: "2-digit",
        minute: "2-digit",
        hour12: false
      }).formatToParts(date);
      const get = (t) => Number((parts.find((p) => p.type === t) || {}).value);
      return get("hour") * 60 + get("minute");
    }
    const offsetMin = tz && Number.isFinite(tz.offsetMin) ? tz.offsetMin : 0;
    const shifted = new Date(date.getTime() + offsetMin * 60000);
    return shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
  }

  function localYmdInTz(date, tzCtx) {
    const tz = resolvePortTimeZone(tzCtx);
    if (tz && tz.iana) {
      return new Intl.DateTimeFormat("en-CA", {
        timeZone: tz.iana,
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
      }).format(date);
    }
    const offsetMin = tz && Number.isFinite(tz.offsetMin) ? tz.offsetMin : 0;
    const shifted = new Date(date.getTime() + offsetMin * 60000);
    return shifted.toISOString().slice(0, 10);
  }

  function formatSpeed(speed) {
    const n = Number(speed);
    if (!Number.isFinite(n)) return "—";
    const abs = Math.abs(n);
    if (abs < 0.05) return "0.0 kn";
    return abs.toFixed(1) + " kn";
  }

  function kindLabel(kind) {
    const k = String(kind || "").toLowerCase();
    if (k === "maxflood") return "Max flood";
    if (k === "maxebb") return "Max ebb";
    if (k === "slack") return "Slack";
    return kind || "Event";
  }

  function isoDayStart(d) {
    const x = new Date(d);
    x.setHours(0, 0, 0, 0);
    return x;
  }

  function toIsoZ(d) {
    return new Date(d).toISOString();
  }

  function haversineKm(lat1, lon1, lat2, lon2) {
    const R = 6371;
    const toR = (d) => (d * Math.PI) / 180;
    const dLat = toR(lat2 - lat1);
    const dLon = toR(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toR(lat1)) * Math.cos(toR(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function portLatLon(port) {
    const coords = (port && (port.approachCoords || port.coords)) || [];
    return { lat: Number(coords[0]), lon: Number(coords[1]) };
  }

  function emptyInfo(msg) {
    return (
      '<div class="ss-port-empty"><p>' +
      escHtml(msg || "No information found for this port.") +
      "</p></div>"
    );
  }

  function renderTidesTableHtml(data, tzCtx) {
    const extremes = (data && (data.extremes || data.events)) || [];
    if (!extremes.length) {
      return emptyInfo("Tide information for this port was not found in Open Waters.");
    }
    const station = (data && data.station && data.station.name) || "";
    const rows = extremes.map((e) => {
      const label = e.label || (e.high ? "High" : e.low ? "Low" : "—");
      const level = Number.isFinite(Number(e.level)) ? Number(e.level).toFixed(2) : "—";
      const cls = e.high || /high/i.test(label) ? "hi" : "lo";
      return (
        "<tr class=\"" + cls + "\"><td>" + escHtml(label) + "</td><td>" +
        escHtml(formatOwTime(e.time, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }, tzCtx)) +
        "</td><td>" + escHtml(level) + "</td></tr>"
      );
    }).join("");
    return (
      (station ? '<div class="ss-port-meta">' + escHtml(station) + " · local time</div>" : '<div class="ss-port-meta">Local time</div>') +
      '<div class="ss-port-table-wrap"><table class="ss-port-table"><thead><tr><th></th><th>Time</th><th>m</th></tr></thead><tbody>' +
      rows +
      "</tbody></table></div>"
    );
  }

  function renderCurrentsTableHtml(data, tzCtx) {
    const events = (data && data.events) || [];
    if (!events.length) {
      return emptyInfo("Current information for this port was not found in Open Waters.");
    }
    const rows = events.map((e) => {
      const dir = Number.isFinite(Number(e.direction)) ? Math.round(Number(e.direction)) + "°" : "—";
      return (
        "<tr><td>" + escHtml(kindLabel(e.kind)) + "</td><td>" +
        escHtml(formatOwTime(e.time, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }, tzCtx)) +
        "</td><td>" + escHtml(formatSpeed(e.speed)) + " " + escHtml(dir) + "</td></tr>"
      );
    }).join("");
    return (
      '<div class="ss-port-table-wrap"><table class="ss-port-table"><thead><tr><th></th><th>Time</th><th></th></tr></thead><tbody>' +
      rows +
      "</tbody></table></div>"
    );
  }


  /** Clamp YYYY-MM-DD range; max span 16 days (Open-Meteo forecast window). */
  function clampPortWxDateRange(fromYmd, toYmd) {
    let a = String(fromYmd || "").slice(0, 10);
    let b = String(toYmd || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(a)) a = "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(b)) b = "";
    if (!a && !b) {
      const today = new Date();
      a = today.toISOString().slice(0, 10);
      b = new Date(today.getTime() + 6 * 86400000).toISOString().slice(0, 10);
    } else if (!a) a = b;
    else if (!b) b = a;
    if (a > b) {
      const tmp = a;
      a = b;
      b = tmp;
    }
    const startMs = Date.parse(a + "T00:00:00Z");
    const endMs = Date.parse(b + "T00:00:00Z");
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs - startMs > 15 * 86400000) {
      b = new Date(startMs + 15 * 86400000).toISOString().slice(0, 10);
    }
    return { fromYmd: a, toYmd: b };
  }

  function fmtWxNum(v, digits) {
    const n = Number(v);
    if (!Number.isFinite(n)) return "—";
    return digits == null ? String(Math.round(n)) : n.toFixed(digits);
  }

  function fmtWxDir(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return "—";
    return Math.round(((n % 360) + 360) % 360) + "°";
  }

  function mergeOpenMeteoHourly(fcHourly, marHourly) {
    const byTime = Object.create(null);
    const ingest = (hourly, mapFn) => {
      if (!hourly || !Array.isArray(hourly.time)) return;
      for (let i = 0; i < hourly.time.length; i++) {
        const t = hourly.time[i];
        if (!t) continue;
        if (!byTime[t]) byTime[t] = { time: t };
        mapFn(byTime[t], hourly, i);
      }
    };
    ingest(fcHourly, (row, h, i) => {
      row.windKt = Array.isArray(h.wind_speed_10m) ? h.wind_speed_10m[i] : null;
      row.windDir = Array.isArray(h.wind_direction_10m) ? h.wind_direction_10m[i] : null;
      row.gustKt = Array.isArray(h.wind_gusts_10m) ? h.wind_gusts_10m[i] : null;
      row.airC = Array.isArray(h.temperature_2m) ? h.temperature_2m[i] : null;
      row.pressureMb = Array.isArray(h.pressure_msl) ? h.pressure_msl[i] : null;
      row.precipPct = Array.isArray(h.precipitation_probability) ? h.precipitation_probability[i] : null;
      row.humidityPct = Array.isArray(h.relative_humidity_2m) ? h.relative_humidity_2m[i] : null;
      row.wmo = Array.isArray(h.weather_code) ? h.weather_code[i] : null;
    });
    ingest(marHourly, (row, h, i) => {
      row.waveHs = Array.isArray(h.wave_height) ? h.wave_height[i] : null;
      row.waveDir = Array.isArray(h.wave_direction) ? h.wave_direction[i] : null;
      row.wavePeriod = Array.isArray(h.wave_period) ? h.wave_period[i] : null;
      row.sstC = Array.isArray(h.sea_surface_temperature) ? h.sea_surface_temperature[i] : null;
    });
    return Object.keys(byTime)
      .sort()
      .map((k) => byTime[k]);
  }


  function wxDayKey(timeIso, tzCtx) {
    try {
      return localYmdInTz(new Date(timeIso), tzCtx);
    } catch (e) {
      return String(timeIso || "").slice(0, 10);
    }
  }

  function groupWxRowsByDay(rows, tzCtx) {
    const days = [];
    const byKey = Object.create(null);
    (rows || []).forEach((r) => {
      if (!r || !r.time) return;
      const key = wxDayKey(r.time, tzCtx);
      if (!byKey[key]) {
        byKey[key] = { key: key, rows: [] };
        days.push(byKey[key]);
      }
      byKey[key].rows.push(r);
    });
    return days;
  }

  function wxNums(rows, key) {
    return (rows || [])
      .map((r) => Number(r[key]))
      .filter((n) => Number.isFinite(n));
  }

  function wxRangeLabel(vals, digits, unit) {
    if (!vals || !vals.length) return "—";
    const lo = Math.min.apply(null, vals);
    const hi = Math.max.apply(null, vals);
    if (Math.abs(hi - lo) < 1e-6) return fmtWxNum(lo, digits) + (unit || "");
    return fmtWxNum(lo, digits) + "–" + fmtWxNum(hi, digits) + (unit || "");
  }

  function formatWxDayHeader(ymd, tzCtx) {
    try {
      const d = portDayStartUtc(ymd, tzCtx);
      return formatOwTime(d, { weekday: "short", day: "numeric", month: "short" }, tzCtx);
    } catch (e) {
      return ymd;
    }
  }

  function formatWxHourLabel(timeIso, tzCtx) {
    return formatOwTime(timeIso, { hour: "2-digit", minute: "2-digit" }, tzCtx);
  }

  function formatWxWeekdayShort(ymd, tzCtx) {
    try {
      return formatOwTime(portDayStartUtc(ymd, tzCtx), { weekday: "short" }, tzCtx);
    } catch (e) {
      return ymd;
    }
  }

  function wxWmoInfo(code) {
    const c = Number(code);
    if (!Number.isFinite(c)) return { label: "Weather", kind: "cloud" };
    if (c === 0) return { label: "Clear", kind: "sun" };
    if (c <= 3) return { label: "Partly cloudy", kind: "suncloud" };
    if (c <= 48) return { label: "Fog", kind: "fog" };
    if (c <= 57) return { label: "Drizzle", kind: "rain" };
    if (c <= 67) return { label: "Rain", kind: "rain" };
    if (c <= 77) return { label: "Snow", kind: "snow" };
    if (c <= 82) return { label: "Showers", kind: "rain" };
    if (c <= 86) return { label: "Snow showers", kind: "snow" };
    if (c <= 99) return { label: "Thunderstorm", kind: "storm" };
    return { label: "Weather", kind: "cloud" };
  }

  function wxIconSvg(kind, size) {
    const s = size || 42;
    const common =
      ' class="ss-gwx-ico" width="' +
      s +
      '" height="' +
      s +
      '" viewBox="0 0 64 64" aria-hidden="true"';
    if (kind === "sun") {
      return (
        "<svg" +
        common +
        '><circle cx="32" cy="32" r="12" fill="#fbbf24"/>' +
        '<g stroke="#f59e0b" stroke-width="3" stroke-linecap="round">' +
        '<path d="M32 8v8M32 48v8M8 32h8M48 32h8M14 14l6 6M44 44l6 6M14 50l6-6M44 20l6-6"/></g></svg>'
      );
    }
    if (kind === "suncloud") {
      return (
        "<svg" +
        common +
        '><circle cx="24" cy="24" r="9" fill="#fbbf24"/>' +
        '<path d="M22 44h26a10 10 0 0 0 0-20 12 12 0 0 0-23-3A9 9 0 0 0 22 44z" fill="#94a3b8"/></svg>'
      );
    }
    if (kind === "rain") {
      return (
        "<svg" +
        common +
        '><path d="M18 34h30a10 10 0 0 0 0-20 13 13 0 0 0-25-2A10 10 0 0 0 18 34z" fill="#94a3b8"/>' +
        '<g stroke="#38bdf8" stroke-width="3" stroke-linecap="round"><path d="M24 40v10M32 42v10M40 40v10"/></g></svg>'
      );
    }
    if (kind === "snow") {
      return (
        "<svg" +
        common +
        '><path d="M18 34h30a10 10 0 0 0 0-20 13 13 0 0 0-25-2A10 10 0 0 0 18 34z" fill="#94a3b8"/>' +
        '<g fill="#cbd5e1"><circle cx="26" cy="46" r="2.2"/><circle cx="34" cy="50" r="2.2"/><circle cx="42" cy="46" r="2.2"/></g></svg>'
      );
    }
    if (kind === "storm") {
      return (
        "<svg" +
        common +
        '><path d="M18 30h30a10 10 0 0 0 0-20 13 13 0 0 0-25-2A10 10 0 0 0 18 30z" fill="#64748b"/>' +
        '<path d="M30 34l-6 12h8l-4 12 14-16h-8l6-8z" fill="#fbbf24"/></svg>'
      );
    }
    if (kind === "fog") {
      return (
        "<svg" +
        common +
        '><g stroke="#94a3b8" stroke-width="4" stroke-linecap="round">' +
        '<path d="M14 28h36M12 38h40M16 48h32"/></g></svg>'
      );
    }
    return (
      "<svg" +
      common +
      '><path d="M18 40h30a10 10 0 0 0 0-20 13 13 0 0 0-25-2A10 10 0 0 0 18 40z" fill="#94a3b8"/></svg>'
    );
  }

  function pickWxFocusRow(rows, tzCtx) {
    if (!rows || !rows.length) return null;
    const now = Date.now();
    let best = rows[0];
    let bestAbs = Infinity;
    rows.forEach((r) => {
      const t = new Date(r.time).getTime();
      if (!Number.isFinite(t)) return;
      const d = Math.abs(t - now);
      if (d < bestAbs) {
        bestAbs = d;
        best = r;
      }
    });
    // If selected day is not "today", prefer local noon sample.
    try {
      const dayKey = wxDayKey(best.time, tzCtx);
      const todayKey = localYmdInTz(new Date(), tzCtx);
      if (dayKey !== todayKey) {
        const noonish = rows.find((r) => {
          const d = new Date(r.time);
          return Number.isFinite(d.getTime()) && d.getUTCHours() === 12;
        });
        if (noonish) return noonish;
        return rows[Math.floor(rows.length / 2)] || best;
      }
    } catch (e) {}
    return best;
  }

  function sampleWxChartRows(rows) {
    if (!rows || !rows.length) return [];
    if (rows.length <= 12) return rows.slice();
    const step = Math.max(1, Math.round(rows.length / 10));
    const out = [];
    for (let i = 0; i < rows.length; i += step) out.push(rows[i]);
    const last = rows[rows.length - 1];
    if (out[out.length - 1] !== last) out.push(last);
    return out;
  }

  function wxMetricValue(row, metric) {
    if (!row) return null;
    if (metric === "precip") return Number(row.precipPct);
    if (metric === "wind") return Number(row.windKt);
    return Number(row.airC);
  }

  function wxMetricUnit(metric, useF) {
    if (metric === "precip") return "%";
    if (metric === "wind") return "kn";
    return useF ? "°F" : "°C";
  }

  function wxTempDisplay(celsius, useF) {
    const c = Number(celsius);
    if (!Number.isFinite(c)) return "—";
    if (useF) return String(Math.round((c * 9) / 5 + 32));
    return String(Math.round(c));
  }

  function buildWxChartSvg(rows, metric, tzCtx, useF) {
    const pts = sampleWxChartRows(rows);
    if (!pts.length) {
      return '<div class="ss-gwx-chart-empty">No chart data</div>';
    }
    const vals = pts.map((r) => {
      let v = wxMetricValue(r, metric);
      if (metric === "temp" && useF && Number.isFinite(v)) v = (v * 9) / 5 + 32;
      return Number.isFinite(v) ? v : null;
    });
    const finite = vals.filter((v) => v != null);
    if (!finite.length) {
      return '<div class="ss-gwx-chart-empty">No chart data</div>';
    }
    let minV = Math.min.apply(null, finite);
    let maxV = Math.max.apply(null, finite);
    if (Math.abs(maxV - minV) < 1) {
      minV -= 1;
      maxV += 1;
    }
    const pad = (maxV - minV) * 0.18;
    minV -= pad;
    maxV += pad;
    const W = 320;
    const H = 118;
    const L = 8;
    const R = 8;
    const T = 18;
    const B = 22;
    const innerW = W - L - R;
    const innerH = H - T - B;
    const n = pts.length;
    const xy = pts.map((r, i) => {
      const x = L + (n === 1 ? innerW / 2 : (i / (n - 1)) * innerW);
      const raw = vals[i];
      const y =
        raw == null
          ? null
          : T + (1 - (raw - minV) / (maxV - minV)) * innerH;
      return { x: x, y: y, r: r, v: raw };
    });
    const linePts = xy.filter((p) => p.y != null);
    let line = "";
    let area = "";
    if (linePts.length) {
      line = linePts
        .map((p, i) => (i ? "L" : "M") + p.x.toFixed(1) + " " + p.y.toFixed(1))
        .join(" ");
      const first = linePts[0];
      const last = linePts[linePts.length - 1];
      area =
        line +
        " L" +
        last.x.toFixed(1) +
        " " +
        (T + innerH).toFixed(1) +
        " L" +
        first.x.toFixed(1) +
        " " +
        (T + innerH).toFixed(1) +
        " Z";
    }
    const stroke =
      metric === "precip" ? "#3b82f6" : metric === "wind" ? "#0ea5e9" : "#eab308";
    const fill =
      metric === "precip"
        ? "rgba(59,130,246,0.16)"
        : metric === "wind"
          ? "rgba(14,165,233,0.14)"
          : "rgba(234,179,8,0.18)";
    const labels = xy
      .map((p) => {
        if (p.y == null || p.v == null) return "";
        const txt =
          metric === "precip"
            ? Math.round(p.v) + "%"
            : metric === "wind"
              ? Math.round(p.v)
              : Math.round(p.v);
        return (
          '<text x="' +
          p.x.toFixed(1) +
          '" y="' +
          (p.y - 6).toFixed(1) +
          '" text-anchor="middle" class="ss-gwx-chart-val">' +
          escHtml(String(txt)) +
          "</text>"
        );
      })
      .join("");
    const times = xy
      .map((p, i) => {
        if (i % Math.ceil(xy.length / 5) !== 0 && i !== xy.length - 1) return "";
        return (
          '<text x="' +
          p.x.toFixed(1) +
          '" y="' +
          (H - 6) +
          '" text-anchor="middle" class="ss-gwx-chart-time">' +
          escHtml(formatWxHourLabel(p.r.time, tzCtx)) +
          "</text>"
        );
      })
      .join("");
    return (
      '<svg class="ss-gwx-chart-svg" viewBox="0 0 ' +
      W +
      " " +
      H +
      '" preserveAspectRatio="none" role="img" aria-label="Forecast chart">' +
      (area
        ? '<path d="' + area + '" fill="' + fill + '" stroke="none"></path>'
        : "") +
      (line
        ? '<path d="' +
          line +
          '" fill="none" stroke="' +
          stroke +
          '" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"></path>'
        : "") +
      labels +
      times +
      "</svg>"
    );
  }

  function renderWeatherPanelHtml(rows, tzCtx, meta, state) {
    if (!rows || !rows.length) {
      return emptyInfo("Weather for this port was not found (Open-Meteo).");
    }
    const st = state || { dayKey: "", metric: "temp", useF: false };
    const days = groupWxRowsByDay(rows, tzCtx);
    if (!days.length) {
      return emptyInfo("Weather for this port was not found (Open-Meteo).");
    }
    let day = days.find((d) => d.key === st.dayKey) || days[0];
    st.dayKey = day.key;
    const metric = st.metric === "precip" || st.metric === "wind" ? st.metric : "temp";
    st.metric = metric;
    const focus = pickWxFocusRow(day.rows, tzCtx) || day.rows[0];
    const wmo = wxWmoInfo(focus && focus.wmo);
    const useF = !!st.useF;
    const tempTxt = wxTempDisplay(focus && focus.airC, useF);
    const precip =
      Number.isFinite(Number(focus && focus.precipPct))
        ? Math.round(Number(focus.precipPct)) + "%"
        : "—";
    const humidity =
      Number.isFinite(Number(focus && focus.humidityPct))
        ? Math.round(Number(focus.humidityPct)) + "%"
        : "—";
    const wind =
      Number.isFinite(Number(focus && focus.windKt))
        ? Math.round(Number(focus.windKt)) + " kn"
        : "—";
    const when = focus
      ? formatOwTime(
          focus.time,
          { weekday: "long", hour: "2-digit", minute: "2-digit" },
          tzCtx
        )
      : "";
    const airs = wxNums(day.rows, "airC");
    const hi = airs.length ? Math.max.apply(null, airs) : null;
    const lo = airs.length ? Math.min.apply(null, airs) : null;

    const tabs = [
      { id: "temp", label: "Temperature" },
      { id: "precip", label: "Precipitation" },
      { id: "wind", label: "Wind" }
    ]
      .map((t) => {
        const on = t.id === metric;
        return (
          '<button type="button" class="ss-gwx-tab' +
          (on ? " is-active" : "") +
          '" data-wx-metric="' +
          t.id +
          '" onclick="window.ssPortWxSetMetric(this,\'' +
          t.id +
          "')\">" +
          escHtml(t.label) +
          "</button>"
        );
      })
      .join("");

    const dayBtns = days
      .map((d) => {
        const on = d.key === day.key;
        const dAirs = wxNums(d.rows, "airC");
        const dHi = dAirs.length ? Math.max.apply(null, dAirs) : null;
        const dLo = dAirs.length ? Math.min.apply(null, dAirs) : null;
        const mid = pickWxFocusRow(d.rows, tzCtx) || d.rows[0];
        const info = wxWmoInfo(mid && mid.wmo);
        return (
          '<button type="button" class="ss-gwx-day' +
          (on ? " is-active" : "") +
          '" data-wx-day="' +
          escHtml(d.key) +
          '" onclick="window.ssPortWxSetDay(this,\'' +
          escHtml(d.key) +
          "')\">" +
          '<span class="ss-gwx-day-name">' +
          escHtml(formatWxWeekdayShort(d.key, tzCtx)) +
          "</span>" +
          wxIconSvg(info.kind, 22) +
          '<span class="ss-gwx-day-range">' +
          escHtml(wxTempDisplay(dHi, useF)) +
          "° <span>" +
          escHtml(wxTempDisplay(dLo, useF)) +
          "°</span></span></button>"
        );
      })
      .join("");

    const portName = escHtml((meta && meta.portName) || "Port");
    return (
      '<div class="ss-gwx" data-role="gwx-root">' +
      '<div class="ss-gwx-loc"><span class="ss-gwx-pin" aria-hidden="true"></span>' +
      portName +
      "</div>" +
      '<div class="ss-gwx-hero">' +
      '<div class="ss-gwx-hero-main">' +
      wxIconSvg(wmo.kind, 48) +
      '<div class="ss-gwx-temp-wrap">' +
      '<div class="ss-gwx-temp">' +
      escHtml(tempTxt) +
      "</div>" +
      '<div class="ss-gwx-unit">' +
      '<button type="button" class="ss-gwx-unit-btn' +
      (!useF ? " is-active" : "") +
      '" onclick="window.ssPortWxSetUnit(this,false)">°C</button>' +
      "<span>|</span>" +
      '<button type="button" class="ss-gwx-unit-btn' +
      (useF ? " is-active" : "") +
      '" onclick="window.ssPortWxSetUnit(this,true)">°F</button>' +
      "</div></div>" +
      '<div class="ss-gwx-stats">' +
      "<div>Precipitation: <b>" +
      escHtml(precip) +
      "</b></div>" +
      "<div>Humidity: <b>" +
      escHtml(humidity) +
      "</b></div>" +
      "<div>Wind: <b>" +
      escHtml(wind) +
      "</b></div></div></div>" +
      '<div class="ss-gwx-hero-side">' +
      '<div class="ss-gwx-kicker">Weather</div>' +
      '<div class="ss-gwx-when">' +
      escHtml(when) +
      "</div>" +
      '<div class="ss-gwx-cond">' +
      escHtml(wmo.label) +
      "</div>" +
      (hi != null && lo != null
        ? '<div class="ss-gwx-hl">' +
          escHtml(wxTempDisplay(hi, useF)) +
          "° / " +
          escHtml(wxTempDisplay(lo, useF)) +
          "°</div>"
        : "") +
      "</div></div>" +
      '<div class="ss-gwx-tabs" role="tablist">' +
      tabs +
      "</div>" +
      '<div class="ss-gwx-chart" data-role="gwx-chart">' +
      buildWxChartSvg(day.rows, metric, tzCtx, useF) +
      "</div>" +
      '<div class="ss-gwx-daystrip" data-role="gwx-days">' +
      dayBtns +
      "</div>" +
      '<div class="ss-gwx-foot">Open-Meteo · local time · Print = full hourly</div>' +
      "</div>"
    );
  }

  function refreshPortWxPanel(card) {
    if (!card || !card._wxPack) return;
    const out = card.querySelector('[data-role="wx-out"]');
    if (!out) return;
    const tzCtx = cardTzCtx(card);
    const portName = ((card.querySelector(".ss-port-name") || {}).textContent || "Port").trim();
    if (!card._wxUi) card._wxUi = { dayKey: "", metric: "temp", useF: false };
    out.innerHTML = renderWeatherPanelHtml(card._wxPack.rows || [], tzCtx, {
      source: card._wxPack.source || "Open-Meteo",
      portName: portName
    }, card._wxUi);
  }

  function ssPortWxSetMetric(el, metric) {
    const card = cardRootFromEl(el);
    if (!card) return;
    if (!card._wxUi) card._wxUi = { dayKey: "", metric: "temp", useF: false };
    card._wxUi.metric = metric === "precip" || metric === "wind" ? metric : "temp";
    refreshPortWxPanel(card);
  }

  function ssPortWxSetDay(el, dayKey) {
    const card = cardRootFromEl(el);
    if (!card) return;
    if (!card._wxUi) card._wxUi = { dayKey: "", metric: "temp", useF: false };
    card._wxUi.dayKey = String(dayKey || "");
    refreshPortWxPanel(card);
  }

  function ssPortWxSetUnit(el, useF) {
    const card = cardRootFromEl(el);
    if (!card) return;
    if (!card._wxUi) card._wxUi = { dayKey: "", metric: "temp", useF: false };
    card._wxUi.useF = !!useF;
    refreshPortWxPanel(card);
  }

  /** @deprecated alias kept for older callers */
  function renderWeatherTableHtml(rows, tzCtx, meta) {
    return renderWeatherPanelHtml(rows, tzCtx, meta, { dayKey: "", metric: "temp", useF: false });
  }


  async function fetchPortWeatherOpenMeteo(lat, lon, fromYmd, toYmd) {
    const range = clampPortWxDateRange(fromYmd, toYmd);
    const common =
      "latitude=" +
      encodeURIComponent(lat) +
      "&longitude=" +
      encodeURIComponent(lon) +
      "&start_date=" +
      encodeURIComponent(range.fromYmd) +
      "&end_date=" +
      encodeURIComponent(range.toYmd) +
      "&timezone=GMT";
    const fcUrl =
      "https://api.open-meteo.com/v1/forecast?" +
      common +
      "&hourly=wind_speed_10m,wind_direction_10m,wind_gusts_10m,pressure_msl,temperature_2m,precipitation_probability,relative_humidity_2m,weather_code" +
      "&wind_speed_unit=kn";
    const marUrl =
      "https://marine-api.open-meteo.com/v1/marine?" +
      common +
      "&hourly=wave_height,wave_direction,wave_period,sea_surface_temperature";
    const archiveUrl =
      "https://archive-api.open-meteo.com/v1/archive?" +
      common +
      "&hourly=wind_speed_10m,wind_direction_10m,wind_gusts_10m,pressure_msl,temperature_2m,relative_humidity_2m,weather_code" +
      "&wind_speed_unit=kn";

    let fcHourly = null;
    let marHourly = null;
    try {
      const [fr, mr] = await Promise.all([
        fetch(fcUrl, { credentials: "omit", cache: "no-store" }),
        fetch(marUrl, { credentials: "omit", cache: "no-store" })
      ]);
      if (fr && fr.ok) {
        const j = await fr.json();
        if (j && j.hourly && Array.isArray(j.hourly.time) && j.hourly.time.length) {
          fcHourly = j.hourly;
        }
      }
      if (mr && mr.ok) {
        const j = await mr.json();
        if (j && j.hourly && Array.isArray(j.hourly.time) && j.hourly.time.length) {
          marHourly = j.hourly;
        }
      }
    } catch (eFc) {}

    // Past range outside forecast window → archive (land met only).
    if (!fcHourly) {
      try {
        const ar = await fetch(archiveUrl, { credentials: "omit", cache: "no-store" });
        if (ar && ar.ok) {
          const j = await ar.json();
          if (j && j.hourly && Array.isArray(j.hourly.time) && j.hourly.time.length) {
            fcHourly = j.hourly;
          }
        }
      } catch (eAr) {}
    }

    return {
      range: range,
      rows: mergeOpenMeteoHourly(fcHourly, marHourly),
      source: fcHourly ? "Open-Meteo" : null
    };
  }

  function loadAlmanac() {
    if (!almanacModPromise) {
      almanacModPromise = import(ALMANAC_ESM).catch((err) => {
        almanacModPromise = null;
        throw err;
      });
    }
    return almanacModPromise;
  }

  function almanacFn(mod, name) {
    if (!mod) return null;
    if (typeof mod[name] === "function") return mod[name];
    if (mod.default && typeof mod.default[name] === "function") return mod.default[name];
    return null;
  }

  function dateAtMinutes(dayStart, mins) {
    return new Date(dayStart.getTime() + Math.max(0, Math.min(1439, mins)) * 60000);
  }

  function formatSkyClock(d, tzCtx) {
    try {
      return formatOwTime(
        d,
        { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" },
        tzCtx
      ) + " LT";
    } catch (e) {
      return d.toISOString();
    }
  }

  /**
   * South-facing sky dome: continuous E–S–W projection (no hard az cuts = no scrub jumps).
   * Below horizon → hidden. Northern sky (behind viewer) → hidden at the limbs.
   */
  function skyStagePos(altDeg, azDeg) {
    let az = Number(azDeg);
    const alt = Number(altDeg);
    if (!Number.isFinite(az) || !Number.isFinite(alt)) return null;
    while (az < 0) az += 360;
    while (az >= 360) az -= 360;
    if (alt < -0.5) return { visible: false };
    const rad = ((az - 180) * Math.PI) / 180;
    if (Math.cos(rad) < -0.08) return { visible: false };
    const x = 50 + Math.sin(rad) * 46;
    const y = 10 + (1 - Math.min(alt, 90) / 90) * 68;
    return {
      visible: true,
      x: Math.max(3, Math.min(97, x)),
      y: Math.max(6, Math.min(82, y))
    };
  }

  function skyGradientForAlt(alt) {
    if (alt > 12) return "linear-gradient(180deg,#1d4ed8 0%,#38bdf8 55%,#bae6fd 100%)";
    if (alt > 0) return "linear-gradient(180deg,#1e3a8a 0%,#7c3aed 40%,#fb923c 78%,#fecaca 100%)";
    if (alt > -6) return "linear-gradient(180deg,#0f172a 0%,#312e81 45%,#9a3412 100%)";
    return "linear-gradient(180deg,#020617 0%,#0f172a 60%,#1e293b 100%)";
  }

  const PRINT_ICON_SVG =
    '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
    '<polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/>' +
    '<rect x="6" y="14" width="12" height="8"/></svg>';

  /* Simple rise/set marks: sun disc + horizon + arrow */
  const SUN_UP_SVG =
    '<svg class="ss-sky-ev-ico" viewBox="0 0 20 20" width="14" height="14" aria-hidden="true">' +
    '<circle cx="10" cy="11" r="3.2" fill="currentColor"/>' +
    '<path d="M3 15h14" stroke="currentColor" stroke-width="1.6" fill="none"/>' +
    '<path d="M10 3v5M7.5 5.5L10 3l2.5 2.5" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/>' +
    "</svg>";

  const SUN_DOWN_SVG =
    '<svg class="ss-sky-ev-ico" viewBox="0 0 20 20" width="14" height="14" aria-hidden="true">' +
    '<circle cx="10" cy="9" r="3.2" fill="currentColor"/>' +
    '<path d="M3 15h14" stroke="currentColor" stroke-width="1.6" fill="none"/>' +
    '<path d="M10 17v-5M7.5 14.5L10 17l2.5-2.5" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/>' +
    "</svg>";

  function buildPortCardHtml(port) {
    const id = String((port && port.id) || "").replace(/[^a-zA-Z0-9_-]/g, "_");
    const { lat, lon } = portLatLon(port);
    if (!id || !Number.isFinite(lat) || !Number.isFinite(lon)) return "";
    const cc = String((port && port.countryCode) || "un").toLowerCase();
    const name = escHtml((port && port.name) || "Port");
    const unlocode = escHtml((port && port.unlocode) || (port && port.owStationId ? "OW" : ""));
    const tz = escHtml((port && (port.timezone || port.tz)) || "");
    const tzCtx = { timezone: (port && (port.timezone || port.tz)) || "", lon: lon };
    const todayStr = localYmdInTz(new Date(), tzCtx);
    const weekEnd = localYmdInTz(new Date(Date.now() + 6 * 86400000), tzCtx);

    return (
      '<div class="ss-port-card" data-port-id="' + id + '" data-lat="' + lat + '" data-lon="' + lon +
      '" data-tz="' + tz + '">' +
      '<div class="ss-port-head">' +
      '<span class="port-flag-box ss-port-flag"><img src="assets/flags/' + cc + '.png" onerror="this.onerror=null;this.src=\'https://flagcdn.com/w40/' + cc + '.png\';" alt="" class="port-flag-img"></span>' +
      '<h4 class="ss-port-name">' + name + "</h4>" +
      (unlocode ? '<span class="ss-port-chip">' + unlocode + "</span>" : "") +
      "</div>" +
      '<div class="ss-port-tabs ss-port-tabs-mini" role="tablist">' +
      '<button type="button" class="ss-port-tab is-active" data-tab="tides" role="tab" aria-selected="true" onclick="window.ssPortCardTab(this)">Tides</button>' +
      '<button type="button" class="ss-port-tab" data-tab="currents" role="tab" aria-selected="false" onclick="window.ssPortCardTab(this)">Currents</button>' +
      '<button type="button" class="ss-port-tab" data-tab="weather" role="tab" aria-selected="false" onclick="window.ssPortCardTab(this)">Weather</button>' +
      '<button type="button" class="ss-port-tab" data-tab="sky" role="tab" aria-selected="false" onclick="window.ssPortCardTab(this)">Sky</button>' +
      "</div>" +
      '<div class="ss-port-body">' +
      '<div class="ss-port-panel is-active" data-panel="tides">' +
      '<div class="ss-port-toolbar">' +
      '<input type="date" class="ss-port-date" data-role="tide-from" value="' + todayStr + '" title="From" onchange="window.ssPortCardLoad(this,\'tides\')">' +
      '<span class="ss-port-dash" aria-hidden="true">–</span>' +
      '<input type="date" class="ss-port-date" data-role="tide-to" value="' + weekEnd + '" title="To" onchange="window.ssPortCardLoad(this,\'tides\')">' +
      '<button type="button" class="ss-port-print-btn" title="Print tide table" aria-label="Print tide table" onclick="window.ssPortCardPrint(this,\'tides\')">' +
      PRINT_ICON_SVG + "<span class=\"ss-port-print-lbl\">Print</span></button>" +
      "</div>" +
      '<div class="ss-port-content" data-role="tide-out"><div class="ss-port-loading">…</div></div>' +
      "</div>" +
      '<div class="ss-port-panel" data-panel="currents">' +
      '<div class="ss-port-toolbar">' +
      '<input type="date" class="ss-port-date" data-role="cur-from" value="' + todayStr + '" title="From" onchange="window.ssPortCardLoad(this,\'currents\')">' +
      '<span class="ss-port-dash">–</span>' +
      '<input type="date" class="ss-port-date" data-role="cur-to" value="' + weekEnd + '" title="To" onchange="window.ssPortCardLoad(this,\'currents\')">' +
      "</div>" +
      '<div class="ss-port-content" data-role="cur-out"><div class="ss-port-loading">…</div></div>' +
      "</div>" +
      '<div class="ss-port-panel" data-panel="weather">' +
      '<div class="ss-port-toolbar">' +
      '<input type="date" class="ss-port-date" data-role="wx-from" value="' + todayStr + '" title="From" onchange="window.ssPortCardLoad(this,\'weather\')">' +
      '<span class="ss-port-dash" aria-hidden="true">–</span>' +
      '<input type="date" class="ss-port-date" data-role="wx-to" value="' + weekEnd + '" title="To" onchange="window.ssPortCardLoad(this,\'weather\')">' +
      '<button type="button" class="ss-port-print-btn" title="Print hourly weather" aria-label="Print hourly weather" onclick="window.ssPortCardPrint(this,\'weather\')">' +
      PRINT_ICON_SVG + "<span class=\"ss-port-print-lbl\">Print</span></button>" +
      "</div>" +
      '<div class="ss-port-content" data-role="wx-out"><div class="ss-port-loading">…</div></div>' +
      "</div>" +
      '<div class="ss-port-panel" data-panel="sky">' +
      '<div class="ss-sky-widget" data-role="sky-widget">' +
      '<div class="ss-sky-topbar">' +
      '<input type="date" class="ss-port-date" data-role="sky-date" value="' + todayStr + '" onchange="window.ssSkyOnDateChange(this)">' +
      '<span class="ss-sky-caption">Sun &amp; Moon · local</span>' +
      "</div>" +
      '<div class="ss-sky-stage" data-role="sky-stage">' +
      '<div class="ss-sky-grad" data-role="sky-grad"></div>' +
      '<div class="ss-sky-body ss-sun" data-role="sky-sun" hidden></div>' +
      '<div class="ss-sky-body ss-moon" data-role="sky-moon" hidden></div>' +
      '<div class="ss-sky-horizon"><span>E</span><span>S</span><span>W</span></div>' +
      "</div>" +
      '<div class="ss-sky-controls">' +
      '<div class="ss-sky-play">' +
      '<button type="button" class="ss-sky-step" onclick="window.ssSkyStep(this,-30)" aria-label="Back">‹</button>' +
      '<button type="button" class="ss-sky-now" onclick="window.ssSkyNow(this)">Now</button>' +
      '<button type="button" class="ss-sky-step" onclick="window.ssSkyStep(this,30)" aria-label="Forward">›</button>' +
      "</div>" +
      '<div class="ss-sky-clock" data-role="sky-clock">—</div>' +
      "</div>" +
      '<input type="range" class="ss-sky-slider" data-role="sky-slider" min="0" max="1439" value="0" ' +
      'oninput="window.ssSkyScrub(this)" ontouchstart="event.stopPropagation()" onmousedown="event.stopPropagation()">' +
      '<div class="ss-sky-events" data-role="sky-events"></div>' +
      "</div>" +
      "</div>" +
      "</div></div>"
    );
  }

  function buildPortHydroControlsHtml(port) {
    return buildPortCardHtml(port);
  }

  function cardRootFromEl(el) {
    return el && el.closest ? el.closest(".ss-port-card") : null;
  }

  function wirePortCardInteractions(card) {
    if (!card || card._ssWired) return;
    card._ssWired = true;
    try {
      if (typeof L !== "undefined" && L.DomEvent) {
        L.DomEvent.disableClickPropagation(card);
        L.DomEvent.disableScrollPropagation(card);
      }
    } catch (e) {}
  }

  function ssPortCardTab(btn) {
    const card = cardRootFromEl(btn);
    if (!card || !btn) return;
    wirePortCardInteractions(card);
    const tab = btn.getAttribute("data-tab");
    card.querySelectorAll(".ss-port-tab").forEach((b) => {
      const on = b === btn;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    card.querySelectorAll(".ss-port-panel").forEach((p) => {
      p.classList.toggle("is-active", p.getAttribute("data-panel") === tab);
    });
    if (tab === "tides" || tab === "currents" || tab === "weather" || tab === "sky") {
      ssPortCardLoad(btn, tab);
    }
  }

  function cardTzCtx(card) {
    return {
      timezone: (card && card.getAttribute("data-tz")) || "",
      lon: Number(card && card.getAttribute("data-lon"))
    };
  }

  async function ssPortCardLoad(el, kind) {
    const card = cardRootFromEl(el);
    if (!card) return;
    wirePortCardInteractions(card);
    const lat = Number(card.getAttribute("data-lat"));
    const lon = Number(card.getAttribute("data-lon"));
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    const tzCtx = cardTzCtx(card);

    if (kind === "tides") {
      const out = card.querySelector('[data-role="tide-out"]');
      const fromEl = card.querySelector('[data-role="tide-from"]');
      const toEl = card.querySelector('[data-role="tide-to"]');
      if (!out) return;
      if (out.dataset.loading === "1") return;
      out.dataset.loading = "1";
      out.innerHTML = '<div class="ss-port-loading">Loading…</div>';
      try {
        const fromYmd = (fromEl && fromEl.value) || localYmdInTz(new Date(), tzCtx);
        const toYmd = (toEl && toEl.value) || fromYmd;
        const start = portDayStartUtc(fromYmd, tzCtx);
        const end = new Date(portDayStartUtc(toYmd, tzCtx).getTime() + 86400000);
        const url =
          TIDES_EXTREMES +
          "?latitude=" + encodeURIComponent(lat) +
          "&longitude=" + encodeURIComponent(lon) +
          "&start=" + encodeURIComponent(toIsoZ(start)) +
          "&end=" + encodeURIComponent(toIsoZ(end));
        const res = await fetch(url, { credentials: "omit" });
        if (!res.ok) throw new Error("HTTP " + res.status);
        const data = await res.json();
        out.innerHTML = renderTidesTableHtml(data, tzCtx);
      } catch (err) {
        out.innerHTML = emptyInfo("Tide information for this port was not found in Open Waters.");
      }
      out.dataset.loading = "0";
      return;
    }

    if (kind === "currents") {
      const out = card.querySelector('[data-role="cur-out"]');
      const fromEl = card.querySelector('[data-role="cur-from"]');
      const toEl = card.querySelector('[data-role="cur-to"]');
      if (!out) return;
      if (out.dataset.loading === "1") return;
      out.dataset.loading = "1";
      out.innerHTML = '<div class="ss-port-loading">Loading…</div>';
      try {
        const fromYmd = (fromEl && fromEl.value) || localYmdInTz(new Date(), tzCtx);
        const toYmd = (toEl && toEl.value) || fromYmd;
        const start = portDayStartUtc(fromYmd, tzCtx);
        const end = new Date(portDayStartUtc(toYmd, tzCtx).getTime() + 86400000);
        const url =
          CURRENTS_EVENTS +
          "?latitude=" + encodeURIComponent(lat) +
          "&longitude=" + encodeURIComponent(lon) +
          "&start=" + encodeURIComponent(toIsoZ(start)) +
          "&end=" + encodeURIComponent(toIsoZ(end));
        const res = await fetch(url, { credentials: "omit" });
        if (!res.ok) throw new Error("HTTP " + res.status);
        const data = await res.json();
        out.innerHTML = renderCurrentsTableHtml(data, tzCtx);
      } catch (err) {
        out.innerHTML = emptyInfo("Current information for this port was not found in Open Waters.");
      }
      out.dataset.loading = "0";
      return;
    }


    if (kind === "weather") {
      const out = card.querySelector('[data-role="wx-out"]');
      const fromEl = card.querySelector('[data-role="wx-from"]');
      const toEl = card.querySelector('[data-role="wx-to"]');
      if (!out) return;
      if (out.dataset.loading === "1") return;
      out.dataset.loading = "1";
      out.innerHTML = '<div class="ss-port-loading">Loading…</div>';
      try {
        const fromYmd = (fromEl && fromEl.value) || localYmdInTz(new Date(), tzCtx);
        const toYmd = (toEl && toEl.value) || fromYmd;
        const range = clampPortWxDateRange(fromYmd, toYmd);
        if (fromEl && fromEl.value !== range.fromYmd) fromEl.value = range.fromYmd;
        if (toEl && toEl.value !== range.toYmd) toEl.value = range.toYmd;
        const pack = await fetchPortWeatherOpenMeteo(lat, lon, range.fromYmd, range.toYmd);
        card._wxPack = pack;
        const portName = ((card.querySelector(".ss-port-name") || {}).textContent || "Port").trim();
        if (!card._wxUi) card._wxUi = { dayKey: "", metric: "temp", useF: false };
        out.innerHTML = renderWeatherPanelHtml(pack.rows, tzCtx, {
          source: pack.source || "Open-Meteo",
          portName: portName
        }, card._wxUi);
      } catch (err) {
        card._wxPack = null;
        out.innerHTML = emptyInfo("Weather for this port was not found (Open-Meteo).");
      }
      out.dataset.loading = "0";
      return;
    }

    if (kind === "sky") {
      await initSkyWidget(card);
    }
  }

  async function initSkyWidget(card) {
    const widget = card.querySelector('[data-role="sky-widget"]');
    const eventsEl = card.querySelector('[data-role="sky-events"]');
    if (!widget) return;
    const lat = Number(card.getAttribute("data-lat"));
    const lon = Number(card.getAttribute("data-lon"));
    const tzCtx = cardTzCtx(card);
    const dateEl = card.querySelector('[data-role="sky-date"]');
    const ymd = (dateEl && dateEl.value) || localYmdInTz(new Date(), tzCtx);
    const day = portDayStartUtc(ymd, tzCtx);
    card._skyDay = day;
    card._skyTz = tzCtx;
    card._skyObserver = { latitudeDeg: lat, longitudeDeg: lon };

    try {
      const mod = await loadAlmanac();
      card._skyMod = mod;
      const sunEvents = almanacFn(mod, "sunEvents");
      if (typeof sunEvents === "function" && eventsEl) {
        const next = new Date(day.getTime() + 86400000);
        const events = sunEvents(day, next, card._skyObserver) || [];
        const rise = events.find((e) => e.kind === "rise");
        const set = events.find((e) => e.kind === "set");
        const bits = [];
        if (rise) {
          bits.push(
            '<span class="ss-sky-ev ss-sky-ev-rise" title="Sunrise (port local)">' + SUN_UP_SVG +
            '<span class="ss-sky-ev-lbl">Rise</span>' +
            '<span class="ss-sky-ev-tm">' + escHtml(formatOwTime(rise.time, { hour: "2-digit", minute: "2-digit" }, tzCtx)) +
            "</span></span>"
          );
        }
        if (set) {
          bits.push(
            '<span class="ss-sky-ev ss-sky-ev-set" title="Sunset (port local)">' + SUN_DOWN_SVG +
            '<span class="ss-sky-ev-lbl">Set</span>' +
            '<span class="ss-sky-ev-tm">' + escHtml(formatOwTime(set.time, { hour: "2-digit", minute: "2-digit" }, tzCtx)) +
            "</span></span>"
          );
        }
        eventsEl.innerHTML = bits.length ? bits.join("") : "Sky data unavailable";
      } else if (eventsEl) {
        eventsEl.textContent = "Sky data unavailable";
      }
    } catch (err) {
      card._skyMod = null;
      if (eventsEl) eventsEl.textContent = "Sky information not found";
    }

    const now = new Date();
    const sameDay = localYmdInTz(now, tzCtx) === ymd;
    const mins = sameDay ? minutesOfDayInTz(now, tzCtx) : 12 * 60;
    const slider = card.querySelector('[data-role="sky-slider"]');
    if (slider) slider.value = String(mins);
    updateSkyFrame(card, mins);
  }

  function updateSkyFrame(card, mins) {
    const day = card._skyDay || portDayStartUtc(localYmdInTz(new Date(), cardTzCtx(card)), cardTzCtx(card));
    const tzCtx = card._skyTz || cardTzCtx(card);
    const minute = Number(mins) || 0;
    const t = dateAtMinutes(day, minute);
    const clock = card.querySelector('[data-role="sky-clock"]');
    if (clock) clock.textContent = formatSkyClock(t, tzCtx);
    const slider = card.querySelector('[data-role="sky-slider"]');
    if (slider) {
      const pct = (minute / 1439) * 100;
      slider.style.background =
        "linear-gradient(90deg,#38bdf8 0%,#38bdf8 " + pct + "%,#334155 " + pct + "%,#334155 100%)";
    }
    const grad = card.querySelector('[data-role="sky-grad"]');
    const sunEl = card.querySelector('[data-role="sky-sun"]');
    const moonEl = card.querySelector('[data-role="sky-moon"]');
    const observer = card._skyObserver;
    const mod = card._skyMod;
    const sunAltAz = almanacFn(mod, "sunAltAz");
    const moonAltAz = almanacFn(mod, "moonAltAz");

    let sunAlt = -90;
    if (typeof sunAltAz === "function" && observer) {
      try {
        const s = sunAltAz(t, observer);
        sunAlt = Number(s && (s.altDeg != null ? s.altDeg : s.altitudeDeg));
        const az = Number(s && (s.azDeg != null ? s.azDeg : s.azimuthDeg));
        const pos = skyStagePos(sunAlt, az);
        if (sunEl) {
          if (pos && pos.visible) {
            sunEl.hidden = false;
            sunEl.style.left = pos.x + "%";
            sunEl.style.top = pos.y + "%";
            sunEl.classList.remove("is-below");
          } else {
            sunEl.hidden = true;
          }
        }
      } catch (e) {
        if (sunEl) sunEl.hidden = true;
      }
    } else if (sunEl) {
      sunEl.hidden = true;
    }

    if (grad) grad.style.background = skyGradientForAlt(sunAlt);

    if (typeof moonAltAz === "function" && observer && moonEl) {
      try {
        const m = moonAltAz(t, observer);
        const malt = Number(m && (m.altDeg != null ? m.altDeg : m.altitudeDeg));
        const maz = Number(m && (m.azDeg != null ? m.azDeg : m.azimuthDeg));
        const pos = skyStagePos(malt, maz);
        /* Moon only after civil dusk — never a daytime ghost */
        const showMoon = !!(pos && pos.visible && sunAlt < -4);
        if (showMoon) {
          moonEl.hidden = false;
          moonEl.style.left = pos.x + "%";
          moonEl.style.top = pos.y + "%";
        } else {
          moonEl.hidden = true;
        }
      } catch (e) {
        moonEl.hidden = true;
      }
    } else if (moonEl) {
      moonEl.hidden = true;
    }
  }

  function ssSkyScrub(el) {
    const card = cardRootFromEl(el);
    if (!card) return;
    updateSkyFrame(card, Number(el.value) || 0);
  }

  function ssSkyStep(el, delta) {
    const card = cardRootFromEl(el);
    if (!card) return;
    const slider = card.querySelector('[data-role="sky-slider"]');
    if (!slider) return;
    const next = Math.max(0, Math.min(1439, (Number(slider.value) || 0) + (Number(delta) || 0)));
    slider.value = String(next);
    updateSkyFrame(card, next);
  }

  function ssSkyNow(el) {
    const card = cardRootFromEl(el);
    if (!card) return;
    const dateEl = card.querySelector('[data-role="sky-date"]');
    const local = localYmdInTz(new Date(), cardTzCtx(card));
    if (dateEl) dateEl.value = local;
    initSkyWidget(card);
  }

  function ssSkyOnDateChange(el) {
    const card = cardRootFromEl(el);
    if (!card) return;
    initSkyWidget(card);
  }

  function formatCoordDms(lat, lon) {
    function one(v, pos, neg) {
      const n = Number(v);
      if (!Number.isFinite(n)) return "";
      const hem = n >= 0 ? pos : neg;
      const a = Math.abs(n);
      const deg = Math.floor(a);
      const minFloat = (a - deg) * 60;
      const min = Math.round(minFloat);
      const dAdj = min === 60 ? deg + 1 : deg;
      const mAdj = min === 60 ? 0 : min;
      return dAdj + "°" + String(mAdj).padStart(2, "0") + "'" + hem;
    }
    const la = one(lat, "N", "S");
    const lo = one(lon, "E", "W");
    return la && lo ? la + " " + lo : "";
  }

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  /** Format YYYY-MM-DD → DD-MM-YYYY (Admiralty-style day header). */
  function ymdToAdmiralty(ymd) {
    const p = String(ymd || "").slice(0, 10).split("-");
    if (p.length !== 3) return String(ymd || "");
    return p[2] + "-" + p[1] + "-" + p[0];
  }

  function formatRangeLabel(fromYmd, toYmd) {
    function pretty(ymd) {
      try {
        const d = new Date(String(ymd).slice(0, 10) + "T12:00:00Z");
        return d.toLocaleDateString("en-GB", {
          day: "numeric",
          month: "long",
          year: "numeric",
          timeZone: "UTC"
        });
      } catch (e) {
        return ymd;
      }
    }
    if (!fromYmd) return "";
    if (!toYmd || toYmd === fromYmd) return pretty(fromYmd);
    return pretty(fromYmd) + " – " + pretty(toYmd);
  }

  /**
   * Subsample Open Waters timeline (default 10 min) to local-hour rows
   * matching Admiralty hourly tide tables.
   */
  function hourlyRowsFromTimeline(timeline, tzCtx) {
    if (!Array.isArray(timeline) || !timeline.length) return [];
    const best = Object.create(null);
    for (let i = 0; i < timeline.length; i++) {
      const p = timeline[i];
      const t = new Date(p.time);
      if (Number.isNaN(t.getTime())) continue;
      const level = Number(p.level);
      if (!Number.isFinite(level)) continue;
      const ymd = localYmdInTz(t, tzCtx);
      const mins = minutesOfDayInTz(t, tzCtx);
      const hour = Math.floor(mins / 60) % 24;
      const rem = mins % 60;
      const key = ymd + "|" + hour;
      const prev = best[key];
      if (!prev || rem < prev.rem) {
        best[key] = { ymd: ymd, hour: hour, rem: rem, level: level, time: t };
      }
    }
    const keys = Object.keys(best).sort();
    const rows = [];
    for (let i = 0; i < keys.length; i++) {
      const r = best[keys[i]];
      // Prefer samples within 15 min of the hour (skip sparse gaps)
      if (r.rem > 15) continue;
      rows.push({
        ymd: r.ymd,
        hour: r.hour,
        timeLabel: pad2(r.hour) + ":00",
        level: r.level,
        levelLabel: (Math.round(r.level * 10) / 10).toFixed(1) + " m"
      });
    }
    return rows;
  }

  /** Red while falling, green as soon as heights start rising. */
  function applyTideTrendColors(rows) {
    let trend = 0; // -1 falling, +1 rising
    for (let i = 0; i < rows.length; i++) {
      if (i > 0) {
        const d = rows[i].level - rows[i - 1].level;
        if (d < -0.001) trend = -1;
        else if (d > 0.001) trend = 1;
      }
      rows[i].trend = trend;
      rows[i].color = trend < 0 ? "#b91c1c" : trend > 0 ? "#15803d" : "#0f172a";
    }
    return rows;
  }

  function groupHourlyByDay(rows) {
    const days = [];
    let cur = null;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (!cur || cur.ymd !== r.ymd) {
        cur = { ymd: r.ymd, header: ymdToAdmiralty(r.ymd), rows: [] };
        days.push(cur);
      }
      cur.rows.push(r);
    }
    return days;
  }

  /**
   * Pack day chunks into 3-column Admiralty pages.
   * When a day overflows a column, continue in the next column with a repeated date header.
   */
  function packTidePrintPages(days, opts) {
    const colsPerPage = (opts && opts.cols) || 3;
    const rowsPerCol = (opts && opts.rowsPerCol) || 46;
    const headerCost = 1;
    const pages = [];
    let page = null;
    let colIdx = 0;
    let used = 0;

    function newPage() {
      page = [];
      for (let c = 0; c < colsPerPage; c++) page.push([]);
      pages.push(page);
      colIdx = 0;
      used = 0;
    }

    function advanceCol() {
      colIdx += 1;
      used = 0;
      if (colIdx >= colsPerPage) newPage();
    }

    if (!days.length) return pages;
    newPage();

    for (let d = 0; d < days.length; d++) {
      const day = days[d];
      let offset = 0;
      while (offset < day.rows.length) {
        if (used + headerCost >= rowsPerCol) advanceCol();
        const room = rowsPerCol - used - headerCost;
        if (room <= 0) {
          advanceCol();
          continue;
        }
        const take = Math.min(room, day.rows.length - offset);
        page[colIdx].push({
          header: day.header,
          rows: day.rows.slice(offset, offset + take)
        });
        used += headerCost + take;
        offset += take;
        if (offset < day.rows.length) advanceCol();
      }
    }
    return pages;
  }

  const SETSAIL_HERO_LOGO_SVG = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 862 321\" width=\"862\" height=\"321\" role=\"img\" aria-label=\"SetSail\">\n  <polygon fill=\"#ea4d26\" points=\"84.5,38.8 126.8,38.8 51.2,285.9 8.3,285.9\"/>\n  <path fill=\"#152e56\" d=\"M145.6,38.8 L703.0,38.8 C761.0,38.8 814.8,83.3 814.8,162.3 C814.8,225.0 767.0,285.9 698.0,285.9 L70.1,285.9 Z\"/>\n  <path fill=\"#ffffff\" fill-rule=\"evenodd\" d=\"M222.0,144.5 C215.6,145.7 209.0,146.3 202.5,146.7 C203.7,141.0 205.8,134.0 202.5,129.3 C198.7,127.9 193.7,127.5 190.4,130.0 C185.8,133.5 184.2,140.6 184.3,146.5 C189.7,157.2 206.4,159.0 211.8,169.7 C214.2,174.4 213.4,180.4 212.2,185.5 C210.5,192.9 207.7,200.6 202.4,205.9 C195.3,213.2 183.7,216.3 173.5,216.1 C167.9,216.1 161.8,215.4 157.2,212.4 C153.5,210.0 151.2,205.5 150.4,201.2 C149.3,195.1 151.2,188.6 153.5,182.9 C159.8,181.6 166.5,180.8 172.9,181.5 L170.5,194.3 C170.6,196.2 171.6,197.9 172.7,199.5 C176.9,201.5 183.1,201.2 186.6,198.1 C191.2,194.1 192.5,186.6 191.9,180.5 C185.6,170.6 170.3,168.0 165.1,157.4 C162.8,152.9 163.5,147.2 164.7,142.4 C166.4,135.5 169.0,128.4 173.8,123.3 C180.8,115.9 192.3,112.7 202.5,112.9 C207.8,113.0 213.4,113.8 217.8,116.6 C221.3,118.8 223.9,122.8 224.5,126.9 C225.5,132.7 223.7,138.8 222.0,144.5 Z M417.2,144.5 C410.9,145.7 404.5,146.5 398.1,146.5 C399.2,141.3 400.6,135.6 399.0,130.5 C395.4,127.9 389.2,127.4 385.6,130.1 C383.1,131.9 381.7,135.2 380.7,138.2 C379.7,141.1 379.0,144.5 380.1,147.4 C381.6,151.1 385.8,153.3 389.2,155.3 C395.4,158.8 402.5,162.2 406.3,168.2 C408.9,172.3 408.7,177.7 408.1,182.5 C407.3,189.5 405.0,196.6 400.9,202.3 C398.1,206.2 394.4,209.5 390.3,211.8 C383.8,215.4 375.9,216.3 368.5,216.1 C363.4,216.0 358.0,215.4 353.6,212.9 C350.0,211.0 347.2,207.2 346.3,203.3 C344.9,196.8 346.4,189.8 348.5,183.5 C354.7,180.9 361.8,181.0 368.5,181.4 C366.9,186.9 365.0,193.4 367.5,198.6 L371.5,200.9 C375.0,201.6 379.1,200.5 381.8,198.3 C386.5,194.6 387.9,187.5 387.8,181.5 C383.0,171.0 367.2,169.0 361.5,159.0 C358.9,154.5 358.8,148.6 359.8,143.5 C361.3,136.5 363.9,129.4 368.6,124.1 C375.4,116.3 387.2,112.8 397.5,112.9 C402.6,112.9 408.0,113.5 412.4,116.1 C415.8,118.2 418.8,121.8 419.6,125.8 C420.9,131.9 419.3,138.6 417.2,144.5 Z M243.5,115.2 C252.4,114.2 261.5,114.8 270.5,114.8 C278.2,114.8 285.9,114.1 293.5,115.5 C291.9,120.5 290.9,125.8 288.5,130.4 L259.5,130.5 C255.9,138.1 254.6,146.5 252.3,154.5 C261.3,156.1 270.6,154.4 279.6,155.5 L275.5,170.7 C266.6,171.7 257.5,171.1 248.5,171.2 C246.4,174.8 245.6,179.0 244.5,183.0 L240.5,198.0 L270.7,198.5 C270.5,203.9 268.9,209.4 266.5,214.3 L235.5,214.3 C229.1,214.3 222.5,214.9 216.3,213.5 L243.5,115.2 Z M301.5,115.1 L334.5,114.8 C343.0,114.8 351.7,113.9 360.1,115.5 L355.5,130.8 L336.5,131.2 L313.5,214.1 L294.5,214.1 C294.7,210.5 295.9,206.9 296.9,203.4 L302.7,182.3 L316.8,131.5 C310.4,130.4 303.9,131.3 297.5,130.5 L301.5,115.1 Z M453.5,115.0 L478.5,114.8 C479.2,121.0 478.4,127.3 478.2,133.5 L477.2,163.5 L476.0,190.5 C475.8,198.4 476.1,206.5 474.5,214.2 L455.5,214.1 C454.9,207.2 456.2,200.3 456.7,193.5 C449.5,192.3 441.9,192.5 434.7,193.5 L424.5,214.2 C418.2,214.3 411.9,214.7 405.7,213.5 L453.5,115.0 Z M512.5,114.8 C518.7,114.7 525.1,114.3 531.2,115.5 L504.5,213.4 C498.2,215.2 491.3,214.8 484.8,213.5 L503.0,147.5 L508.8,126.3 C510.0,122.5 510.7,118.4 512.5,114.8 Z M547.5,115.0 C553.9,114.6 560.6,114.2 566.9,115.5 L544.2,197.5 C553.7,199.9 563.9,197.3 573.5,198.8 L569.5,213.9 L541.5,214.2 C534.4,214.2 527.1,215.1 520.1,213.5 L547.5,115.0 Z M461.5,133.0 L442.2,176.5 C447.2,177.5 452.4,177.2 457.5,177.1 L460.4,151.5 C460.9,145.4 462.3,139.1 461.5,133.0 Z\"/>\n  <path fill=\"#ffffff\" d=\"M722.3,65.0 C723.7,62.3 723.8,59.1 725.2,56.4 L734.4,59.2 C741.3,61.2 747.9,64.6 753.9,68.6 C770.6,79.9 785.4,96.5 792.0,115.5 C794.0,121.4 796.1,127.3 797.1,133.5 L798.4,142.3 C795.6,143.9 792.5,145.2 789.6,146.6 L734.5,135.8 L727.6,93.2 L724.1,75.7 L721.9,66.4 L722.3,65.0 Z M624.4,70.5 L638.6,75.9 C646.3,79.2 653.8,83.2 661.1,87.4 L675.1,96.4 L683.2,102.4 C685.3,105.8 686.5,110.0 689.5,112.8 C689.4,120.6 687.3,128.2 686.6,136.0 C682.2,137.9 677.2,138.0 672.4,138.7 L651.1,142.4 C648.1,140.4 644.9,138.7 642.1,136.5 L641.1,125.5 L637.8,107.6 C635.7,98.4 632.2,89.5 628.7,80.8 C627.3,77.3 625.5,74.0 624.4,70.5 Z M789.5,174.9 C792.1,176.6 795.5,176.8 798.1,178.5 L797.4,183.8 L795.4,192.8 C793.2,200.9 791.1,209.8 785.5,216.1 C782.8,213.1 779.8,210.1 776.2,208.3 C771.0,205.7 764.7,204.9 758.9,205.5 C760.3,216.1 761.6,226.9 760.1,237.5 C759.3,243.3 758.1,249.4 754.5,254.0 C749.6,251.4 744.7,248.7 739.3,247.3 L730.5,245.1 C728.8,242.1 727.8,238.7 726.2,235.7 L731.8,204.3 L734.6,185.1 C738.1,183.7 742.0,183.5 745.7,182.9 L760.0,180.4 L778.6,176.6 L787.7,174.5 L789.5,174.9 Z M648.3,178.0 L668.7,181.6 C674.5,182.8 680.8,182.6 686.2,185.0 L689.8,208.0 L692.5,223.8 C693.2,227.7 694.4,231.7 694.3,235.8 C692.5,238.6 691.4,241.9 689.5,244.8 L676.5,246.1 L649.6,251.2 C635.7,254.2 622.0,258.1 608.7,263.2 L589.0,270.5 C593.5,263.9 599.9,258.7 605.0,252.4 C613.0,242.5 620.0,231.7 625.7,220.2 C629.7,212.2 633.1,203.8 635.7,195.2 L639.0,182.5 C641.9,180.7 645.3,179.7 648.3,178.0 Z\"/>\n  <g><polygon fill=\"#ba2519\" points=\"709.8,9.2 740.0,130.1 852.5,160.2 740.0,190.1 709.8,312.2 680.1,190.1 568.5,160.2 680.1,130.1\"/><polygon fill=\"#ea4d26\" points=\"709.8,160.2 709.8,9.2 680.1,130.1\"/><polygon fill=\"#ea4d26\" points=\"709.8,160.2 740.0,130.1 852.5,160.2\"/><polygon fill=\"#ea4d26\" points=\"709.8,160.2 740.0,190.1 709.8,312.2\"/><polygon fill=\"#ea4d26\" points=\"709.8,160.2 680.1,190.1 568.5,160.2\"/></g>\n</svg>\n";

  function setsailLogoUrl() {
    const rel = "assets/SetSail%20LOGOS/setsail_logo_horizontal.svg";
    try {
      return new URL(rel, global.location.href).href;
    } catch (e) {
      return "assets/SetSail LOGOS/setsail_logo_horizontal.svg";
    }
  }

  function setsailPrintLogoHtml(extraClass) {
    const cls = extraClass ? (" " + extraClass) : "";
    // Inline Hero wordmark so print preview never depends on about:blank relative URLs.
    return '<div class="ss-print-logo' + cls + '" aria-label="SetSail">' + SETSAIL_HERO_LOGO_SVG + "</div>";
  }

  function buildAdmiraltyTidePrintHtml(meta) {
    const pages = meta.pages || [];
    const logoHtml = setsailPrintLogoHtml("tt-logo");
    const titleLine = escHtml(meta.title || "Tide table");
    const subLine = escHtml(meta.subtitle || "");
    const rangeLine = escHtml(meta.rangeLabel || "");
    const datum = escHtml(meta.datum || "Chart Datum");
    const credit = escHtml(
      meta.credit ||
        "Tide predictions via Open Waters / Slackwater (CC BY 4.0). Not for navigation."
    );

    const pageHtml = pages
      .map(function (cols, pageIdx) {
        const colHtml = cols
          .map(function (chunks) {
            if (!chunks.length) return '<div class="tt-col"></div>';
            const body = chunks
              .map(function (ch) {
                const rows = (ch.rows || [])
                  .map(function (r) {
                    return (
                      '<div class="tt-row">' +
                      '<span class="tt-time">' +
                      escHtml(r.timeLabel) +
                      "</span>" +
                      '<span class="tt-h" style="color:' +
                      escHtml(r.color || "#0f172a") +
                      '">' +
                      escHtml(r.levelLabel) +
                      "</span></div>"
                    );
                  })
                  .join("");
                return (
                  '<div class="tt-day">' +
                  '<div class="tt-day-h">' +
                  escHtml(ch.header) +
                  "</div>" +
                  rows +
                  "</div>"
                );
              })
              .join("");
            return '<div class="tt-col">' + body + "</div>";
          })
          .join("");
        return (
          '<section class="tt-page">' +
          '<header class="tt-head">' +
          '<div class="tt-title">' +
          titleLine +
          "</div>" +
          '<div class="tt-sub">' +
          subLine +
          (rangeLine ? (subLine ? " · " : "") + rangeLine : "") +
          "</div>" +
          "</header>" +
          '<div class="tt-cols">' +
          colHtml +
          "</div>" +
          '<footer class="tt-foot">' +
          '<div class="tt-foot-txt">' +
          "<div>Predicted heights are in metres above " +
          datum +
          "</div>" +
          "<div>" +
          credit +
          "</div></div>" +
          logoHtml +
          "</footer></section>"
        );
      })
      .join("");

    return (
      "<!DOCTYPE html><html><head><meta charset=\"utf-8\"/>" +
      "<title>" +
      titleLine +
      " — Tide table</title>" +
      "<style>" +
      "@page{size:A4 portrait;margin:10mm}" +
      "*{box-sizing:border-box}" +
      "html,body{margin:0;padding:0;background:#fff;color:#0f172a;" +
      "font-family:'Segoe UI',Calibri,Arial,sans-serif}" +
      ".tt-page{display:flex;flex-direction:column;min-height:277mm;padding:4mm 2mm 2mm;" +
      "page-break-after:always}" +
      ".tt-page:last-child{page-break-after:auto}" +
      ".tt-head{text-align:center;margin:0 0 6mm;line-height:1.25}" +
      ".tt-title{font-size:15pt;font-weight:700;letter-spacing:0.01em}" +
      ".tt-sub{font-size:9.5pt;margin-top:2px;color:#1e293b}" +
      ".tt-cols{flex:1;display:flex;gap:7mm;align-items:stretch;min-height:0}" +
      ".tt-col{flex:1 1 0;min-width:0;font-size:8.5pt;line-height:1.22}" +
      ".tt-day{margin:0 0 3.5mm}" +
      ".tt-day-h{display:block;border:1.25px solid #0f172a;border-bottom:1.75px solid #0f172a;" +
      "padding:2px 6px;font-weight:700;font-size:8.5pt;margin:0 0 0;letter-spacing:0.02em;" +
      "text-align:center;background:#f8fafc}" +
      ".tt-row{display:grid;grid-template-columns:4.2em 3.6em;column-gap:4px;" +
      "justify-content:start;align-items:center;padding:1px 4px;" +
      "border-left:1px solid #0f172a;border-right:1px solid #0f172a;border-bottom:1px solid #94a3b8}" +
      ".tt-day .tt-row:last-child{border-bottom:1.25px solid #0f172a}" +
      ".tt-time{font-variant-numeric:tabular-nums;color:#0f172a}" +
      ".tt-h{font-variant-numeric:tabular-nums;font-weight:600;text-align:right}" +
      ".tt-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;" +
      "margin-top:5mm;padding-top:2mm;border-top:1px solid #94a3b8;font-size:7.5pt;color:#334155}" +
      ".tt-foot-txt{flex:1;min-width:0;line-height:1.35}" +
      ".tt-logo,.ss-print-logo.tt-logo{height:28px;width:auto;max-width:168px;flex-shrink:0}.ss-print-logo svg{height:28px;width:auto;display:block}" +
      "@media print{html,body{background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}" +
      ".tt-page{min-height:auto;height:auto}}" +
      "</style></head><body>" +
      pageHtml +
      "<script>window.onload=function(){setTimeout(function(){window.focus();window.print();},180);}<\/script>" +
      "</body></html>"
    );
  }

  async function fetchTideTimeline(lat, lon, start, end) {
    const url =
      TIDES_TIMELINE +
      "?latitude=" +
      encodeURIComponent(lat) +
      "&longitude=" +
      encodeURIComponent(lon) +
      "&start=" +
      encodeURIComponent(toIsoZ(start)) +
      "&end=" +
      encodeURIComponent(toIsoZ(end)) +
      "&units=meters";
    const res = await fetch(url, { credentials: "omit" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return res.json();
  }

  function buildWeatherPrintHtml(meta) {
    const logoHtml = setsailPrintLogoHtml("wx-logo");
    const titleLine = escHtml(meta.title || "Weather forecast");
    const subLine = escHtml(meta.subtitle || "");
    const rangeLine = escHtml(meta.rangeLabel || "");
    const credit = escHtml(
      meta.credit ||
        "Hourly weather via Open-Meteo (land + marine). Not for navigation — verify with official sources."
    );
    const days = meta.days || [];
    const tzCtx = meta.tzCtx || {};

    const dayHtml = days
      .map(function (day) {
        const rows = (day.rows || [])
          .map(function (r) {
            const wind =
              Number.isFinite(Number(r.windKt))
                ? fmtWxNum(r.windKt, 0) + " / " + fmtWxDir(r.windDir)
                : "—";
            const gust = Number.isFinite(Number(r.gustKt)) ? fmtWxNum(r.gustKt, 0) : "—";
            const air = Number.isFinite(Number(r.airC)) ? fmtWxNum(r.airC, 1) : "—";
            const qnh = Number.isFinite(Number(r.pressureMb)) ? fmtWxNum(r.pressureMb, 0) : "—";
            const hs = Number.isFinite(Number(r.waveHs))
              ? fmtWxNum(r.waveHs, 1) + " / " + fmtWxDir(r.waveDir)
              : "—";
            const tp = Number.isFinite(Number(r.wavePeriod)) ? fmtWxNum(r.wavePeriod, 0) : "—";
            const sst = Number.isFinite(Number(r.sstC)) ? fmtWxNum(r.sstC, 1) : "—";
            return (
              "<tr>" +
              "<td>" +
              escHtml(formatWxHourLabel(r.time, tzCtx)) +
              "</td>" +
              "<td>" +
              escHtml(wind) +
              "</td>" +
              "<td>" +
              escHtml(gust) +
              "</td>" +
              "<td>" +
              escHtml(air) +
              "</td>" +
              "<td>" +
              escHtml(qnh) +
              "</td>" +
              "<td>" +
              escHtml(hs) +
              "</td>" +
              "<td>" +
              escHtml(tp) +
              "</td>" +
              "<td>" +
              escHtml(sst) +
              "</td></tr>"
            );
          })
          .join("");
        const winds = wxNums(day.rows, "windKt");
        const waves = wxNums(day.rows, "waveHs");
        const airs = wxNums(day.rows, "airC");
        const summary =
          "Wind " +
          wxRangeLabel(winds, 0, " kn") +
          " · Waves " +
          wxRangeLabel(waves, 1, " m") +
          " · Air " +
          wxRangeLabel(airs, 0, "°");
        return (
          '<section class="wx-day">' +
          '<div class="wx-day-h"><span>' +
          escHtml(formatWxDayHeader(day.key, tzCtx)) +
          '</span><span class="wx-day-sum">' +
          escHtml(summary) +
          "</span></div>" +
          '<table class="wx-tbl"><thead><tr>' +
          "<th>LT</th><th>Wind kn/°</th><th>Gust</th><th>Air °C</th><th>QNH</th>" +
          "<th>Hs m / °</th><th>Tp s</th><th>SST °C</th>" +
          "</tr></thead><tbody>" +
          rows +
          "</tbody></table></section>"
        );
      })
      .join("");

    return (
      "<!DOCTYPE html><html><head><meta charset=\"utf-8\"/>" +
      "<title>" +
      titleLine +
      " — Hourly weather</title>" +
      "<style>" +
      "@page{size:A4 portrait;margin:9mm}" +
      "*{box-sizing:border-box}" +
      "html,body{margin:0;padding:0;background:#fff;color:#0f172a;" +
      "font-family:'Segoe UI',Calibri,Arial,sans-serif}" +
      ".wx-wrap{padding:2mm}" +
      ".wx-head{text-align:center;margin:0 0 5mm;line-height:1.25}" +
      ".wx-title{font-size:15pt;font-weight:700}" +
      ".wx-sub{font-size:9.5pt;margin-top:2px;color:#1e293b}" +
      ".wx-note{font-size:8pt;color:#475569;margin-top:3px}" +
      ".wx-day{margin:0 0 5mm;page-break-inside:avoid}" +
      ".wx-day-h{display:flex;justify-content:space-between;gap:8px;align-items:baseline;" +
      "border:1.25px solid #0f172a;background:#f1f5f9;padding:3px 7px;font-weight:700;font-size:9pt}" +
      ".wx-day-sum{font-weight:600;font-size:8pt;color:#334155;text-align:right}" +
      ".wx-tbl{width:100%;border-collapse:collapse;font-size:8pt;" +
      "font-variant-numeric:tabular-nums}" +
      ".wx-tbl th,.wx-tbl td{border:1px solid #94a3b8;padding:2px 4px;text-align:center}" +
      ".wx-tbl th{background:#e2e8f0;font-size:7.5pt;font-weight:700}" +
      ".wx-tbl td:first-child,.wx-tbl th:first-child{text-align:left;width:3.2em}" +
      ".wx-tbl tbody tr:nth-child(even){background:#f8fafc}" +
      ".wx-tbl tbody tr:nth-child(6n){border-bottom:1.5px solid #64748b}" +
      ".wx-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;" +
      "margin-top:4mm;padding-top:2mm;border-top:1px solid #94a3b8;font-size:7.5pt;color:#334155}" +
      ".wx-logo,.ss-print-logo.wx-logo{height:34px;width:auto;max-width:190px;flex-shrink:0}.ss-print-logo svg{height:34px;width:auto;display:block}" +
      "@media print{html,body{background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}" +
      ".wx-day{break-inside:avoid}}" +
      "</style></head><body><div class=\"wx-wrap\">" +
      '<header class="wx-head"><div class="wx-title">' +
      titleLine +
      '</div><div class="wx-sub">' +
      subLine +
      (rangeLine ? (subLine ? " · " : "") + rangeLine : "") +
      '</div><div class="wx-note">FULL HOURLY FORECAST (local time) — wind kn / from ° · waves Hs m / from °</div></header>' +
      dayHtml +
      '<footer class="wx-foot"><div>' +
      credit +
      '</div>' + logoHtml + '</footer></div>' +
      "<script>window.onload=function(){setTimeout(function(){window.focus();window.print();},180);}<\/script>" +
      "</body></html>"
    );
  }

  async function ssPortCardPrint(el, kind) {
    const card = cardRootFromEl(el);
    if (!card) return;
    const title = ((card.querySelector(".ss-port-name") || {}).textContent || "Port").trim();
    const k = kind || "tides";

    function openPrintWindow(features) {
      // Do NOT use noopener — it returns null / a sealed about:blank handle in Chromium,
      // so document.write never reaches the tab and print preview never opens.
      const w = global.open("about:blank", "_blank", features || "width=900,height=1100");
      if (w) {
        try { w.opener = null; } catch (eOp) {}
      }
      return w;
    }

    function writePrintDoc(w, html) {
      if (!w || w.closed) return false;
      try {
        w.document.open();
        w.document.write(html);
        w.document.close();
        return true;
      } catch (e) {
        console.warn("[SetSail] print document write failed", e);
        return false;
      }
    }

    if (k === "weather") {
      const lat = Number(card.getAttribute("data-lat"));
      const lon = Number(card.getAttribute("data-lon"));
      const tzCtx = cardTzCtx(card);
      const fromEl = card.querySelector('[data-role="wx-from"]');
      const toEl = card.querySelector('[data-role="wx-to"]');
      const fromYmd = (fromEl && fromEl.value) || localYmdInTz(new Date(), tzCtx);
      const toYmd = (toEl && toEl.value) || fromYmd;
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;

      const btn = el && el.closest ? el.closest(".ss-port-print-btn") || el : el;
      const prevDisabled = btn && btn.disabled;
      if (btn) {
        btn.disabled = true;
        btn.classList.add("is-busy");
      }

      const w = openPrintWindow("width=920,height=1100");
      if (!w) {
        if (btn) {
          btn.disabled = !!prevDisabled;
          btn.classList.remove("is-busy");
        }
        if (typeof global.showSetSailToast === "function") {
          global.showSetSailToast("Allow pop-ups to print the weather forecast.", "info");
        }
        return;
      }
      writePrintDoc(
        w,
        "<!DOCTYPE html><html><head><meta charset=\"utf-8\"/><title>Weather</title></head>" +
          "<body style=\"font:14px system-ui;padding:32px;color:#334155\">Loading hourly weather…</body></html>"
      );

      try {
        const range = clampPortWxDateRange(fromYmd, toYmd);
        if (fromEl && fromEl.value !== range.fromYmd) fromEl.value = range.fromYmd;
        if (toEl && toEl.value !== range.toYmd) toEl.value = range.toYmd;
        const pack = await fetchPortWeatherOpenMeteo(lat, lon, range.fromYmd, range.toYmd);
        if (w.closed) return;
        const days = groupWxRowsByDay(pack.rows || [], tzCtx);
        if (!days.length) throw new Error("empty weather");
        const coords = formatCoordDms(lat, lon);
        const html = buildWeatherPrintHtml({
          title: title,
          subtitle: coords,
          rangeLabel: formatRangeLabel(range.fromYmd, range.toYmd),
          credit:
            "Hourly weather via Open-Meteo (forecast + marine). Not for navigation — cross-check official met sources.",
          days: days,
          tzCtx: tzCtx
        });
        writePrintDoc(w, html);
      } catch (err) {
        try {
          writePrintDoc(
            w,
            "<!DOCTYPE html><html><head><meta charset=\"utf-8\"/></head><body style=\"font:14px system-ui;padding:32px;color:#b91c1c\">" +
              "Could not build hourly weather for this range. Try again or shorten the date range." +
              "</body></html>"
          );
        } catch (e2) {}
        console.warn("[SetSail] weather print failed", err);
      } finally {
        if (btn) {
          btn.disabled = !!prevDisabled;
          btn.classList.remove("is-busy");
        }
      }
      return;
    }

    if (k !== "tides") {
      const panel = card.querySelector('.ss-port-panel[data-panel="' + k + '"] .ss-port-content');
      if (!panel) return;
      const w = openPrintWindow("width=720,height=900");
      if (!w) {
        if (typeof global.showSetSailToast === "function") {
          global.showSetSailToast("Allow pop-ups to print.", "info");
        }
        return;
      }
      writePrintDoc(
        w,
        "<!DOCTYPE html><html><head><meta charset=\"utf-8\"/><title>" +
          escHtml(title) +
          "</title>" +
          "<style>body{font:14px/1.45 system-ui,sans-serif;color:#0f172a;padding:24px}" +
          "h1{font-size:18px;margin:0 0 8px}table{width:100%;border-collapse:collapse}" +
          "th,td{border-bottom:1px solid #cbd5e1;padding:6px 8px;text-align:left;font-size:13px}" +
          "@media print{body{padding:0}}</style></head><body>" +
          "<h1>" +
          escHtml(title) +
          "</h1>" +
          panel.innerHTML +
          "<script>window.onload=function(){setTimeout(function(){window.focus();window.print();},200);}<\/script></body></html>"
      );
      return;
    }

    const lat = Number(card.getAttribute("data-lat"));
    const lon = Number(card.getAttribute("data-lon"));
    const tzCtx = cardTzCtx(card);
    const fromEl = card.querySelector('[data-role="tide-from"]');
    const toEl = card.querySelector('[data-role="tide-to"]');
    const fromYmd = (fromEl && fromEl.value) || localYmdInTz(new Date(), tzCtx);
    const toYmd = (toEl && toEl.value) || fromYmd;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;

    const btn = el && el.closest ? el.closest(".ss-port-print-btn") || el : el;
    const prevDisabled = btn && btn.disabled;
    if (btn) {
      btn.disabled = true;
      btn.classList.add("is-busy");
    }

    const w = openPrintWindow("width=900,height=1100");
    if (!w) {
      if (btn) {
        btn.disabled = !!prevDisabled;
        btn.classList.remove("is-busy");
      }
      if (typeof global.showSetSailToast === "function") {
        global.showSetSailToast("Allow pop-ups to print the tide table.", "info");
      }
      return;
    }
    writePrintDoc(
      w,
      "<!DOCTYPE html><html><head><meta charset=\"utf-8\"/><title>Tide table</title></head>" +
        "<body style=\"font:14px system-ui;padding:32px;color:#334155\">Loading tide table…</body></html>"
    );

    try {
      const start = portDayStartUtc(fromYmd, tzCtx);
      const end = new Date(portDayStartUtc(toYmd, tzCtx).getTime() + 86400000);
      const data = await fetchTideTimeline(lat, lon, start, end);
      if (w.closed) return;
      const station = (data && data.station) || {};
      const stationName = station.name || title;
      const stLat = Number(station.latitude);
      const stLon = Number(station.longitude);
      const useLat = Number.isFinite(stLat) ? stLat : lat;
      const useLon = Number.isFinite(stLon) ? stLon : lon;
      const coords = formatCoordDms(useLat, useLon);
      const country = station.country || station.region || "";
      const printTz = {
        timezone: station.timezone || tzCtx.timezone || "",
        lon: useLon
      };
      let rows = hourlyRowsFromTimeline(data.timeline || [], printTz);
      rows = applyTideTrendColors(rows);
      const days = groupHourlyByDay(rows);
      if (!days.length) throw new Error("empty timeline");
      const pages = packTidePrintPages(days, { cols: 3, rowsPerCol: 46 });
      const datumName = data.datum || station.chart_datum || "Chart Datum";
      let credit =
        "Tide predictions via Open Waters / Slackwater. Not for navigation.";
      if (station.license && station.license.type) {
        credit =
          "Source: Open Waters / Slackwater (" +
          String(station.license.type).toUpperCase() +
          "). Not for navigation.";
      }
      const html = buildAdmiraltyTidePrintHtml({
        title: stationName,
        subtitle: [coords, country].filter(Boolean).join("  "),
        rangeLabel: formatRangeLabel(fromYmd, toYmd),
        datum: datumName,
        credit: credit,
        pages: pages
      });
      writePrintDoc(w, html);
    } catch (err) {
      try {
        writePrintDoc(
          w,
          "<!DOCTYPE html><html><head><meta charset=\"utf-8\"/></head><body style=\"font:14px system-ui;padding:32px;color:#b91c1c\">" +
            "Could not build tide table for this range. Try again or shorten the date range." +
            "</body></html>"
        );
      } catch (e2) {}
      console.warn("[SetSail] tide print failed", err);
    } finally {
      if (btn) {
        btn.disabled = !!prevDisabled;
        btn.classList.remove("is-busy");
      }
    }
  }

  function stationToPort(st) {
    const lat = Number(st.latitude);
    const lon = Number(st.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    const rawId = String(st.id || "").replace(/[^a-zA-Z0-9_-]/g, "_");
    if (!rawId) return null;
    const cc = String(st.country_code || "").slice(0, 2).toUpperCase() || "UN";
    return {
      id: "ow-" + rawId.slice(0, 48),
      name: st.name || "Tide station",
      country: st.country || "",
      countryCode: cc,
      region: st.region || st.locality || "",
      unlocode: "",
      coords: [lat, lon],
      approachCoords: [lat, lon],
      owStationId: st.id,
      source: "openwaters",
      fairways: [],
      timezone: st.timezone || ""
    };
  }

  function nearExistingPort(lat, lon, db, maxKm) {
    for (let i = 0; i < db.length; i++) {
      const p = db[i];
      const c = portLatLon(p);
      if (!Number.isFinite(c.lat) || !Number.isFinite(c.lon)) continue;
      if (haversineKm(lat, lon, c.lat, c.lon) <= maxKm) return true;
    }
    return false;
  }

  async function expandPortsFromOpenWaters(opts) {
    if (owPortsExpandPromise) return owPortsExpandPromise;
    owPortsExpandPromise = (async () => {
      const db = global.PORT_DEPTHS_DB;
      if (!db || !Array.isArray(db)) return { added: 0 };
      const maxPerHub = (opts && opts.maxPerHub) || 8;
      const minSepKm = (opts && opts.minSepKm) || 35;
      const added = [];
      const seenIds = new Set(db.map((p) => p.id));

      await Promise.all(
        OW_PORT_HUBS.map(async ([lat, lon]) => {
          try {
            const url =
              TIDES_STATIONS +
              "?latitude=" + encodeURIComponent(lat) +
              "&longitude=" + encodeURIComponent(lon) +
              "&maxDistance=900&maxResults=" + encodeURIComponent(maxPerHub);
            const res = await fetch(url, { credentials: "omit" });
            if (!res.ok) return;
            const list = await res.json();
            if (!Array.isArray(list)) return;
            for (let i = 0; i < list.length; i++) {
              const port = stationToPort(list[i]);
              if (!port || seenIds.has(port.id)) continue;
              if (nearExistingPort(port.coords[0], port.coords[1], db.concat(added), minSepKm)) continue;
              seenIds.add(port.id);
              added.push(port);
            }
          } catch (e) {}
        })
      );

      added.forEach((p) => db.push(p));
      return { added: added.length };
    })().catch((err) => {
      owPortsExpandPromise = null;
      throw err;
    });
    return owPortsExpandPromise;
  }

  // Auto-load tides when a port popup opens
  if (typeof document !== "undefined") {
    document.addEventListener(
      "click",
      (ev) => {
        const tab = ev.target && ev.target.closest && ev.target.closest(".ss-port-tab");
        if (tab && !tab.getAttribute("onclick")) ssPortCardTab(tab);
      },
      true
    );
  }


  /* =========================================================================
     BATHYMETRY & LAND ELEVATION 1x1 NM CURSOR PICK QUERY HELPER (v5.261)
     Queries both rendered & decoded vector-tile features (contours / isobaths,
     spot soundings, and ECDIS land elevation contours) intersecting the exact
     1x1 NM frame around the right-click point.
     ========================================================================= */
  function formatBathymetryPickPopupHtml(item) {
    const isSounding = item.kind === "sounding";
    const isElev = item.kind === "elevation";
    const depthStr = Number.isFinite(item.depthM)
      ? (Math.abs(item.depthM - Math.round(item.depthM)) < 0.05 ? String(Math.round(item.depthM)) : item.depthM.toFixed(1))
      : "—";
    const icon = isElev ? "⛰️" : (isSounding ? "🔹" : "🌊");
    const title = isElev
      ? (depthStr + " m Elevation Contour")
      : (isSounding ? ("Spot Sounding " + depthStr + " m") : (depthStr + " m Isobath"));
    const badge = isElev ? "LNDELV" : (isSounding ? "SOUNDG" : "DEPCNT");
    const s57Class = isElev
      ? "S-57 LNDELV (Land Elevation Contour)"
      : (isSounding ? "S-57 SOUNDG (Charted Spot Sounding)" : "S-57 DEPCNT (Depth Contour / Isobath)");
    const posDms = (typeof global.formatLatLonDMS === "function")
      ? global.formatLatLonDMS(item.lat, item.lon)
      : (formatCoordDms(item.lat, item.lon));
    const safetyNote = isElev
      ? "Topographic elevation above mean sea level (AWS Terrarium DEM)."
      : (item.depthM <= 10
          ? "SHALLOW WATER (< 10 m): Verify UKC, squat, and tide height before crossing."
          : item.depthM <= 20
            ? "COASTAL / APPROACH DEPTH (10–20 m): Monitor echo sounder and safety contour."
            : "Deep water seabed bathymetry contour / sounding relative to chart datum.");
    const accent = isElev ? "#d97706" : (item.depthM <= 10 ? "#ef4444" : (item.depthM <= 20 ? "#f59e0b" : "#22d3ee"));

    return (
      '<div class="ss-ais-popup-body ss-buoy-popup-body">' +
        '<div class="ss-ais-head">' +
          '<span class="ss-ais-name" title="' + escHtml(title) + '">' + icon + " " + escHtml(title) + '</span>' +
          '<span class="ss-ais-mode is-ais" style="background:' + accent + '22;color:' + accent + ';border:1px solid ' + accent + '66;">' + badge + '</span>' +
        '</div>' +
        '<div class="ss-ais-row"><span class="ss-ais-k">CLASS</span><span class="ss-ais-v">' + escHtml(s57Class) + '</span></div>' +
        '<div class="ss-ais-row"><span class="ss-ais-k">' + (isElev ? "HEIGHT" : "DEPTH") + '</span><span class="ss-ais-v" style="color:' + accent + ';font-family:monospace;font-weight:700;">' + depthStr + ' m</span></div>' +
        '<div class="ss-ais-row"><span class="ss-ais-k">DATUM</span><span class="ss-ais-v">' + (isElev ? "MSL (Terrarium)" : "Charted Seabed (Metres)") + '</span></div>' +
        '<div class="ss-ais-row"><span class="ss-ais-k">DIST</span><span class="ss-ais-v">' + item.distNm.toFixed(2) + ' NM from cursor</span></div>' +
        '<div class="ss-ais-row"><span class="ss-ais-k">POS</span><span class="ss-ais-v" style="font-family:monospace;font-size:10px;">' + escHtml(posDms) + '</span></div>' +
        '<div class="ss-ais-foot" style="margin-top:4px;padding:3px 5px;background:rgba(255,255,255,0.06);border-left:2px solid ' + accent + ';border-radius:2px;font-size:10px;color:#cbd5e1;line-height:1.35;">' + escHtml(safetyNote) + '</div>' +
        '<div class="ss-ais-foot">ECDIS Bathymetry · Open Waters Seascape</div>' +
      '</div>'
    );
  }

  function _clipSegmentToBox1x1(aLat, aLonRaw, bLat, bLonRaw, box) {
    const cLat = box.lat;
    const cLon = box.lon;
    const dLat = box.dLat;
    const dLon = box.dLon;
    const cosLat = box.cosLat;
    const aLon = cLon + (((aLonRaw - cLon + 540) % 360) - 180);
    const bLon = cLon + (((bLonRaw - cLon + 540) % 360) - 180);
    const xMin = cLon - dLon;
    const xMax = cLon + dLon;
    const yMin = cLat - dLat;
    const yMax = cLat + dLat;
    const dx = bLon - aLon;
    const dy = bLat - aLat;
    let t0 = 0;
    let t1 = 1;
    const p = [-dx, dx, -dy, dy];
    const q = [aLon - xMin, xMax - aLon, aLat - yMin, yMax - aLat];
    for (let i = 0; i < 4; i++) {
      if (Math.abs(p[i]) < 1e-12) {
        if (q[i] < 0) return null;
      } else {
        const r = q[i] / p[i];
        if (p[i] < 0) {
          if (r > t1) return null;
          if (r > t0) t0 = r;
        } else {
          if (r < t0) return null;
          if (r < t1) t1 = r;
        }
      }
    }
    if (t0 > t1) return null;
    const sx0 = (aLon + dx * t0 - cLon) * 60 * cosLat;
    const sy0 = (aLat + dy * t0 - cLat) * 60;
    const sx1 = (aLon + dx * t1 - cLon) * 60 * cosLat;
    const sy1 = (aLat + dy * t1 - cLat) * 60;
    const vx = sx1 - sx0;
    const vy = sy1 - sy0;
    const len2 = vx * vx + vy * vy;
    const u = len2 > 1e-10 ? Math.max(0, Math.min(1, -(sx0 * vx + sy0 * vy) / len2)) : 0;
    const bestT = t0 + u * (t1 - t0);
    const hitLat = aLat + dy * bestT;
    const hitLon = (((aLon + dx * bestT) + 540) % 360) - 180;
    const distNm = Math.hypot(sx0 + u * vx, sy0 + u * vy);
    return { distNm: distNm, hitLat: hitLat, hitLon: hitLon };
  }

  function _pointInBox1x1(pLat, pLonRaw, box) {
    if (!Number.isFinite(pLat) || !Number.isFinite(pLonRaw)) return null;
    if (Math.abs(pLat - box.lat) > box.dLat) return null;
    const dLonSigned = (((pLonRaw - box.lon + 540) % 360) - 180);
    if (Math.abs(dLonSigned) > box.dLon) return null;
    const dy = (pLat - box.lat) * 60;
    const dx = dLonSigned * 60 * box.cosLat;
    return {
      distNm: Math.hypot(dx, dy),
      hitLat: pLat,
      hitLon: (((box.lon + dLonSigned) + 540) % 360) - 180
    };
  }

  function queryOpenWatersBathymetryPick(map, bathyLayer, box) {
    const out = [];
    if (!map || !box) return out;

    const north = box.lat + box.dLat;
    const south = box.lat - box.dLat;
    const east = box.lon + box.dLon;
    const west = box.lon - box.dLon;

    let pixelBbox = null;
    try {
      if (typeof map.latLngToContainerPoint === "function") {
        const pNW = map.latLngToContainerPoint([north, west]);
        const pSE = map.latLngToContainerPoint([south, east]);
        const minX = Math.min(pNW.x, pSE.x) - 2;
        const minY = Math.min(pNW.y, pSE.y) - 2;
        const maxX = Math.max(pNW.x, pSE.x) + 2;
        const maxY = Math.max(pNW.y, pSE.y) + 2;
        pixelBbox = [[minX, minY], [maxX, maxY]];
      }
    } catch (ePx) {}

    // 1. Bathymetry Isobaths (contours) & Spot Soundings (soundings)
    const gl = bathyLayer && typeof bathyLayer.getMaplibreMap === "function" ? bathyLayer.getMaplibreMap() : null;
    if (gl && bathyLayer && map.hasLayer && map.hasLayer(bathyLayer)) {
      try {
        if (typeof bathyLayer._syncView === "function") bathyLayer._syncView(true);
      } catch (eSv) {}

      const contourHits = [];
      const soundingHits = [];

      const inspectContourFeat = (feat) => {
        if (!feat || !feat.geometry) return;
        const props = feat.properties || {};
        if (props.sys === "ft") return;
        const rawD = props.depth_abs_m != null ? Number(props.depth_abs_m) : (props.depth_m != null ? Math.abs(Number(props.depth_m)) : NaN);
        if (!Number.isFinite(rawD)) return;
        const gType = feat.geometry.type;
        const coords = feat.geometry.coordinates;
        if (!Array.isArray(coords)) return;
        const lines = gType === "LineString" ? [coords] : (gType === "MultiLineString" ? coords : []);
        let best = null;
        for (let li = 0; li < lines.length; li++) {
          const ln = lines[li];
          if (!Array.isArray(ln) || ln.length < 2) continue;
          for (let i = 0; i < ln.length - 1; i++) {
            const a = ln[i];
            const b = ln[i + 1];
            if (!a || !b) continue;
            const clip = _clipSegmentToBox1x1(Number(a[1]), Number(a[0]), Number(b[1]), Number(b[0]), box);
            if (clip && (!best || clip.distNm < best.distNm)) {
              best = clip;
            }
          }
        }
        if (best) {
          contourHits.push({
            kind: "isobath",
            depthM: rawD,
            distNm: best.distNm,
            lat: best.hitLat,
            lon: best.hitLon
          });
        }
      };

      const inspectSoundingFeat = (feat) => {
        if (!feat || !feat.geometry) return;
        const props = feat.properties || {};
        if (props.sys === "ft") return;
        const rawD = props.depth_m != null ? Math.abs(Number(props.depth_m)) : (props.depth_abs_m != null ? Number(props.depth_abs_m) : NaN);
        if (!Number.isFinite(rawD)) return;
        const gType = feat.geometry.type;
        const coords = feat.geometry.coordinates;
        if (!Array.isArray(coords)) return;
        const pts = gType === "Point" ? [coords] : (gType === "MultiPoint" ? coords : []);
        for (let pi = 0; pi < pts.length; pi++) {
          const pt = pts[pi];
          if (!pt || pt.length < 2) continue;
          const hit = _pointInBox1x1(Number(pt[1]), Number(pt[0]), box);
          if (hit) {
            soundingHits.push({
              kind: "sounding",
              depthM: rawD,
              distNm: hit.distNm,
              lat: hit.hitLat,
              lon: hit.hitLon
            });
          }
        }
      };

      try {
        if (pixelBbox && typeof gl.queryRenderedFeatures === "function") {
          const renLayers = [];
          if (gl.getLayer && gl.getLayer("ow-bathy-contours")) renLayers.push("ow-bathy-contours");
          if (gl.getLayer && gl.getLayer("ow-bathy-soundings")) renLayers.push("ow-bathy-soundings");
          if (renLayers.length) {
            const renFeats = gl.queryRenderedFeatures(pixelBbox, { layers: renLayers }) || [];
            for (let i = 0; i < renFeats.length; i++) {
              const rf = renFeats[i];
              const lid = rf && rf.layer && rf.layer.id;
              if (lid === "ow-bathy-soundings" || rf.sourceLayer === "soundings") {
                inspectSoundingFeat(rf);
              } else {
                inspectContourFeat(rf);
              }
            }
          }
        }
      } catch (eRen) {}

      try {
        if (typeof gl.querySourceFeatures === "function" && gl.getSource && gl.getSource("seascape-vector")) {
          const srcContours = gl.querySourceFeatures("seascape-vector", { sourceLayer: "contours" }) || [];
          for (let i = 0; i < srcContours.length; i++) {
            inspectContourFeat(srcContours[i]);
          }
          const srcSoundings = gl.querySourceFeatures("seascape-vector", { sourceLayer: "soundings" }) || [];
          for (let i = 0; i < srcSoundings.length; i++) {
            inspectSoundingFeat(srcSoundings[i]);
          }
        }
      } catch (eSrc) {}

      // Sort & deduplicate contiguous MVT contour chunks of identical depth
      contourHits.sort((a, b) => a.distNm - b.distNm);
      const keptContours = [];
      for (let i = 0; i < contourHits.length; i++) {
        const c = contourHits[i];
        let dup = false;
        for (let k = 0; k < keptContours.length; k++) {
          const prev = keptContours[k];
          if (Math.abs(prev.depthM - c.depthM) < 0.05) {
            const dLatNm = (prev.lat - c.lat) * 60;
            const dLonNm = (((prev.lon - c.lon + 540) % 360) - 180) * 60 * box.cosLat;
            if (Math.hypot(dLatNm, dLonNm) < 0.25) {
              dup = true;
              break;
            }
          }
        }
        if (!dup) keptContours.push(c);
      }

      for (let i = 0; i < keptContours.length; i++) {
        const item = keptContours[i];
        const depthLabel = Math.abs(item.depthM - Math.round(item.depthM)) < 0.05
          ? String(Math.round(item.depthM))
          : item.depthM.toFixed(1);
        const badgeColor = item.depthM <= 10 ? "#ef4444" : (item.depthM <= 20 ? "#f59e0b" : "#22d3ee");
        out.push({
          id: "bathy_isobath_" + depthLabel + "_" + item.lat.toFixed(4) + "_" + item.lon.toFixed(4),
          category: "BATHYMETRY",
          catBadge: "ISOBATH",
          badgeColor: badgeColor,
          icon: "🌊",
          name: depthLabel + " m Isobath",
          subtitle: "Depth Contour (DEPCNT) · " + depthLabel + " m · " + item.distNm.toFixed(2) + " NM",
          distNm: item.distNm,
          lat: item.lat,
          lon: item.lon,
          popupHtml: formatBathymetryPickPopupHtml(item)
        });
      }

      // Deduplicate & add spot soundings
      soundingHits.sort((a, b) => a.distNm - b.distNm);
      const seenSnd = new Set();
      for (let i = 0; i < soundingHits.length; i++) {
        const s = soundingHits[i];
        const depthLabel = Math.abs(s.depthM - Math.round(s.depthM)) < 0.05
          ? String(Math.round(s.depthM))
          : s.depthM.toFixed(1);
        const key = depthLabel + "_" + s.lat.toFixed(4) + "_" + s.lon.toFixed(4);
        if (seenSnd.has(key)) continue;
        seenSnd.add(key);
        const badgeColor = s.depthM <= 10 ? "#fb7185" : "#38bdf8";
        out.push({
          id: "bathy_sounding_" + key,
          category: "BATHYMETRY",
          catBadge: "SOUNDG",
          badgeColor: badgeColor,
          icon: "🔹",
          name: "Sounding " + depthLabel + " m",
          subtitle: "Charted Depth (SOUNDG) · " + depthLabel + " m · " + s.distNm.toFixed(2) + " NM",
          distNm: s.distNm,
          lat: s.lat,
          lon: s.lon,
          popupHtml: formatBathymetryPickPopupHtml(s)
        });
      }
    }

    // 2. ECDIS Land Elevation Contours (when active on ECDIS chart at z >= 9)
    try {
      if (_ecdisElevWanted && _ecdisElevLayer && map.hasLayer && map.hasLayer(_ecdisElevLayer)) {
        const elevGl = _ecdisElevLayer.getMaplibreMap && _ecdisElevLayer.getMaplibreMap();
        if (elevGl && pixelBbox && typeof elevGl.queryRenderedFeatures === "function" && elevGl.getLayer && elevGl.getLayer("ecdis-elev-lines")) {
          const elevFeats = elevGl.queryRenderedFeatures(pixelBbox, { layers: ["ecdis-elev-lines"] }) || [];
          const elevMap = new Map();
          for (let i = 0; i < elevFeats.length; i++) {
            const ef = elevFeats[i];
            const ele = ef && ef.properties && Number(ef.properties.ele);
            if (!Number.isFinite(ele) || ele <= 0 || !ef.geometry) continue;
            const coords = ef.geometry.coordinates;
            const lines = ef.geometry.type === "LineString" ? [coords] : (ef.geometry.type === "MultiLineString" ? coords : []);
            for (let li = 0; li < lines.length; li++) {
              const ln = lines[li];
              if (!Array.isArray(ln) || ln.length < 2) continue;
              for (let si = 0; si < ln.length - 1; si++) {
                const clip = _clipSegmentToBox1x1(Number(ln[si][1]), Number(ln[si][0]), Number(ln[si + 1][1]), Number(ln[si + 1][0]), box);
                if (clip) {
                  const prev = elevMap.get(ele);
                  if (!prev || clip.distNm < prev.distNm) {
                    elevMap.set(ele, { kind: "elevation", depthM: ele, distNm: clip.distNm, lat: clip.hitLat, lon: clip.hitLon });
                  }
                }
              }
            }
          }
          elevMap.forEach((item, ele) => {
            out.push({
              id: "ecdis_elev_" + ele,
              category: "ELEVATION",
              catBadge: "ELEV",
              badgeColor: "#d97706",
              icon: "⛰️",
              name: ele + " m Land Contour",
              subtitle: "Land Elevation (LNDELV) · " + ele + " m · " + item.distNm.toFixed(2) + " NM",
              distNm: item.distNm,
              lat: item.lat,
              lon: item.lon,
              popupHtml: formatBathymetryPickPopupHtml(item)
            });
          });
        }
      }
    } catch (eElevPick) {}

    return out;
  }

  global.ensureOpenWatersMapLibre = ensureMapLibreReady;
  global.queryOpenWatersBathymetryPick = queryOpenWatersBathymetryPick;
  global.createOpenWatersBathymetryLayer = createBathymetryLayer;
  global.createEcdisElevationContourLayer = createEcdisElevationContourLayer;
  global.syncEcdisLandElevationContours = syncEcdisLandElevationContours;
  global.ECDIS_ELEV_MIN_ZOOM = ECDIS_ELEV_MIN_ZOOM;
  global.wireOpenWatersGlLayerResize = wireGlLayerResize;
  global.waitForOpenWatersGlStyle = waitForGlStyle;
  global.waitForOpenWatersBathymetryReady = waitForBathymetryReady;
  global.flashOpenWatersLayerStatus = flashOwStatus;
  global.buildPortOwHydroControlsHtml = buildPortHydroControlsHtml;
  global.buildPortCardHtml = buildPortCardHtml;
  global.ssPortCardTab = ssPortCardTab;
  global.ssPortCardLoad = ssPortCardLoad;
  global.ssPortCardPrint = ssPortCardPrint;
  global.ssSkyScrub = ssSkyScrub;
  global.ssSkyStep = ssSkyStep;
  global.ssSkyNow = ssSkyNow;
  global.ssSkyOnDateChange = ssSkyOnDateChange;
  global.wirePortCardInteractions = wirePortCardInteractions;
  global.expandPortsFromOpenWaters = expandPortsFromOpenWaters;
  // Legacy no-op so old onclick handlers don't throw
  global.togglePortOwHydro = function () {};
})(typeof window !== "undefined" ? window : globalThis);
