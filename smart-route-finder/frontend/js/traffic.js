let trafficMap;
let trafficMapCtrl = null;
let cityMarker = null;
let searchMarker = null;
let placesCtrl = null;
let layerMode = 'both';
let showPlaces = true;
let currentCityKey = 'bengaluru';
let incidentTimerId = null;
let currentSearch = null;
let latestIncidents = [];

let activeTierFilter = 'all';
let userOverrodeInitialView = false;

const SEARCH_ZOOM = 14.5;
const NOMINATIM_HEADERS = MapPlaces.NOMINATIM_HEADERS;

const CITIES = {
    bengaluru: { name: 'Bengaluru', coords: [12.9716, 77.5946], zoom: 12, bbox: [77.25, 12.70, 77.90, 13.22] },
    mysuru: { name: 'Mysuru', coords: [12.2958, 76.6394], zoom: 12.5, bbox: [76.4, 12.1, 76.9, 12.5] },
    hyderabad: { name: 'Hyderabad', coords: [17.385, 78.4867], zoom: 12, bbox: [78.1, 17.1, 78.8, 17.6] },
    delhi: { name: 'Delhi', coords: [28.6139, 77.209], zoom: 12, bbox: [76.8, 28.3, 77.6, 28.9] },
    mumbai: { name: 'Mumbai', coords: [19.076, 72.8777], zoom: 12, bbox: [72.6, 18.8, 73.2, 19.4] },
    chennai: { name: 'Chennai', coords: [13.0827, 80.2707], zoom: 12, bbox: [79.9, 12.9, 80.5, 13.3] },
    kolkata: { name: 'Kolkata', coords: [22.5726, 88.3639], zoom: 12, bbox: [88.1, 22.4, 88.6, 22.8] },
    ahmedabad: { name: 'Ahmedabad', coords: [23.0225, 72.5714], zoom: 12, bbox: [72.3, 22.8, 72.8, 23.2] },
    pune: { name: 'Pune', coords: [18.5204, 73.8567], zoom: 12, bbox: [73.6, 18.3, 74.1, 18.7] },
};

const CITY_ALIASES = {
    bangalore: 'bengaluru',
    blr: 'bengaluru',
    mysore: 'mysuru',
    'new delhi': 'delhi',
    bombay: 'mumbai',
    madras: 'chennai',
    calcutta: 'kolkata',
};

const FETCH_TIMEOUT_MS = 12000;
const BACKEND_FAST_TIMEOUT_MS = 2500;
const DELAY_LABELS = ['Low', 'Low', 'Normal', 'High', 'High'];

function setTrafficNote(message) {
    const noteEl = document.getElementById('trafficNote');
    if (noteEl) noteEl.textContent = message;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
    return MapPlaces.fetchWithTimeout(url, options, timeoutMs);
}

function getTrafficOverlayOpacity() {
    const bm = trafficMapCtrl?.getBasemap();
    if (bm === 'satellite' || bm === 'hybrid') return 0.52;
    if (bm === 'google') return 0.58;
    return 0.5;
}

function getIncidentDelayLevel(props) {
    if (props?.magnitudeOfDelay != null) return props.magnitudeOfDelay;
    if (props?.delay != null) {
        if (props.delay >= 180) return 3;
        if (props.delay >= 60) return 2;
        return 1;
    }
    const cat = props?.iconCategory;
    if (cat === 1 || cat === 8) return 4; // Accident / Road Closed
    if (cat === 6 || cat === 7) return 3; // Jam / Lane Closed
    if (cat === 9 || cat === 14) return 2; // Road Works / Broken down vehicle
    return 1;
}

function getIncidentTier(props) {
    const level = getIncidentDelayLevel(props);
    if (level >= 3 || (props?.delay != null && props.delay >= 180)) return 'high';
    if (level === 2 || (props?.delay != null && props.delay >= 60)) return 'normal';
    return 'low';
}

function getFilteredIncidents() {
    if (activeTierFilter === 'all') return latestIncidents || [];
    return (latestIncidents || []).filter((inc) => getIncidentTier(inc.properties) === activeTierFilter);
}

function buildHeatGeoJson(incidents) {
    const features = [];
    (incidents || []).forEach((inc) => {
        const latLngs = getIncidentLatLngs(inc);
        const tier = getIncidentTier(inc.properties);
        const weight = tier === 'high' ? 0.95 : tier === 'normal' ? 0.6 : 0.28;
        latLngs.forEach(([lat, lon]) => {
            features.push({
                type: 'Feature',
                properties: { weight },
                geometry: { type: 'Point', coordinates: [lon, lat] },
            });
        });
    });
    return { type: 'FeatureCollection', features };
}

