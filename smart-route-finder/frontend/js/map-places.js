/**
 * Shared nearby OSM places (hotels, schools, shops, hospitals) + basemap bridge for MapLibre 3D maps.
 */
const MapPlaces = (function () {
    const POI_MIN_ZOOM = 13;
    const FETCH_TIMEOUT_MS = 15000;
    const NOMINATIM_HEADERS = { 'Accept-Language': 'en', 'User-Agent': 'NaviPulse/1.0' };

    const POI_STYLES = {
        hotel: { icon: 'fa-hotel', color: '#ec4899', label: 'Hotel' },
        school: { icon: 'fa-school', color: '#3b82f6', label: 'School' },
        shop: { icon: 'fa-store', color: '#a855f7', label: 'Shop' },
        hospital: { icon: 'fa-hospital', color: '#ef4444', label: 'Hospital' },
    };

    const BASEMAP_STYLES = {
        streets: { label: '3D Map', icon: 'fa-cube' },
        satellite: { label: 'Satellite', icon: 'fa-satellite' },
    };

    async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            return await fetch(url, { ...options, signal: controller.signal });
        } finally {
            clearTimeout(timer);
        }
    }

    function classifyOsmPoi(tags) {
        if (!tags) return null;
        const tourism = tags.tourism || '';
        const amenity = tags.amenity || '';
        const shop = tags.shop || '';

        if (['hotel', 'motel', 'guest_house'].includes(tourism)) {
            return { type: 'hotel', detail: tourism };
        }
        if (['hospital', 'clinic'].includes(amenity)) {
            return { type: 'hospital', detail: amenity };
        }
        if (['school', 'college', 'university', 'kindergarten'].includes(amenity)) {
            return { type: 'school', detail: amenity };
        }
        if (
            shop ||
            ['marketplace', 'mall', 'supermarket', 'convenience', 'restaurant', 'cafe', 'fast_food', 'pharmacy'].includes(
                amenity
            )
        ) {
            return { type: 'shop', detail: shop || amenity };
        }
        return null;
    }

    function parseOverpassPlaces(elements) {
        const places = [];
        const seen = new Set();
        (elements || []).forEach((el) => {
            const tags = el.tags || {};
            const classified = classifyOsmPoi(tags);
            if (!classified) return;

            let lat = el.lat;
            let lon = el.lon;
            if ((lat == null || lon == null) && el.center) {
                lat = el.center.lat;
                lon = el.center.lon;
            }
            if (lat == null || lon == null) return;

            const key = `${el.id}-${lat.toFixed(5)}-${lon.toFixed(5)}`;
            if (seen.has(key)) return;
            seen.add(key);

            places.push({
                id: el.id,
                lat,
                lon,
                name: tags.name || tags.brand || tags.operator || 'Unnamed place',
                type: classified.type,
                detail: classified.detail,
            });
        });
        return places;
    }

    function buildOverpassQuery(south, west, north, east) {
        return `[out:json][timeout:28];
(
  node["tourism"~"hotel|motel|guest_house"](${south},${west},${north},${east});
  way["tourism"~"hotel|motel|guest_house"](${south},${west},${north},${east});
  node["amenity"~"school|college|university|kindergarten"](${south},${west},${north},${east});
  way["amenity"~"school|college|university|kindergarten"](${south},${west},${north},${east});
  node["amenity"~"hospital|clinic|pharmacy"](${south},${west},${north},${east});
  way["amenity"~"hospital|clinic"](${south},${west},${north},${east});
  node["shop"](${south},${west},${north},${east});
  way["shop"](${south},${west},${north},${east});
  node["amenity"~"restaurant|cafe|fast_food|marketplace|mall|supermarket|convenience"](${south},${west},${north},${east});
);
out center 200;`;
    }

    async function fetchPoisFromOverpassDirect(south, west, north, east) {
        const query = buildOverpassQuery(south, west, north, east);
        const res = await fetchWithTimeout(
            'https://overpass-api.de/api/interpreter',
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: `data=${encodeURIComponent(query)}`,
            },
            30000
        );
        const data = await res.json();
        if (!res.ok) throw new Error(data?.remark || 'Overpass request failed');
        return parseOverpassPlaces(data.elements);
    }

    function createPoiElement(type) {
        const style = POI_STYLES[type] || POI_STYLES.shop;
        const wrap = document.createElement('div');
        wrap.className = 'poi-marker-wrap';
        wrap.innerHTML = `<span class="poi-marker" style="background:${style.color};cursor:pointer;"><i class="fa-solid ${style.icon}"></i></span>`;
        return wrap;
    }

    function createController(mapCtrlOrMap, options = {}) {
        const isWrapper = Boolean(mapCtrlOrMap && mapCtrlOrMap.map);
        const map = isWrapper ? mapCtrlOrMap.map : mapCtrlOrMap;
        const bindHoverTip = isWrapper ? mapCtrlOrMap.bindHoverTip : null;
        const { onCountChange = null, onStatusChange = null } = options;

        let showPlaces = options.showPlaces !== false;
        let poiMarkers = [];
        let poiDebounceTimer = null;
        let poiFetchInFlight = false;
        let lastPlacesData = [];
        let lastPoiCount = 0;

        function clearMarkers() {
            poiMarkers.forEach((m) => m.remove());
            poiMarkers = [];
        }

        function renderMarkers(places) {
            clearMarkers();
            const showNames = map.getZoom() >= 15.5;

            places.forEach((place) => {
                const style = POI_STYLES[place.type] || POI_STYLES.shop;
                const el = createPoiElement(place.type);
                const popup = new maplibregl.Popup({ offset: 16 }).setHTML(
                    `<b>${place.name}</b><br><span style="color:${style.color}">${style.label}</span>` +
                        (place.detail ? `<br><small>${place.detail}</small>` : '')
                );
                const marker = new maplibregl.Marker({ element: el, anchor: 'center' })
                    .setLngLat([place.lon, place.lat])
                    .setPopup(popup)
                    .addTo(map);

                if (showNames && bindHoverTip) {
                    bindHoverTip(marker, place.name);
                }
                poiMarkers.push(marker);
            });

            lastPlacesData = places;
            lastPoiCount = places.length;
            if (onCountChange) onCountChange(lastPoiCount);
        }

        async function refresh() {
            if (!showPlaces) {
                clearMarkers();
                lastPlacesData = [];
                lastPoiCount = 0;
                if (onCountChange) onCountChange(0);
                return;
            }

            if (map.getZoom() < POI_MIN_ZOOM) {
                clearMarkers();
                lastPlacesData = [];
                lastPoiCount = 0;
                if (onCountChange) onCountChange(0);
                if (onStatusChange) onStatusChange('zoom');
                return;
            }

            if (poiFetchInFlight) return;

            const bounds = map.getBounds();
            let south = bounds.getSouth();
            let west = bounds.getWest();
            let north = bounds.getNorth();
            let east = bounds.getEast();
            const maxSpan = 0.08;
            if (north - south > maxSpan) {
                const c = (north + south) / 2;
                south = c - maxSpan / 2;
                north = c + maxSpan / 2;
            }
            if (east - west > maxSpan) {
                const c = (east + west) / 2;
                west = c - maxSpan / 2;
                east = c + maxSpan / 2;
            }

            poiFetchInFlight = true;
            if (onStatusChange) onStatusChange('loading');

            try {
                let places = null;
                try {
                    const qs = new URLSearchParams({
                        south: String(south),
                        west: String(west),
                        north: String(north),
                        east: String(east),
                    });
                    const res = await fetchWithTimeout(
                        `${API_CONFIG.BASE_URL}${API_CONFIG.ENDPOINTS.ROUTES.PLACES_NEARBY}?${qs}`
                    );
                    const data = await res.json();
                    if (res.ok && Array.isArray(data.places)) {
                        places = data.places;
                    }
                } catch (_) {
                    places = null;
                }

                if (places === null) {
                    places = await fetchPoisFromOverpassDirect(south, west, north, east);
                }

                renderMarkers(places);
                if (onStatusChange) onStatusChange('ok');
            } catch (err) {
                lastPlacesData = [];
                lastPoiCount = 0;
                if (onCountChange) onCountChange(0);
                if (onStatusChange) onStatusChange('error', err.message);
            } finally {
                poiFetchInFlight = false;
            }
        }

        function scheduleRefresh() {
            clearTimeout(poiDebounceTimer);
            poiDebounceTimer = setTimeout(refresh, 550);
        }

        function onZoomEnd() {
            if (lastPlacesData.length && showPlaces && map.getZoom() >= POI_MIN_ZOOM) {
                renderMarkers(lastPlacesData);
            } else {
                scheduleRefresh();
            }
        }

        function setShowPlaces(enabled) {
            showPlaces = enabled;
            if (!enabled) {
                clearMarkers();
                lastPlacesData = [];
                lastPoiCount = 0;
                if (onCountChange) onCountChange(0);
            } else {
                scheduleRefresh();
            }
        }

        return {
            scheduleRefresh,
            onZoomEnd,
            setShowPlaces,
            refresh,
            getCount: () => lastPoiCount,
            raiseLabels: () => {},
        };
    }

    return {
        POI_MIN_ZOOM,
        POI_STYLES,
        BASEMAP_STYLES,
        createController,
        fetchWithTimeout,
        NOMINATIM_HEADERS,
    };
})();
