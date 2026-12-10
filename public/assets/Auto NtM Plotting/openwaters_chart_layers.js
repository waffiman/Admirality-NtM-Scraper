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

  function wxDirArrowHtml(dir) {
    const n = Number(dir);
    if (!Number.isFinite(n)) return "";
    const deg = Math.round(((n % 360) + 360) % 360);
    return (
      '<span class="ss-wx-dir" title="' +
      deg +
      '°" style="transform:rotate(' +
      deg +
      'deg)" aria-hidden="true">↑</span>'
    );
  }

  function wxWindClass(kt) {
    const n = Number(kt);
    if (!Number.isFinite(n)) return "is-calm";
    if (n >= 34) return "is-gale";
    if (n >= 22) return "is-fresh";
    if (n >= 11) return "is-mod";
    return "is-light";
  }

  function wxWaveClass(hs) {
    const n = Number(hs);
    if (!Number.isFinite(n)) return "";
    if (n >= 2.5) return "is-rough";
    if (n >= 1.25) return "is-mod";
    return "is-slight";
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

  function sampleWxRowsForPopup(rows) {
    // Popup stays scannable: 3-hour steps when the day is long; Print keeps every hour.
    if (!rows || rows.length <= 10) return rows || [];
    return rows.filter((r, idx) => {
      const d = new Date(r.time);
      if (!Number.isFinite(d.getTime())) return idx % 3 === 0;
      return d.getUTCHours() % 3 === 0;
    });
  }

  function renderWxHourRowHtml(r, tzCtx) {
    const windKt = Number(r.windKt);
    const waveHs = Number(r.waveHs);
    return (
      '<div class="ss-wx-hour ' +
      wxWindClass(windKt) +
      " " +
      wxWaveClass(waveHs) +
      '">' +
      '<div class="ss-wx-h-time">' +
      escHtml(formatWxHourLabel(r.time, tzCtx)) +
      "</div>" +
      '<div class="ss-wx-h-wind">' +
      wxDirArrowHtml(r.windDir) +
      '<span class="ss-wx-h-val">' +
      (Number.isFinite(windKt) ? escHtml(fmtWxNum(windKt, 0)) + "<small>kn</small>" : "—") +
      "</span>" +
      '<span class="ss-wx-h-sub">G ' +
      (Number.isFinite(Number(r.gustKt)) ? escHtml(fmtWxNum(r.gustKt, 0)) : "—") +
      "</span></div>" +
      '<div class="ss-wx-h-wave">' +
      wxDirArrowHtml(r.waveDir) +
      '<span class="ss-wx-h-val">' +
      (Number.isFinite(waveHs) ? escHtml(fmtWxNum(waveHs, 1)) + "<small>m</small>" : "—") +
      "</span>" +
      '<span class="ss-wx-h-sub">' +
      (Number.isFinite(Number(r.wavePeriod)) ? escHtml(fmtWxNum(r.wavePeriod, 0)) + "s" : "—") +
      "</span></div>" +
      '<div class="ss-wx-h-met">' +
      '<span>' +
      (Number.isFinite(Number(r.airC)) ? escHtml(fmtWxNum(r.airC, 0)) + "°" : "—") +
      "</span>" +
      "<span>" +
      (Number.isFinite(Number(r.pressureMb)) ? escHtml(fmtWxNum(r.pressureMb, 0)) : "—") +
      "</span>" +
      "<span>" +
      (Number.isFinite(Number(r.sstC)) ? "SST " + escHtml(fmtWxNum(r.sstC, 1)) + "°" : "SST —") +
      "</span></div></div>"
    );
  }

  function renderWeatherPanelHtml(rows, tzCtx, meta) {
    if (!rows || !rows.length) {
      return emptyInfo("Weather for this port was not found (Open-Meteo).");
    }
    const src = (meta && meta.source) || "Open-Meteo";
    const days = groupWxRowsByDay(rows, tzCtx);
    const dayHtml = days
      .map((day) => {
        const winds = wxNums(day.rows, "windKt");
        const gusts = wxNums(day.rows, "gustKt");
        const airs = wxNums(day.rows, "airC");
        const waves = wxNums(day.rows, "waveHs");
        const qnhs = wxNums(day.rows, "pressureMb");
        const preview = sampleWxRowsForPopup(day.rows);
        const chips =
          '<div class="ss-wx-chips">' +
          '<span class="ss-wx-chip"><b>Wind</b> ' +
          escHtml(wxRangeLabel(winds, 0, " kn")) +
          (gusts.length ? " · G " + escHtml(wxRangeLabel(gusts, 0, "")) : "") +
          "</span>" +
          '<span class="ss-wx-chip"><b>Waves</b> ' +
          escHtml(wxRangeLabel(waves, 1, " m")) +
          "</span>" +
          '<span class="ss-wx-chip"><b>Air</b> ' +
          escHtml(wxRangeLabel(airs, 0, "°")) +
          "</span>" +
          '<span class="ss-wx-chip"><b>QNH</b> ' +
          escHtml(wxRangeLabel(qnhs, 0, "")) +
          "</span></div>";
        return (
          '<article class="ss-wx-day">' +
          '<header class="ss-wx-day-h"><span>' +
          escHtml(formatWxDayHeader(day.key, tzCtx)) +
          '</span><span class="ss-wx-day-count">' +
          day.rows.length +
          " h</span></header>" +
          chips +
          '<div class="ss-wx-hours">' +
          preview.map((r) => renderWxHourRowHtml(r, tzCtx)).join("") +
          "</div></article>"
        );
      })
      .join("");
    return (
      '<div class="ss-wx-panel">' +
      '<div class="ss-port-meta">' +
      escHtml(src) +
      " · local time · 3 h preview · Print = full hourly</div>" +
      '<div class="ss-wx-days">' +
      dayHtml +
      "</div></div>"
    );
  }

  /** @deprecated alias kept for older callers */
  function renderWeatherTableHtml(rows, tzCtx, meta) {
    return renderWeatherPanelHtml(rows, tzCtx, meta);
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
      "&hourly=wind_speed_10m,wind_direction_10m,wind_gusts_10m,pressure_msl,temperature_2m" +
      "&wind_speed_unit=kn";
    const marUrl =
      "https://marine-api.open-meteo.com/v1/marine?" +
      common +
      "&hourly=wave_height,wave_direction,wave_period,sea_surface_temperature";
    const archiveUrl =
      "https://archive-api.open-meteo.com/v1/archive?" +
      common +
      "&hourly=wind_speed_10m,wind_direction_10m,wind_gusts_10m,pressure_msl,temperature_2m" +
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
        out.innerHTML = renderWeatherPanelHtml(pack.rows, tzCtx, { source: pack.source || "Open-Meteo" });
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

  function setsailLogoUrl() {
    try {
      return new URL("assets/SetSail%20LOGOS/setsail_logo_horizontal.svg", global.location.href).href;
    } catch (e) {
      return "assets/SetSail LOGOS/setsail_logo_horizontal.svg";
    }
  }

  function buildAdmiraltyTidePrintHtml(meta) {
    const pages = meta.pages || [];
    const logo = escHtml(setsailLogoUrl());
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
          '<img class="tt-logo" src="' +
          logo +
          '" alt="SetSail" />' +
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
      ".tt-logo{height:22px;width:auto;max-width:140px;object-fit:contain;flex-shrink:0}" +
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
    const logo = escHtml(setsailLogoUrl());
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
      ".wx-logo{height:20px;width:auto;max-width:130px;object-fit:contain}" +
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
      '</div><img class="wx-logo" src="' +
      logo +
      '" alt="SetSail"/></footer></div>' +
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