function buildIncidentsGeoJson(incidents) {
    const features = [];
    (incidents || []).forEach((inc) => {
        const latLngs = getIncidentLatLngs(inc);
        if (!latLngs.length) return;

        const props = inc.properties || {};
        const tier = getIncidentTier(props);
        const tierLabel = tier === 'high' ? 'High Traffic' : tier === 'normal' ? 'Normal Traffic' : 'Low Traffic';
        const color = tier === 'high' ? '#ff2b1f' : tier === 'normal' ? '#ff9900' : '#36d636';

        const road = (props.roadNumbers || []).join(', ') || props.from || 'Road';
        const desc = (props.events || [])[0]?.description || 'Traffic incident';
        const stretch = props.from && props.to ? `${props.from} → ${props.to}` : '';
        const lengthMeters = props.length ?? props.lengthInMeters;
        const lengthKm = lengthMeters ? (lengthMeters / 1000).toFixed(1) : null;
        const delayMin = props.delay ? `${Math.max(1, Math.round(props.delay / 60))} min` : 'n/a';
        const popupHtml = `
            <span style="display:inline-block;padding:2px 7px;border-radius:999px;font-size:10px;font-weight:700;background:${color}22;color:${color};border:1px solid ${color}55;margin-bottom:4px;">${tierLabel}</span><br>
            <b>${road}</b><br>
            ${stretch ? `<small>${stretch}</small><br>` : ''}
            ${desc}<br>
            ${lengthKm ? `Stretch: ${lengthKm} km · ` : ''}Delay: ${delayMin}
        `;

        if (latLngs.length > 1) {
            features.push({
                type: 'Feature',
                properties: { color, popupHtml, kind: 'line' },
                geometry: {
                    type: 'LineString',
                    coordinates: latLngs.map(([lat, lon]) => [lon, lat]),
                },
            });
        }

        const [lat, lon] = latLngs[0];
        features.push({
            type: 'Feature',
            properties: { color, popupHtml, kind: 'point' },
            geometry: { type: 'Point', coordinates: [lon, lat] },
        });
    });
    return { type: 'FeatureCollection', features };
}

function ensureTrafficFlowLayer() {
    const key = API_CONFIG.TOMTOM_TRAFFIC_API_KEY;
    const note = document.getElementById('trafficApiNote');
    if (!key) {
        if (note) {
            note.textContent = 'Live traffic overlay requires a TomTom Traffic API key. Showing map only.';
            note.className = 'api-note warn';
        }
        return;
    }

    if (!trafficMap || !trafficMapCtrl?.isLoaded()) return;

    const beforeLabelId = trafficMapCtrl.getFirstLabelLayerId();

    if (!trafficMap.getSource('tomtom-flow')) {
        trafficMap.addSource('tomtom-flow', {
            type: 'raster',
            tiles: [
                `https://api.tomtom.com/traffic/map/4/tile/flow/relative/{z}/{x}/{y}.png?key=${encodeURIComponent(key)}`,
            ],
            tileSize: 256,
            maxzoom: 19,
        });
        trafficMap.addLayer(
            {
                id: 'tomtom-flow-layer',
                type: 'raster',
                source: 'tomtom-flow',
                paint: { 'raster-opacity': getTrafficOverlayOpacity() },
            },
            beforeLabelId
        );
    } else {
        try {
            trafficMap.setPaintProperty('tomtom-flow-layer', 'raster-opacity', getTrafficOverlayOpacity());
        } catch (_) {}
    }

    if (note) {
        note.textContent = 'Live traffic overlay + incidents enabled (TomTom).';
        note.className = 'api-note ok';
    }
}

function syncTrafficDataLayers() {
    if (!trafficMap || !trafficMapCtrl?.isLoaded()) return;

    const beforeLabelId = trafficMapCtrl.getFirstLabelLayerId();
    const visibleIncidents = getFilteredIncidents();
    const heatData = buildHeatGeoJson(visibleIncidents);

    if (!trafficMap.getSource('traffic-heat')) {
        trafficMap.addSource('traffic-heat', { type: 'geojson', data: heatData });
        trafficMap.addLayer(
            {
                id: 'traffic-heat-layer',
                type: 'heatmap',
                source: 'traffic-heat',
                maxzoom: 18,
                paint: {
                    'heatmap-weight': ['get', 'weight'],
                    'heatmap-intensity': ['interpolate', ['linear'], ['zoom'], 8, 0.8, 15, 2],
                    'heatmap-radius': ['interpolate', ['linear'], ['zoom'], 8, 18, 15, 34],
                    'heatmap-opacity': 0.72,
                    'heatmap-color': [
                        'interpolate',
                        ['linear'],
                        ['heatmap-density'],
                        0,
                        'rgba(0,0,0,0)',
                        0.18,
                        '#36d636',
                        0.48,
                        '#ffcc00',
                        0.75,
                        '#ff9900',
                        1,
                        '#ff2b1f',
                    ],
                },
            },
            beforeLabelId
        );
    } else {
        trafficMap.getSource('traffic-heat').setData(heatData);
    }

    const incData = buildIncidentsGeoJson(visibleIncidents);
    if (!trafficMap.getSource('traffic-incidents')) {
        trafficMap.addSource('traffic-incidents', { type: 'geojson', data: incData });

        trafficMap.addLayer(
            {
                id: 'traffic-incidents-line',
                type: 'line',
                source: 'traffic-incidents',
                filter: ['==', ['get', 'kind'], 'line'],
                layout: { 'line-join': 'round', 'line-cap': 'round' },
                paint: {
                    'line-color': ['get', 'color'],
                    'line-width': 4.5,
                    'line-opacity': 0.9,
                },
            },
            beforeLabelId
        );

        trafficMap.addLayer({
            id: 'traffic-incidents-point',
            type: 'circle',
            source: 'traffic-incidents',
            filter: ['==', ['get', 'kind'], 'point'],
            paint: {
                'circle-radius': 6.5,
                'circle-color': ['get', 'color'],
                'circle-stroke-width': 2,
                'circle-stroke-color': '#ffffff',
                'circle-opacity': 0.95,
            },
        });

        ['traffic-incidents-line', 'traffic-incidents-point'].forEach((layerId) => {
            trafficMap.on('click', layerId, (e) => {
                const feature = e.features?.[0];
                if (!feature) return;
                new maplibregl.Popup({ offset: 12 })
                    .setLngLat(e.lngLat)
                    .setHTML(feature.properties.popupHtml || '')
                    .addTo(trafficMap);
            });
            trafficMap.on('mouseenter', layerId, () => {
                trafficMap.getCanvas().style.cursor = 'pointer';
            });
            trafficMap.on('mouseleave', layerId, () => {
                trafficMap.getCanvas().style.cursor = '';
            });
        });
    } else {
        trafficMap.getSource('traffic-incidents').setData(incData);
    }
}

