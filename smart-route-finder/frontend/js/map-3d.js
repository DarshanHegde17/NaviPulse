/**
 * Shared 3D MapLibre GL JS controller for NaviPulse.
 * Supports:
 *  - 'streets'   : OpenFreeMap crisp vector map (auto Dark / Light theme + 3D buildings)
 *  - 'google'    : Google Maps Roadmap tiles (from Ben_Smart)
 *  - 'hybrid'    : Google Maps Satellite + Labels (from Ben_Smart)
 *  - 'satellite' : Esri World Imagery + road/place labels
 * Plus 2D / 3D pitch & bearing toggling and style re-hydration.
 */
const NaviMap3D = (function () {
    const STYLES = {
        dark: 'https://tiles.openfreemap.org/styles/dark',
        light: 'https://tiles.openfreemap.org/styles/liberty',
    };

    const GOOGLE_STYLE = {
        version: 8,
        name: 'Google Maps Roadmap',
        sources: {
            'google-roadmap': {
                type: 'raster',
                tiles: [
                    'https://mt0.google.com/vt/lyrs=m&x={x}&y={y}&z={z}',
                    'https://mt1.google.com/vt/lyrs=m&x={x}&y={y}&z={z}',
                    'https://mt2.google.com/vt/lyrs=m&x={x}&y={y}&z={z}',
                    'https://mt3.google.com/vt/lyrs=m&x={x}&y={y}&z={z}',
                ],
                tileSize: 256,
                maxzoom: 20,
                attribution: 'Map data &copy; Google',
            },
        },
        layers: [
            {
                id: 'google-roadmap-layer',
                type: 'raster',
                source: 'google-roadmap',
                minzoom: 0,
                maxzoom: 20,
            },
        ],
    };

    const GOOGLE_HYBRID_STYLE = {
        version: 8,
        name: 'Google Maps Hybrid',
        sources: {
            'google-hybrid': {
                type: 'raster',
                tiles: [
                    'https://mt0.google.com/vt/lyrs=y&x={x}&y={y}&z={z}',
                    'https://mt1.google.com/vt/lyrs=y&x={x}&y={y}&z={z}',
                    'https://mt2.google.com/vt/lyrs=y&x={x}&y={y}&z={z}',
                    'https://mt3.google.com/vt/lyrs=y&x={x}&y={y}&z={z}',
                ],
                tileSize: 256,
                maxzoom: 20,
                attribution: 'Map data &copy; Google',
            },
        },
        layers: [
            {
                id: 'google-hybrid-layer',
                type: 'raster',
                source: 'google-hybrid',
                minzoom: 0,
                maxzoom: 20,
            },
        ],
    };

    const SATELLITE_STYLE = {
        version: 8,
        name: 'NaviPulse Satellite Hybrid',
        sources: {
            'esri-imagery': {
                type: 'raster',
                tiles: [
                    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
                ],
                tileSize: 256,
                maxzoom: 19,
                attribution:
                    'Tiles &copy; Esri &mdash; Maxar, Earthstar Geographics, USDA, USGS',
            },
            'esri-roads': {
                type: 'raster',
                tiles: [
                    'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}',
                ],
                tileSize: 256,
                maxzoom: 19,
            },
            'esri-labels': {
                type: 'raster',
                tiles: [
                    'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
                ],
                tileSize: 256,
                maxzoom: 19,
            },
        },
        layers: [
            {
                id: 'esri-imagery-layer',
                type: 'raster',
                source: 'esri-imagery',
                minzoom: 0,
                maxzoom: 19,
            },
            {
                id: 'esri-roads-layer',
                type: 'raster',
                source: 'esri-roads',
                minzoom: 0,
                maxzoom: 19,
                paint: { 'raster-opacity': 0.72 },
            },
            {
                id: 'esri-labels-layer',
                type: 'raster',
                source: 'esri-labels',
                minzoom: 0,
                maxzoom: 19,
                paint: { 'raster-opacity': 0.88 },
            },
        ],
    };

    let sharedStylesInjected = false;

    function injectSharedStyles() {
        if (sharedStylesInjected || typeof document === 'undefined') return;
        sharedStylesInjected = true;

        const style = document.createElement('style');
        style.id = 'navipulse-map3d-styles';
        style.textContent = `
            .maplibregl-ctrl-group {
                background: rgba(14, 14, 18, 0.92) !important;
                border: 1px solid #333 !important;
                border-radius: 10px !important;
                overflow: hidden;
                box-shadow: 0 4px 14px rgba(0, 0, 0, 0.4) !important;
            }
            .maplibregl-ctrl-group button {
                border-bottom: 1px solid #262626 !important;
            }
            .maplibregl-ctrl-group button:last-child {
                border-bottom: none !important;
            }
            .maplibregl-ctrl-group button .maplibregl-ctrl-icon {
                filter: invert(1) brightness(0.92);
            }
            .maplibregl-ctrl-group button:hover {
                background: rgba(255, 106, 0, 0.22) !important;
            }
            .theme-light .maplibregl-ctrl-group {
                background: rgba(255, 255, 255, 0.95) !important;
                border-color: #d1d5db !important;
            }
            .theme-light .maplibregl-ctrl-group button {
                border-bottom-color: #e5e7eb !important;
            }
            .theme-light .maplibregl-ctrl-group button .maplibregl-ctrl-icon {
                filter: none;
            }
            .maplibregl-ctrl-attrib {
                background: rgba(8, 8, 10, 0.72) !important;
                color: #9ca3af !important;
                font-size: 10px !important;
                border-radius: 6px 0 0 0;
            }
            .maplibregl-ctrl-attrib a {
                color: #ff6a00 !important;
            }
            .theme-light .maplibregl-ctrl-attrib {
                background: rgba(255, 255, 255, 0.85) !important;
                color: #4b5563 !important;
            }
            .maplibregl-popup-content {
                background: rgba(14, 14, 18, 0.96) !important;
                color: #f3f4f6 !important;
                border: 1px solid #333 !important;
                border-radius: 10px !important;
                padding: 10px 12px !important;
                font-size: 12px !important;
                line-height: 1.45;
                box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5) !important;
            }
            .maplibregl-popup-close-button {
                color: #9ca3af !important;
                font-size: 15px !important;
                padding: 2px 6px !important;
            }
            .maplibregl-popup-tip {
                border-top-color: rgba(14, 14, 18, 0.96) !important;
                border-bottom-color: rgba(14, 14, 18, 0.96) !important;
            }
            .theme-light .maplibregl-popup-content {
                background: rgba(255, 255, 255, 0.98) !important;
                color: #111827 !important;
                border-color: #d1d5db !important;
            }
            .theme-light .maplibregl-popup-tip {
                border-top-color: rgba(255, 255, 255, 0.98) !important;
                border-bottom-color: rgba(255, 255, 255, 0.98) !important;
            }
            .np-hover-tip .maplibregl-popup-content {
                padding: 4px 8px !important;
                font-size: 11px !important;
                font-weight: 600 !important;
                border-radius: 6px !important;
                pointer-events: none;
            }
            .np-hover-tip .maplibregl-popup-tip {
                display: none !important;
            }
            .np-map-btn {
                border: 1px solid #333;
                background: rgba(12, 12, 14, 0.92);
                color: #d1d5db;
                padding: 7px 11px;
                border-radius: 999px;
                font-size: 11px;
                font-weight: 600;
                cursor: pointer;
                display: inline-flex;
                align-items: center;
                gap: 5px;
                backdrop-filter: blur(10px);
                transition: 0.2s;
            }
            .np-map-btn:hover {
                border-color: #ff6a00;
                color: #fff;
            }
            .np-map-btn.active {
                background: #ff6a00;
                border-color: #ff6a00;
                color: #fff;
            }
            .theme-light .np-map-btn {
                background: rgba(255, 255, 255, 0.94);
                border-color: #d1d5db;
                color: #111827;
            }
            .theme-light .np-map-btn.active {
                background: #ff6a00;
                border-color: #ff6a00;
                color: #fff;
            }
            @keyframes np-ping {
                75%, 100% { transform: scale(2); opacity: 0; }
            }
        `;
        document.head.appendChild(style);
    }

    function getActiveTheme() {
        if (document.documentElement.classList.contains('theme-light')) return 'light';
        return localStorage.getItem('navipulse_theme') === 'light' ? 'light' : 'dark';
    }

    function normalizeBasemap(styleName) {
        if (['streets', 'google', 'hybrid', 'satellite'].includes(styleName)) {
            return styleName;
        }
        return 'streets';
    }

    function resolveStyle(basemap, theme) {
        if (basemap === 'google') return JSON.parse(JSON.stringify(GOOGLE_STYLE));
        if (basemap === 'hybrid') return JSON.parse(JSON.stringify(GOOGLE_HYBRID_STYLE));
        if (basemap === 'satellite') return JSON.parse(JSON.stringify(SATELLITE_STYLE));
        return theme === 'light' ? STYLES.light : STYLES.dark;
    }

    function findFirstLabelLayerId(style) {
        const layers = style?.layers || [];
        for (let i = 0; i < layers.length; i++) {
            const layer = layers[i];
            if (layer.type === 'symbol' && layer.layout && layer.layout['text-field']) {
                return layer.id;
            }
        }
        return undefined;
    }

    function sync3DBuildingsLayer(map, enabled, theme) {
        const style = map.getStyle();
        if (!style || !style.sources) return;

        (style.layers || []).forEach((layer) => {
            if (layer.type === 'fill-extrusion' && layer.id !== 'navipulse-3d-buildings') {
                try {
                    map.setLayoutProperty(layer.id, 'visibility', enabled ? 'visible' : 'none');
                } catch (_) {}
            }
        });

        const hasBuiltInExtrusion = (style.layers || []).some(
            (l) => l.type === 'fill-extrusion' && l.id !== 'navipulse-3d-buildings'
        );

        const existingCustom = map.getLayer('navipulse-3d-buildings');
        if (hasBuiltInExtrusion) {
            if (existingCustom) {
                try {
                    map.setLayoutProperty('navipulse-3d-buildings', 'visibility', 'none');
                } catch (_) {}
            }
            return;
        }

        const vectorSourceId = Object.keys(style.sources).find(
            (id) => style.sources[id]?.type === 'vector'
        );
        if (!vectorSourceId) return;

        if (!existingCustom) {
            const labelLayerId = findFirstLabelLayerId(style);
            const isLight = theme === 'light';
            try {
                map.addLayer(
                    {
                        id: 'navipulse-3d-buildings',
                        source: vectorSourceId,
                        'source-layer': 'building',
                        type: 'fill-extrusion',
                        minzoom: 13,
                        filter: ['!=', ['get', 'hide_3d'], true],
                        layout: {
                            visibility: enabled ? 'visible' : 'none',
                        },
                        paint: {
                            'fill-extrusion-color': isLight
                                ? [
                                      'interpolate',
                                      ['linear'],
                                      ['coalesce', ['get', 'render_height'], 8],
                                      0,
                                      '#d4d8e0',
                                      40,
                                      '#b8c2d1',
                                      120,
                                      '#99a8bf',
                                  ]
                                : [
                                      'interpolate',
                                      ['linear'],
                                      ['coalesce', ['get', 'render_height'], 8],
                                      0,
                                      '#1c212b',
                                      40,
                                      '#273040',
                                      120,
                                      '#3a465c',
                                  ],
                            'fill-extrusion-height': [
                                'interpolate',
                                ['linear'],
                                ['zoom'],
                                13,
                                0,
                                14,
                                ['coalesce', ['get', 'render_height'], 10],
                            ],
                            'fill-extrusion-base': [
                                'interpolate',
                                ['linear'],
                                ['zoom'],
                                13,
                                0,
                                14,
                                ['coalesce', ['get', 'render_min_height'], 0],
                            ],
                            'fill-extrusion-opacity': 0.82,
                        },
                    },
                    labelLayerId
                );
            } catch (err) {
                console.warn('Could not add 3D buildings layer:', err.message);
            }
        } else {
            try {
                map.setLayoutProperty(
                    'navipulse-3d-buildings',
                    'visibility',
                    enabled ? 'visible' : 'none'
                );
            } catch (_) {}
        }
    }

    function create(options = {}) {
        injectSharedStyles();

        const {
            container,
            center = [78.9629, 20.5937],
            zoom = 5,
            minZoom = 2,
            maxZoom = 19,
            initialBasemap = 'streets',
            initial3D = true,
            defaultPitch = 48,
            defaultBearing = -12,
            navPosition = 'top-right',
            onStyleReady = null,
            onBasemapChange = null,
            on3DChange = null,
        } = options;

        let currentBasemap = normalizeBasemap(initialBasemap);
        let is3DEnabled = Boolean(initial3D);
        let currentTheme = getActiveTheme();
        let hoverPopup = null;
        let isLoaded = false;

        const map = new maplibregl.Map({
            container,
            style: resolveStyle(currentBasemap, currentTheme),
            center,
            zoom,
            minZoom,
            maxZoom,
            pitch: is3DEnabled ? defaultPitch : 0,
            bearing: is3DEnabled ? defaultBearing : 0,
            antialias: true,
            attributionControl: true,
        });

        map.addControl(
            new maplibregl.NavigationControl({ visualizePitch: true, showCompass: true }),
            navPosition
        );

        function applyStyleOverlays() {
            sync3DBuildingsLayer(map, is3DEnabled, currentTheme);
            if (typeof onStyleReady === 'function') {
                onStyleReady(map, { basemap: currentBasemap, is3D: is3DEnabled, theme: currentTheme });
            }
        }

        map.on('style.load', () => {
            isLoaded = true;
            applyStyleOverlays();
            try { map.resize(); } catch (_) {}
        });

        map.on('error', (e) => {
            if (e?.error?.message) {
                console.warn('NaviMap3D:', e.error.message);
            }
        });

        function reloadStyle() {
            isLoaded = false;
            map.setStyle(resolveStyle(currentBasemap, currentTheme));
        }

        function setBasemap(styleName) {
            const next = normalizeBasemap(styleName);
            if (next === currentBasemap) return currentBasemap;
            currentBasemap = next;
            reloadStyle();
            if (typeof onBasemapChange === 'function') onBasemapChange(currentBasemap);
            return currentBasemap;
        }

        function set3D(enabled) {
            is3DEnabled = Boolean(enabled);
            if (isLoaded) {
                sync3DBuildingsLayer(map, is3DEnabled, currentTheme);
            }
            map.easeTo({
                pitch: is3DEnabled ? defaultPitch : 0,
                bearing: is3DEnabled ? defaultBearing : 0,
                duration: 650,
            });
            if (typeof on3DChange === 'function') on3DChange(is3DEnabled);
            return is3DEnabled;
        }

        function toggle3D() {
            return set3D(!is3DEnabled);
        }

        function onThemeChange(e) {
            const nextTheme = e?.detail?.theme || getActiveTheme();
            if (nextTheme === currentTheme) return;
            currentTheme = nextTheme;
            if (currentBasemap === 'streets') {
                reloadStyle();
            }
        }

        window.addEventListener('navipulse:themechange', onThemeChange);

        function bindHoverTip(marker, text) {
            if (!marker || !text) return;
            const el = marker.getElement();
            if (!el) return;
            if (!hoverPopup) {
                hoverPopup = new maplibregl.Popup({
                    closeButton: false,
                    closeOnClick: false,
                    offset: 16,
                    className: 'np-hover-tip',
                });
            }
            el.addEventListener('mouseenter', () => {
                hoverPopup.setLngLat(marker.getLngLat()).setText(text).addTo(map);
            });
            el.addEventListener('mouseleave', () => {
                hoverPopup.remove();
            });
        }

        function fitBoundsLatLng(latLngList, fitOpts = {}) {
            if (!latLngList || !latLngList.length) return;
            const bounds = new maplibregl.LngLatBounds();
            latLngList.forEach(([lat, lng]) => {
                if (lat != null && lng != null) bounds.extend([lng, lat]);
            });
            if (!bounds.isEmpty()) {
                map.fitBounds(bounds, {
                    padding: fitOpts.padding ?? 50,
                    maxZoom: fitOpts.maxZoom ?? 16,
                    duration: fitOpts.duration ?? 700,
                });
            }
        }

        function toGeoJsonLine(latLngList) {
            return {
                type: 'Feature',
                properties: {},
                geometry: {
                    type: 'LineString',
                    coordinates: (latLngList || []).map(([lat, lng]) => [lng, lat]),
                },
            };
        }

        function getFirstLabelLayerId() {
            try {
                return findFirstLabelLayerId(map.getStyle());
            } catch (_) {
                return undefined;
            }
        }

        function destroy() {
            window.removeEventListener('navipulse:themechange', onThemeChange);
            if (hoverPopup) hoverPopup.remove();
            map.remove();
        }

        return {
            map,
            setBasemap,
            getBasemap: () => currentBasemap,
            isSatellite: () => currentBasemap === 'satellite' || currentBasemap === 'hybrid',
            set3D,
            toggle3D,
            is3D: () => is3DEnabled,
            isLoaded: () => isLoaded,
            getFirstLabelLayerId,
            bindHoverTip,
            fitBoundsLatLng,
            toGeoJsonLine,
            destroy,
        };
    }

    return {
        create,
        STYLES,
    };
})();