function rehydrateTrafficLayers() {
    ensureTrafficFlowLayer();
    syncTrafficDataLayers();
    applyLayerMode();
}

function createPinElement(color, label) {
    const el = document.createElement('div');
    el.style.cssText = 'position:relative;display:flex;align-items:center;justify-content:center;cursor:pointer;';
    el.innerHTML = `
        <span style="position:absolute;width:28px;height:28px;border-radius:50%;background:${color};opacity:0.35;animation:np-ping 1.8s cubic-bezier(0,0,0.2,1) infinite;"></span>
        <span style="position:relative;width:16px;height:16px;border-radius:50%;background:${color};border:2.5px solid #fff;box-shadow:0 2px 10px rgba(0,0,0,0.6);"></span>
    `;
    el.title = label || '';
    return el;
}

function initTrafficMap() {
    if (trafficMap) return;

    const startCity = CITIES.bengaluru;
    trafficMapCtrl = NaviMap3D.create({
        container: 'trafficCityMap',
        center: [startCity.coords[1], startCity.coords[0]],
        zoom: startCity.zoom,
        minZoom: 4,
        maxZoom: 20,
        initialBasemap: 'google',
        initial3D: true,
        defaultPitch: 45,
        defaultBearing: -10,
        onStyleReady: rehydrateTrafficLayers,
    });
    trafficMap = trafficMapCtrl.map;

    placesCtrl = MapPlaces.createController(trafficMapCtrl, {
        onCountChange: () => updatePoiHint(),
        onStatusChange: (status, msg) => {
            if (status === 'error') {
                const hint = document.getElementById('poiZoomHint');
                if (hint) hint.textContent = `Could not load places (${msg}). Try zooming in again.`;
            }
        },
    });

    trafficMap.on('moveend', schedulePoiRefresh);
    trafficMap.on('zoomend', () => {
        placesCtrl.onZoomEnd();
        updatePoiHint();
    });

    cityMarker = new maplibregl.Marker({
        element: createPinElement('#ff6a00', startCity.name),
        anchor: 'center',
    })
        .setLngLat([startCity.coords[1], startCity.coords[0]])
        .setPopup(new maplibregl.Popup({ offset: 18 }).setHTML(`<b>${startCity.name}</b>`))
        .addTo(trafficMap);

    setTimeout(() => trafficMap.resize(), 80);
    window.addEventListener('resize', () => trafficMap && trafficMap.resize());
}

function schedulePoiRefresh() {
    placesCtrl?.scheduleRefresh();
}

function updatePoiHint() {
    const hint = document.getElementById('poiZoomHint');
    if (!hint || !trafficMap) return;
    const zoom = trafficMap.getZoom();
    const count = placesCtrl?.getCount() || 0;
    if (!showPlaces) {
        hint.textContent = 'Places layer is off — turn on “Places” to see hotels, hospitals, schools, and shops.';
        return;
    }
    if (zoom < MapPlaces.POI_MIN_ZOOM) {
        hint.textContent = 'Zoom in closer to load 3D buildings, hotels, hospitals, schools, shops, and road names.';
    } else if (count > 0) {
        hint.textContent = `Showing ${count} nearby places. Click a pin for details.`;
    } else {
        hint.textContent = 'Loading nearby places… Pan or zoom slightly if none appear.';
    }
}

function setShowPlaces(enabled) {
    showPlaces = enabled;
    placesCtrl?.setShowPlaces(enabled);
    document.querySelectorAll('.places-toggle').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.places === (enabled ? 'on' : 'off'));
    });
    updatePoiHint();
}

function bboxAround(lat, lon, delta = 0.08) {
    return [
        Math.max(-180, lon - delta),
        Math.max(-85, lat - delta),
        Math.min(180, lon + delta),
        Math.min(85, lat + delta),
    ];
}

function getIncidentLatLngs(inc) {
    const geom = inc.geometry;
    if (!geom?.coordinates) return [];

    if (geom.type === 'Point' && Array.isArray(geom.coordinates) && geom.coordinates.length >= 2) {
        const [lon, lat] = geom.coordinates;
        return [[lat, lon]];
    }

    const ring =
        geom.type === 'LineString'
            ? geom.coordinates
            : geom.type === 'Polygon' && Array.isArray(geom.coordinates[0])
              ? geom.coordinates[0]
              : null;

    if (!ring) return [];
    return ring
        .filter((c) => Array.isArray(c) && c.length >= 2)
        .map(([lon, lat]) => [lat, lon]);
}

function escapeHtml(text) {
    const el = document.createElement('span');
    el.textContent = text || '';
    return el.innerHTML;
}

function renderTrafficSpotsList(incidents) {
    const listEl = document.getElementById('trafficSpotsList');
    if (!listEl) return;

    const filtered = (incidents || []).filter((inc) =>
        activeTierFilter === 'all' ? true : getIncidentTier(inc.properties) === activeTierFilter
    );

    if (!filtered.length) {
        listEl.style.display = 'none';
        listEl.innerHTML = '';
        return;
    }

    const tierRank = { high: 0, normal: 1, low: 2 };
    const sorted = [...filtered]
        .sort((a, b) => tierRank[getIncidentTier(a.properties)] - tierRank[getIncidentTier(b.properties)])
        .slice(0, 30);

    listEl.style.display = 'block';
    listEl.innerHTML = sorted
        .map((inc, idx) => {
            const props = inc.properties || {};
            const tier = getIncidentTier(props);
            const tierText = tier === 'high' ? 'High' : tier === 'normal' ? 'Normal' : 'Low';
            const road = (props.roadNumbers || []).join(', ') || props.from || 'Local Road';
            const desc = (props.events || [])[0]?.description || 'Traffic event';
            const stretch = props.from && props.to ? `${props.from} → ${props.to}` : '';
            const delayTxt = props.delay ? `${Math.max(1, Math.round(props.delay / 60))} min` : '';
            return `
                <div class="spot-row" data-spot-idx="${idx}">
                    <div style="min-width:0;">
                        <div style="font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(road)} ${stretch ? `· <span style="font-weight:400;color:#9ca3af;">${escapeHtml(stretch)}</span>` : ''}</div>
                        <div style="color:#9ca3af;font-size:11px;">${escapeHtml(desc)}${delayTxt ? ` · Delay ${delayTxt}` : ''}</div>
                    </div>
                    <span class="spot-badge ${tier}">${tierText}</span>
                </div>
            `;
        })
        .join('');

    listEl.querySelectorAll('.spot-row').forEach((row) => {
        row.addEventListener('click', () => {
            const item = sorted[Number(row.dataset.spotIdx)];
            const pts = item ? getIncidentLatLngs(item) : [];
            if (!pts.length || !trafficMap) return;
            const [lat, lon] = pts[0];
            trafficMap.flyTo({ center: [lon, lat], zoom: 15.5, essential: true });
        });
    });
}

function setTierFilter(tier) {
    activeTierFilter = activeTierFilter === tier && tier !== 'all' ? 'all' : tier;
    document.querySelectorAll('.tier-card[data-tier]').forEach((card) => {
        card.classList.toggle('active', card.dataset.tier === activeTierFilter);
    });
    syncTrafficDataLayers();
    renderTrafficSpotsList(latestIncidents);
}

function updateHeatStats(incidents) {
    const list = incidents || [];
    const hotspotsEl = document.getElementById('heatHotspots');
    const peakEl = document.getElementById('heatPeakDelay');
    const avgEl = document.getElementById('heatAvgDelay');
    const allCountEl = document.getElementById('tierAllCount');
    const highCountEl = document.getElementById('tierHighCount');
    const normalCountEl = document.getElementById('tierNormalCount');
    const lowCountEl = document.getElementById('tierLowCount');

    let high = 0;
    let normal = 0;
    let low = 0;
    list.forEach((inc) => {
        const tier = getIncidentTier(inc.properties);
        if (tier === 'high') high += 1;
        else if (tier === 'normal') normal += 1;
        else low += 1;
    });

    const total = list.length;
    const pct = (n) => (total ? `${Math.round((n / total) * 100)}%` : '0%');
    if (allCountEl) allCountEl.textContent = String(total);
    if (highCountEl) highCountEl.textContent = String(high);
    if (normalCountEl) normalCountEl.textContent = String(normal);
    if (lowCountEl) lowCountEl.textContent = String(low);

    const highSub = document.getElementById('tierHighSub');
    const normalSub = document.getElementById('tierNormalSub');
    const lowSub = document.getElementById('tierLowSub');
    if (highSub) highSub.textContent = `${pct(high)} · Heavy jams & closures`;
    if (normalSub) normalSub.textContent = `${pct(normal)} · Moderate moving flow`;
    if (lowSub) lowSub.textContent = `${pct(low)} · Light / clear roads`;

    renderTrafficSpotsList(list);

    if (!hotspotsEl) return;

    if (!total) {
        hotspotsEl.textContent = '0';
        peakEl.textContent = 'Low';
        avgEl.textContent = 'Low';
        return;
    }

    const peakLabel = high > 0 ? 'High' : normal > 0 ? 'Normal' : 'Low';
    const overallLabel = high >= total * 0.25 ? 'High' : (high + normal) >= total * 0.25 ? 'Normal' : 'Low';

    hotspotsEl.textContent = String(total);
    peakEl.textContent = peakLabel;
    avgEl.textContent = overallLabel;
}

function applyLayerMode() {
    if (!trafficMap || !trafficMapCtrl?.isLoaded()) return;

    const showFlow = layerMode !== 'heat';
    const showHeat = layerMode !== 'flow';

    if (trafficMap.getLayer('tomtom-flow-layer')) {
        trafficMap.setLayoutProperty('tomtom-flow-layer', 'visibility', showFlow ? 'visible' : 'none');
    }
    if (trafficMap.getLayer('traffic-heat-layer')) {
        trafficMap.setLayoutProperty('traffic-heat-layer', 'visibility', showHeat ? 'visible' : 'none');
    }
    if (trafficMap.getLayer('traffic-incidents-line')) {
        trafficMap.setLayoutProperty('traffic-incidents-line', 'visibility', showFlow ? 'visible' : 'none');
    }
    if (trafficMap.getLayer('traffic-incidents-point')) {
        trafficMap.setLayoutProperty('traffic-incidents-point', 'visibility', showFlow ? 'visible' : 'none');
    }
}

function setLayerMode(mode) {
    layerMode = mode;
    document.querySelectorAll('.layer-btn[data-layer]').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.layer === mode);
    });
    applyLayerMode();
}

function updateTrafficStatusFromIncidents(areaName, incidents) {
    const levelEl = document.getElementById('trafficLevel');
    const flowHint =
        ' Click High / Normal / Low above to filter spots on the map.';
    if (!incidents || incidents.length === 0) {
        if (levelEl) {
            levelEl.textContent = 'Low Traffic';
            levelEl.className = 'traffic-level low';
        }
        setTrafficNote(`${areaName}: Low traffic — no major live incidents right now.${flowHint}`);
        return;
    }

    let high = 0;
    let normal = 0;
    let low = 0;
    incidents.forEach((i) => {
        const t = getIncidentTier(i.properties);
        if (t === 'high') high += 1;
        else if (t === 'normal') normal += 1;
        else low += 1;
    });

    let tierKey = 'low';
    let levelText = 'Low Traffic';
    if (high >= incidents.length * 0.25 || high >= 15) {
        tierKey = 'high';
        levelText = 'High Traffic';
    } else if (normal + high >= incidents.length * 0.25 || normal >= 5) {
        tierKey = 'normal';
        levelText = 'Normal Traffic';
    }

    if (levelEl) {
        levelEl.textContent = levelText;
        levelEl.className = `traffic-level ${tierKey}`;
    }
    setTrafficNote(
        `${areaName}: ${incidents.length} spots (High: ${high}, Normal: ${normal}, Low: ${low}).${flowHint}`
    );
}

async function fetchIncidentsFromTomTomDirect(bboxStr, key) {
    const fields = '{incidents{type,geometry{type,coordinates},properties{iconCategory,magnitudeOfDelay,events{description,code},roadNumbers,length,from,to,delay}}}';
    const url = `https://api.tomtom.com/traffic/services/5/incidentDetails?bbox=${bboxStr}&fields=${encodeURIComponent(fields)}&language=en-GB&key=${encodeURIComponent(key)}`;
    const res = await fetchWithTimeout(url, {}, FETCH_TIMEOUT_MS);
    const data = await res.json();
    if (!res.ok) {
        throw new Error(data?.detailedError?.message || data?.error || `HTTP ${res.status}`);
    }
    return data?.incidents || [];
}

async function fetchIncidentsFromBackend(bboxStr) {
    const path = API_CONFIG.ENDPOINTS.ROUTES.TRAFFIC_INCIDENTS;
    const url = `${API_CONFIG.BASE_URL}${path}?bbox=${encodeURIComponent(bboxStr)}`;
    const res = await fetchWithTimeout(url, {}, BACKEND_FAST_TIMEOUT_MS);
    const data = await res.json();
    if (!res.ok) {
        const err = new Error(data?.error || `HTTP ${res.status}`);
        err.status = res.status;
        throw err;
    }
    return data?.incidents || [];
}

async function fetchIncidentsByBbox(bbox, areaLabel) {
    if (!bbox) return [];

    const [minLon, minLat, maxLon, maxLat] = bbox;
    const bboxStr = `${minLon},${minLat},${maxLon},${maxLat}`;
    const key = API_CONFIG.TOMTOM_TRAFFIC_API_KEY;

    setTrafficNote(`Fetching live traffic for ${areaLabel}…`);

    try {
        let incidents = [];
        try {
            incidents = await fetchIncidentsFromBackend(bboxStr);
        } catch (backendErr) {
            if (key) {
                incidents = await fetchIncidentsFromTomTomDirect(bboxStr, key);
            } else {
                throw backendErr;
            }
        }

        latestIncidents = incidents;
        syncTrafficDataLayers();
        updateTrafficStatusFromIncidents(areaLabel, incidents);
        updateHeatStats(incidents);
        applyLayerMode();
        schedulePoiRefresh();
        return incidents;
    } catch (err) {
        const msg =
            err.name === 'AbortError'
                ? 'Request timed out — check internet or backend (python app.py).'
                : err.message;
        console.warn('Traffic incidents error:', msg);
        const levelEl = document.getElementById('trafficLevel');
        if (levelEl) {
            levelEl.textContent = 'Live Flow';
            levelEl.className = 'traffic-level medium';
        }
        setTrafficNote(
            `${areaLabel}: Incident details unavailable (${msg}). Live road flow colors are active.`
        );
        latestIncidents = [];
        syncTrafficDataLayers();
        updateHeatStats([]);
        schedulePoiRefresh();
        return [];
    }
}

async function fetchIncidentsForCurrentView() {
    if (currentSearch) {
        await fetchIncidentsByBbox(currentSearch.bbox, currentSearch.label);
        return;
    }
    const city = CITIES[currentCityKey];
    if (city?.bbox) await fetchIncidentsByBbox(city.bbox, city.name);
}

function setTrafficBasemap(style) {
    trafficMapCtrl?.setBasemap(style);
    document.querySelectorAll('.basemap-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.basemap === style);
    });
}

function toggleTraffic3D() {
    if (!trafficMapCtrl) return;
    const enabled = trafficMapCtrl.toggle3D();
    const btn = document.getElementById('traffic3DToggle');
    if (btn) {
        btn.classList.toggle('active', enabled);
        btn.innerHTML = enabled
            ? '<i class="fa-solid fa-cube"></i> 3D'
            : '<i class="fa-solid fa-square"></i> 2D';
    }
}

async function setCity(cityKey, fromUser = false) {
    const city = CITIES[cityKey];
    if (!city || !trafficMap) return;
    if (fromUser) userOverrodeInitialView = true;
    currentCityKey = cityKey;
    currentSearch = null;
    document.getElementById('useMyLocationBtn')?.classList.remove('active');

    if (searchMarker) {
        searchMarker.remove();
        searchMarker = null;
    }

    trafficMap.flyTo({
        center: [city.coords[1], city.coords[0]],
        zoom: city.zoom,
        essential: true,
    });
    if (cityMarker) {
        cityMarker
            .setLngLat([city.coords[1], city.coords[0]])
            .setPopup(new maplibregl.Popup({ offset: 18 }).setHTML(`<b>${city.name}</b>`));
    }

    const cityNameEl = document.getElementById('selectedCityName');
    if (cityNameEl) cityNameEl.textContent = city.name;
    document.querySelectorAll('.city-chip').forEach((chip) => {
        chip.classList.toggle('active', chip.dataset.city === cityKey);
    });
    await fetchIncidentsForCurrentView();
    schedulePoiRefresh();
}

async function reverseGeocodeLabel(lat, lon) {
    try {
        const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lon}`;
        const res = await fetchWithTimeout(url, { headers: NOMINATIM_HEADERS }, 3500);
        const data = await res.json();
        const addr = data?.address || {};
        const area =
            addr.suburb ||
            addr.neighbourhood ||
            addr.city_district ||
            addr.town ||
            addr.city ||
            addr.state_district;
        const city = addr.city || addr.town || addr.state;
        if (area && city && area !== city) return `${area}, ${city}`;
        return area || data?.display_name?.split(',').slice(0, 2).join(',') || 'Your Current Location';
    } catch (_) {
        return 'Your Current Location';
    }
}

async function showTrafficAtCoords(lat, lon, label, zoom = 14) {
    if (!trafficMap) return;

    trafficMap.flyTo({
        center: [lon, lat],
        zoom,
        essential: true,
    });

    if (searchMarker) searchMarker.remove();
    searchMarker = new maplibregl.Marker({
        element: createPinElement('#38bdf8', label),
        anchor: 'center',
    })
        .setLngLat([lon, lat])
        .setPopup(new maplibregl.Popup({ offset: 18 }).setHTML(`<b>${escapeHtml(label)}</b><br>Live local traffic`))
        .addTo(trafficMap);
    if (typeof searchMarker.togglePopup === 'function') searchMarker.togglePopup();

    document.querySelectorAll('.city-chip').forEach((chip) => chip.classList.remove('active'));
    const cityNameEl = document.getElementById('selectedCityName');
    if (cityNameEl) cityNameEl.textContent = label;

    currentSearch = {
        label,
        bbox: bboxAround(lat, lon, 0.08),
    };
    await fetchIncidentsForCurrentView();
    schedulePoiRefresh();
}

function requestCurrentLocationTraffic(isInitial = false) {
    const locBtn = document.getElementById('useMyLocationBtn');
    if (!navigator.geolocation) {
        if (isInitial) {
            setTrafficNote('Location unavailable in browser — showing Bengaluru live traffic.');
            setCity('bengaluru');
        } else {
            setTrafficNote('Geolocation is not supported by your browser.');
        }
        return;
    }

    if (!isInitial) userOverrodeInitialView = true;
    setTrafficNote('Requesting your current location for live traffic…');
    if (locBtn) locBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Locating…';

    navigator.geolocation.getCurrentPosition(
        async (pos) => {
            if (locBtn) {
                locBtn.innerHTML = '<i class="fa-solid fa-location-crosshairs"></i> My Location';
                locBtn.classList.add('active');
            }
            if (isInitial && userOverrodeInitialView) return;
            const lat = pos.coords.latitude;
            const lon = pos.coords.longitude;
            const areaLabel = await reverseGeocodeLabel(lat, lon);
            if (isInitial && userOverrodeInitialView) return;
            const displayLabel = areaLabel.includes('Current Location') ? areaLabel : `${areaLabel} (Current Location)`;
            if (typeof NaviLocation !== 'undefined') {
                NaviLocation.setKnownLocation({
                    lat,
                    lng: lon,
                    label: areaLabel,
                    shortLabel: areaLabel.split(',')[0] || 'Current Location',
                    timestamp: Date.now(),
                }, false);
            }
            await showTrafficAtCoords(lat, lon, displayLabel, 14);
        },
        async (err) => {
            if (locBtn) {
                locBtn.innerHTML = '<i class="fa-solid fa-location-crosshairs"></i> My Location';
                locBtn.classList.remove('active');
            }
            if (isInitial) {
                if (!userOverrodeInitialView) {
                    await setCity('bengaluru');
                    setTrafficNote(
                        `Showing Bengaluru traffic (location access ${err.code === 1 ? 'declined' : 'unavailable'} — click "My Location" or search any place).`
                    );
                }
            } else {
                setTrafficNote(
                    `Could not read current location (${err.message || 'permission denied'}). Search any place or click a city.`
                );
            }
        },
        { enableHighAccuracy: true, timeout: 6500, maximumAge: 60000 }
    );
}

async function geocodeSearchQuery(query) {
    const trimmed = query.trim();
    const coordMatch = trimmed.match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
    if (coordMatch) {
        return {
            lat: coordMatch[1],
            lon: coordMatch[2],
            display_name: `${coordMatch[1]}, ${coordMatch[2]}`,
        };
    }

    const normalized = trimmed.toLowerCase().replace(/\s+/g, ' ');
    const aliasKey = CITY_ALIASES[normalized] || normalized;
    if (CITIES[aliasKey]) {
        const c = CITIES[aliasKey];
        return { lat: String(c.coords[0]), lon: String(c.coords[1]), display_name: c.name, cityKey: aliasKey };
    }

    const queriesToTry = [
        { q: trimmed, countrycodes: 'in' },
        { q: trimmed, countrycodes: null },
    ];
    if (/nagara$/i.test(trimmed)) {
        queriesToTry.unshift({ q: `${trimmed.replace(/nagara$/i, 'nagar')}, Bengaluru, India`, countrycodes: 'in' });
    }

    for (const attempt of queriesToTry) {
        try {
            const cc = attempt.countrycodes ? `&countrycodes=${attempt.countrycodes}` : '';
            const url =
                `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(attempt.q)}` +
                `&limit=6${cc}&addressdetails=1`;
            const res = await fetchWithTimeout(url, { headers: NOMINATIM_HEADERS }, 6000);
            if (!res.ok) continue;
            const data = await res.json();
            if (data?.length) {
                const needle = normalized.replace(/[^a-z0-9]/g, '');
                const ranked = data
                    .map((item) => {
                        const name = (item.display_name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
                        let score = 0;
                        if (name.includes(needle)) score += 10;
                        if (/bengaluru|bangalore|karnataka|india/.test((item.display_name || '').toLowerCase())) score += 4;
                        return { item, score };
                    })
                    .sort((a, b) => b.score - a.score);
                return ranked[0].item;
            }
        } catch (_) {}
    }

    try {
        const res = await fetchWithTimeout(
            `https://photon.komoot.io/api/?q=${encodeURIComponent(trimmed)}&limit=5`,
            {},
            6000
        );
        if (res.ok) {
            const gj = await res.json();
            const feat = gj?.features?.[0];
            if (feat?.geometry?.coordinates) {
                const [lon, lat] = feat.geometry.coordinates;
                const props = feat.properties || {};
                const label = [props.name, props.city || props.state, props.country].filter(Boolean).join(', ');
                return { lat: String(lat), lon: String(lon), display_name: label || trimmed };
            }
        }
    } catch (_) {}

    return null;
}

async function searchPlaceAndShow() {
    const input = document.getElementById('trafficSearch');
    const query = (input?.value || '').trim();
    if (!query || !trafficMap) return;

    userOverrodeInitialView = true;
    document.getElementById('useMyLocationBtn')?.classList.remove('active');
    setTrafficNote(`Searching for "${query}"…`);

    try {
        const item = await geocodeSearchQuery(query);
        if (!item) {
            setTrafficNote(`No place found for "${query}". Try adding a city name (e.g., "Hegde Nagar, Bengaluru").`);
            return;
        }
        if (item.cityKey) {
            await setCity(item.cityKey, true);
            return;
        }

        const lat = parseFloat(item.lat);
        const lon = parseFloat(item.lon);
        const shortName = item.display_name?.split(',').slice(0, 2).join(',') || query;

        trafficMap.flyTo({
            center: [lon, lat],
            zoom: SEARCH_ZOOM,
            essential: true,
        });
        if (searchMarker) searchMarker.remove();
        searchMarker = new maplibregl.Marker({
            element: createPinElement('#36d636', shortName),
            anchor: 'center',
        })
            .setLngLat([lon, lat])
            .setPopup(
                new maplibregl.Popup({ offset: 18 }).setHTML(
                    `<b>${escapeHtml(shortName)}</b><br><small>${escapeHtml(item.display_name || query)}</small>`
                )
            )
            .addTo(trafficMap);
        if (typeof searchMarker.togglePopup === 'function') searchMarker.togglePopup();

        document.querySelectorAll('.city-chip').forEach((chip) => chip.classList.remove('active'));
        document.getElementById('selectedCityName').textContent = shortName;

        currentSearch = {
            label: shortName,
            bbox: bboxAround(lat, lon, 0.08),
        };
        await fetchIncidentsForCurrentView();
        schedulePoiRefresh();
    } catch (err) {
        const msg = err.name === 'AbortError' ? 'Search timed out. Try again.' : err.message;
        setTrafficNote(`Search failed: ${msg}`);
    }
}

function startIncidentAutoRefresh() {
    if (incidentTimerId) clearInterval(incidentTimerId);
    incidentTimerId = setInterval(() => {
        fetchIncidentsForCurrentView();
    }, 45000);
}

document.addEventListener('DOMContentLoaded', async () => {
    try {
        setTrafficNote('Starting live traffic…');
        initTrafficMap();
        startIncidentAutoRefresh();

        document.querySelectorAll('.city-chip').forEach((chip) => {
            chip.addEventListener('click', () => setCity(chip.dataset.city, true));
        });
        document.querySelectorAll('.tier-card[data-tier]').forEach((card) => {
            card.addEventListener('click', () => setTierFilter(card.dataset.tier));
        });
        document.querySelectorAll('.layer-btn[data-layer]').forEach((btn) => {
            btn.addEventListener('click', () => setLayerMode(btn.dataset.layer));
        });
        document.querySelectorAll('.basemap-btn').forEach((btn) => {
            btn.addEventListener('click', () => setTrafficBasemap(btn.dataset.basemap));
        });
        document.getElementById('traffic3DToggle')?.addEventListener('click', toggleTraffic3D);
        document.querySelectorAll('.places-toggle').forEach((btn) => {
            btn.addEventListener('click', () => setShowPlaces(btn.dataset.places === 'on'));
        });
        document.getElementById('useMyLocationBtn')?.addEventListener('click', () => requestCurrentLocationTraffic(false));
        document.getElementById('searchTrafficBtn')?.addEventListener('click', searchPlaceAndShow);
        document.getElementById('trafficSearch')?.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                searchPlaceAndShow();
            }
        });

        const user = getCurrentUser();
        if (user?.username) {
            const welcomeEl = document.getElementById('welcomeUser');
            if (welcomeEl) welcomeEl.textContent = `Traffic Updates, ${user.username}`;
        }

        requestCurrentLocationTraffic(true);
        updatePoiHint();

        window.addEventListener('navipulse:locationchange', async (e) => {
            if (!e.detail?.interactive || !e.detail?.location) return;
            const loc = e.detail.location;
            userOverrodeInitialView = true;
            const lbl = loc.label?.includes('Current Location') ? loc.label : `${loc.label || 'Your Location'} (Current Location)`;
            await showTrafficAtCoords(loc.lat, loc.lng, lbl, 14);
        });
    } catch (err) {
        console.error('Traffic page init error:', err);
        setTrafficNote(`Traffic map error: ${err.message}`);
    }
});
