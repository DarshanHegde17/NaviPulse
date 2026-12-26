// Dashboard JavaScript

let map;
let mapCtrl = null;
let routeMarkers = [];
let endpointMarkers = [];
let cityMarkers = [];
let viaMarkers = [];
let currentRoutes = [];
let currentSearchData = null;
let routeDrawState = [];
let selectedRouteId = null;
let savedRouteKeys = new Set();
let placesCtrl = null;
let dashboardShowPlaces = true;

const ROUTE_COLORS = ['#ff6a00', '#4a9eff', '#36d636', '#e040fb', '#ffd600'];

const INDIA_BOUNDS = [[6.5, 68.1], [35.7, 97.5]];
const INDIA_CENTER_LNGLAT = [78.9629, 20.5937];

const INDIA_CITIES = [
    { name: 'New Delhi', coords: [28.6139, 77.2090] },
    { name: 'Mumbai', coords: [19.0760, 72.8777] },
    { name: 'Bengaluru', coords: [12.9716, 77.5946] },
    { name: 'Chennai', coords: [13.0827, 80.2707] },
    { name: 'Kolkata', coords: [22.5726, 88.3639] },
    { name: 'Hyderabad', coords: [17.3850, 78.4867] },
    { name: 'Jaipur', coords: [26.9124, 75.7873] },
    { name: 'Ahmedabad', coords: [23.0225, 72.5714] }
];

function createOrangeMarkerElement() {
    const el = document.createElement('div');
    el.className = 'india-city-marker';
    el.innerHTML = '<div style="width:10px;height:10px;background:#ff6a00;border:2px solid #fff;border-radius:50%;box-shadow:0 0 8px rgba(255,106,0,0.8);cursor:pointer;"></div>';
    return el;
}

function updateDashboardMapLabel(poiCount) {
    const el = document.getElementById('mapAreaLabel');
    if (!el || !map) return;
    const zoom = map.getZoom();
    if (!dashboardShowPlaces) {
        el.innerHTML = '<i class="fa-solid fa-location-dot"></i> Places hidden';
        return;
    }
    if (zoom < MapPlaces.POI_MIN_ZOOM) {
        el.innerHTML = '<i class="fa-solid fa-location-dot"></i> Zoom in for roads, 3D buildings &amp; places';
        return;
    }
    if (poiCount > 0) {
        el.innerHTML = `<i class="fa-solid fa-map-pin"></i> ${poiCount} nearby places`;
    } else {
        el.innerHTML = '<i class="fa-solid fa-map-pin"></i> Loading nearby places…';
    }
}

function updateCityMarkersVisibility() {
    if (!map) return;
    const showCities = map.getZoom() <= 8;
    cityMarkers.forEach((marker) => {
        const el = marker.getElement();
        if (el) el.style.display = showCities ? '' : 'none';
    });
}

function setDashboardBasemap(style) {
    mapCtrl?.setBasemap(style);
    document.querySelectorAll('[data-basemap]').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.basemap === style);
    });
}

function toggleDashboard3D() {
    if (!mapCtrl) return;
    const enabled = mapCtrl.toggle3D();
    const btn = document.getElementById('dashboard3DToggle');
    if (btn) {
        btn.classList.toggle('active', enabled);
        btn.innerHTML = enabled
            ? '<i class="fa-solid fa-cube"></i> 3D'
            : '<i class="fa-solid fa-square"></i> 2D';
    }
}

function toggleDashboardPlaces() {
    dashboardShowPlaces = !dashboardShowPlaces;
    const btn = document.getElementById('dashboardPlacesToggle');
    if (btn) {
        btn.classList.toggle('active', dashboardShowPlaces);
        btn.textContent = dashboardShowPlaces ? 'Places on' : 'Places off';
    }
    placesCtrl?.setShowPlaces(dashboardShowPlaces);
    updateDashboardMapLabel(placesCtrl?.getCount() || 0);
}

function buildRoutesFeatureCollection() {
    return {
        type: 'FeatureCollection',
        features: routeDrawState.map((item) => {
            const isSelected = selectedRouteId == null ? item.isRecommended : item.routeId === selectedRouteId;
            return {
                type: 'Feature',
                properties: {
                    route_id: item.routeId,
                    color: item.color,
                    width: isSelected ? 7 : 4,
                    opacity: isSelected ? 0.95 : 0.42,
                    is_selected: isSelected ? 1 : 0,
                    popupHtml: item.popupHtml,
                },
                geometry: {
                    type: 'LineString',
                    coordinates: item.coords.map(([lat, lng]) => [lng, lat]),
                },
            };
        }),
    };
}

function syncRoutesLayer() {
    if (!map || !mapCtrl?.isLoaded()) return;
    const data = buildRoutesFeatureCollection();
    const existingSource = map.getSource('np-routes');
    if (existingSource) {
        existingSource.setData(data);
        return;
    }

    const beforeLabelId = mapCtrl.getFirstLabelLayerId();
    map.addSource('np-routes', { type: 'geojson', data });

    map.addLayer({
        id: 'np-routes-dashed',
        type: 'line',
        source: 'np-routes',
        filter: ['==', ['get', 'is_selected'], 0],
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
            'line-color': ['get', 'color'],
            'line-width': ['get', 'width'],
            'line-opacity': ['get', 'opacity'],
            'line-dasharray': [2, 1.5],
        },
    }, beforeLabelId);

    map.addLayer({
        id: 'np-routes-solid',
        type: 'line',
        source: 'np-routes',
        filter: ['==', ['get', 'is_selected'], 1],
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
            'line-color': ['get', 'color'],
            'line-width': ['get', 'width'],
            'line-opacity': ['get', 'opacity'],
        },
    }, beforeLabelId);

    ['np-routes-dashed', 'np-routes-solid'].forEach((layerId) => {
        map.on('click', layerId, (e) => {
            const feature = e.features?.[0];
            if (!feature) return;
            const rid = Number(feature.properties.route_id);
            if (!Number.isNaN(rid)) highlightRouteOnMap(rid, false);
            new maplibregl.Popup({ offset: 12 })
                .setLngLat(e.lngLat)
                .setHTML(feature.properties.popupHtml || '')
                .addTo(map);
        });
        map.on('mouseenter', layerId, () => {
            map.getCanvas().style.cursor = 'pointer';
        });
        map.on('mouseleave', layerId, () => {
            map.getCanvas().style.cursor = '';
        });
    });
}

function initIndiaMap() {
    const mapEl = document.getElementById('indiaMap');
    if (!mapEl || map) return;

    mapCtrl = NaviMap3D.create({
        container: 'indiaMap',
        center: INDIA_CENTER_LNGLAT,
        zoom: 4.5,
        minZoom: 3.5,
        maxZoom: 19,
        initialBasemap: 'google',
        initial3D: true,
        defaultPitch: 32,
        defaultBearing: -6,
        onStyleReady: () => {
            syncRoutesLayer();
        },
    });
    map = mapCtrl.map;

    placesCtrl = MapPlaces.createController(mapCtrl, {
        onCountChange: (n) => updateDashboardMapLabel(n),
        onStatusChange: (status, msg) => {
            if (status === 'error') {
                const el = document.getElementById('mapAreaLabel');
                if (el) el.innerHTML = '<i class="fa-solid fa-triangle-exclamation"></i> Places unavailable';
                console.warn('Dashboard places:', msg);
            }
        },
    });

    mapCtrl.fitBoundsLatLng(INDIA_BOUNDS, { padding: 20, duration: 0 });

    cityMarkers = INDIA_CITIES.map((city) => {
        const popup = new maplibregl.Popup({ offset: 12 }).setHTML(
            `<b style="color:#ff6a00;">${city.name}</b>`
        );
        return new maplibregl.Marker({ element: createOrangeMarkerElement(), anchor: 'center' })
            .setLngLat([city.coords[1], city.coords[0]])
            .setPopup(popup)
            .addTo(map);
    });

    map.on('moveend', () => placesCtrl?.scheduleRefresh());
    map.on('zoomend', () => {
        placesCtrl?.onZoomEnd();
        updateCityMarkersVisibility();
        updateDashboardMapLabel(placesCtrl?.getCount() || 0);
    });

    updateCityMarkersVisibility();
    updateDashboardMapLabel(0);
    placesCtrl.scheduleRefresh();

    setTimeout(() => map.resize(), 100);
    window.addEventListener('resize', () => map && map.resize());

    if (typeof NaviLocation !== 'undefined') {
        NaviLocation.attachMapMarker(mapCtrl, { flyZoom: 12.5 });
    }
}

async function geocodeLocation(query) {
    const url = `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(query + ', India')}&limit=1`;
    const res = await fetch(url, { headers: { 'Accept-Language': 'en' } });
    const data = await res.json();
    if (!data.length) throw new Error(`Could not find: ${query}`);
    return { lat: parseFloat(data[0].lat), lng: parseFloat(data[0].lon), name: data[0].display_name };
}

/** Decode Google/OSRM encoded polyline to [lat, lng] pairs */
function decodePolyline(encoded) {
    if (!encoded) return [];
    const points = [];
    let index = 0, lat = 0, lng = 0;
    while (index < encoded.length) {
        let shift = 0, result = 0, byte;
        do {
            byte = encoded.charCodeAt(index++) - 63;
            result |= (byte & 0x1f) << shift;
            shift += 5;
        } while (byte >= 0x20);
        lat += (result & 1) ? ~(result >> 1) : (result >> 1);
        shift = 0;
        result = 0;
        do {
            byte = encoded.charCodeAt(index++) - 63;
            result |= (byte & 0x1f) << shift;
            shift += 5;
        } while (byte >= 0x20);
        lng += (result & 1) ? ~(result >> 1) : (result >> 1);
        points.push([lat / 1e5, lng / 1e5]);
    }
    return points;
}

function clearMapRoutes() {
    routeDrawState = [];
    routeMarkers.forEach((m) => m.remove());
    routeMarkers = [];
    endpointMarkers.forEach((m) => m.remove());
    endpointMarkers = [];
    viaMarkers.forEach((m) => m.remove());
    viaMarkers = [];
    if (map && map.getSource('np-routes')) {
        map.getSource('np-routes').setData({ type: 'FeatureCollection', features: [] });
    }
}

function drawAllRoutesOnMap(data) {
    if (!map) initIndiaMap();
    clearMapRoutes();

    const routes = data.routes || [];
    const origin = data.origin?.coordinates;
    const dest = data.destination?.coordinates;
    const allBounds = [];

    routes.forEach((route, index) => {
        const coords = decodePolyline(route.polyline);
        if (!coords.length) return;

        const color = route.color || ROUTE_COLORS[index % ROUTE_COLORS.length];
        const isRecommended = route.is_recommended || data.recommendations?.best?.route_index === index;
        const popupHtml = `
            <b style="color:${color}">${route.route_name}</b><br>
            ${route.distance.text} · ${route.duration.text}<br>
            Traffic: ${route.traffic.status}<br>
            Roads: ${route.road_quality?.rating || '—'}
        `;

        routeDrawState.push({
            routeId: route.route_id,
            color,
            coords,
            isRecommended,
            popupHtml,
        });
        allBounds.push(...coords);

        const badgeCoord = coords[Math.floor(coords.length / 4)];
        const badgeEl = document.createElement('div');
        badgeEl.className = 'route-number-marker';
        badgeEl.innerHTML = `<div style="background:${color};color:#fff;font-size:11px;font-weight:bold;width:22px;height:22px;border-radius:50%;display:flex;align-items:center;justify-content:center;border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,0.4);cursor:pointer;">${index + 1}</div>`;
        badgeEl.addEventListener('click', () => highlightRouteOnMap(route.route_id, false));
        const badgeMarker = new maplibregl.Marker({ element: badgeEl, anchor: 'center' })
            .setLngLat([badgeCoord[1], badgeCoord[0]])
            .addTo(map);
        routeMarkers.push(badgeMarker);
    });

    const startLat = origin?.lat;
    const startLng = origin?.lng;
    const endLat = dest?.lat;
    const endLng = dest?.lng;

    if (startLat != null && startLng != null) {
        const startEl = document.createElement('div');
        startEl.innerHTML = '<div style="background:#36d636;color:#000;font-size:11px;font-weight:bold;padding:4px 8px;border-radius:6px;box-shadow:0 2px 8px rgba(0,0,0,0.45);cursor:pointer;">Start</div>';
        const m = new maplibregl.Marker({ element: startEl, anchor: 'bottom' })
            .setLngLat([startLng, startLat])
            .setPopup(new maplibregl.Popup({ offset: 14 }).setHTML(`<b>From:</b> ${escapeHtml(data.origin.address)}`))
            .addTo(map);
        endpointMarkers.push(m);
        allBounds.push([startLat, startLng]);
    }

    if (endLat != null && endLng != null) {
        const endEl = document.createElement('div');
        endEl.innerHTML = '<div style="background:#ff2b1f;color:#fff;font-size:11px;font-weight:bold;padding:4px 8px;border-radius:6px;box-shadow:0 2px 8px rgba(0,0,0,0.45);cursor:pointer;">End</div>';
        const m = new maplibregl.Marker({ element: endEl, anchor: 'bottom' })
            .setLngLat([endLng, endLat])
            .setPopup(new maplibregl.Popup({ offset: 14 }).setHTML(`<b>To:</b> ${escapeHtml(data.destination.address)}`))
            .addTo(map);
        endpointMarkers.push(m);
        allBounds.push([endLat, endLng]);
    }

    syncRoutesLayer();

    if (allBounds.length) {
        mapCtrl.fitBoundsLatLng(allBounds, { padding: 55 });
    }

    updateCityMarkersVisibility();
    placesCtrl?.scheduleRefresh();

    const bestId = data.recommendations?.best?.route_index ?? 0;
    highlightRouteOnMap(bestId, false);
}

function escapeHtml(text) {
    const el = document.createElement('span');
    el.textContent = text || '';
    return el.innerHTML;
}

function renderViaPoints(viaPoints) {
    if (!viaPoints || !viaPoints.length) return '';
    const chips = viaPoints.map((v, i) => `
        <span class="via-chip via-type-${v.type || 'road'}" title="${v.km != null ? v.km + ' km from start' : ''}">
            <span class="via-num">${i + 1}</span>${escapeHtml(v.name)}
        </span>
    `).join('');
    return `
        <div class="via-points">
            <div class="via-label"><i class="fas fa-map-pin"></i> Possible via (${viaPoints.length})</div>
            <div class="via-chips">${chips}</div>
        </div>
    `;
}

function showViaMarkersOnMap(routeId) {
    viaMarkers.forEach((m) => m.remove());
    viaMarkers = [];
    const route = currentRoutes[routeId];
    if (!route?.via_points?.length || !map) return;

    route.via_points.forEach((v, i) => {
        if (v.lat == null || v.lng == null) return;
        const typeIcon = v.type === 'highway' ? '🛣' : v.type === 'city' ? '🏙' : v.type === 'toll' ? '⛽' : '📍';
        const el = document.createElement('div');
        el.className = 'via-map-marker';
        el.innerHTML = `<div style="background:#1a1a1a;border:2px solid #ff6a00;color:#fff;font-size:10px;font-weight:bold;width:20px;height:20px;border-radius:50%;display:flex;align-items:center;justify-content:center;cursor:pointer;">${i + 1}</div>`;
        const marker = new maplibregl.Marker({ element: el, anchor: 'center' })
            .setLngLat([v.lng, v.lat])
            .setPopup(
                new maplibregl.Popup({ offset: 12 }).setHTML(
                    `<b>${typeIcon} ${escapeHtml(v.name)}</b><br>${v.km != null ? v.km + ' km from start' : ''}`
                )
            )
            .addTo(map);
        viaMarkers.push(marker);
    });
}

function highlightRouteOnMap(routeId, scrollToMap = true) {
    selectedRouteId = routeId;
    showViaMarkersOnMap(routeId);
    syncRoutesLayer();

    document.querySelectorAll('.route-card').forEach(card => {
        card.classList.toggle('selected', parseInt(card.dataset.routeId, 10) === routeId);
    });

    if (scrollToMap) {
        document.getElementById('mapContainer')?.scrollIntoView({ behavior: 'smooth' });
    }
}

// Search Routes
async function searchRoutes() {
    const source = document.getElementById('source').value.trim();
    const destination = document.getElementById('destination').value.trim();
    const travelMode = document.getElementById('travelMode').value;
    
    if (!source || !destination) {
        alert('Please enter both source and destination');
        return;
    }
    
    // Show loading
    document.getElementById('loadingIndicator').style.display = 'block';
    document.getElementById('resultsPanel').classList.remove('visible');
    
    try {
        const user = getCurrentUser();
        const userId = user ? user.id : null;
        
        const response = await API.searchRoutes(source, destination, travelMode, userId);
        
        currentRoutes = response.routes;
        currentSearchData = response;

        document.getElementById('loadingIndicator').style.display = 'none';

        displayRoutes(response);
        displayMap(response);
        updateStats(response);
        loadRecentSearches();

        if (response.auto_saved) {
            showToast('Best route saved to Saved Routes');
        }
        await refreshSavedRouteKeys();
        updateSaveButtons();

    } catch (error) {
        document.getElementById('loadingIndicator').style.display = 'none';
        alert('Error searching routes: ' + error.message);
    }
}

// Display Routes
function displayRoutes(data) {
    const resultsPanel = document.getElementById('resultsPanel');
    const routesGrid = document.getElementById('routesGrid');
    const routeCount = document.getElementById('routeCount');
    const recommendations = document.getElementById('recommendations');
    
    resultsPanel.classList.add('visible');
    const resolvedFrom = data.origin?.resolved;
    const resolvedTo = data.destination?.resolved;
    let countText = `${data.total_routes} routes found · click a route to highlight on map`;
    if (resolvedFrom && resolvedTo) {
        countText += `<br><span class="resolved-locations"><i class="fas fa-location-crosshairs"></i> ${escapeHtml(resolvedFrom.split(',')[0])} → ${escapeHtml(resolvedTo.split(',')[0])}</span>`;
    }
    routeCount.innerHTML = countText;

    if (data.recommendations) {
        const best = data.recommendations.best;
        const fastest = data.recommendations.fastest;
        const shortest = data.recommendations.shortest;
        const balanced = data.recommendations.balanced;

        recommendations.innerHTML = `
            <div class="recommendations-strip">
                <h3><i class="fas fa-star"></i> Route Recommendations</h3>
                <div class="rec-row">
                    ${best ? `
                        <div class="rec-best" onclick="highlightRouteOnMap(${best.route_index}, false)" title="Click to highlight on map">
                            <strong>★ Best — Route ${best.route_index + 1}</strong>
                            ${best.explanation || best.reason}
                        </div>
                    ` : ''}
                    <div class="rec-chips">
                        ${fastest ? `
                            <span class="rec-chip" onclick="highlightRouteOnMap(${fastest.route_index}, false)">
                                ⚡ Fastest · R${fastest.route_index + 1} · ${formatDuration(fastest.duration)}
                            </span>
                        ` : ''}
                        ${shortest ? `
                            <span class="rec-chip" onclick="highlightRouteOnMap(${shortest.route_index}, false)">
                                📏 Shortest · R${shortest.route_index + 1} · ${formatDistance(shortest.distance)}
                            </span>
                        ` : ''}
                        ${balanced ? `
                            <span class="rec-chip" onclick="highlightRouteOnMap(${balanced.route_index}, false)">
                                ⚖ Balanced · R${balanced.route_index + 1}
                            </span>
                        ` : ''}
                    </div>
                </div>
            </div>
        `;
    }
    
    // Display route cards
    routesGrid.innerHTML = '';
    
    data.routes.forEach((route) => {
        const card = createRouteCard(route, data.recommendations);
        routesGrid.appendChild(card);
    });
}

function updateStats(data) {
    const bestIdx = data.recommendations?.best?.route_index ?? 0;
    const best = data.routes[bestIdx];
    if (!best) return;

    const distEl = document.getElementById('totalDistance');
    const timeEl = document.getElementById('totalTime');
    const trafficEl = document.getElementById('trafficStatus');
    const delayEl = document.getElementById('delayTime');

    if (distEl) distEl.textContent = best.distance.text;
    if (timeEl) timeEl.textContent = best.duration.text;
    if (trafficEl) {
        trafficEl.textContent = best.traffic.status;
        trafficEl.className = best.traffic.status.toLowerCase();
    }
    if (delayEl) delayEl.textContent = `${Math.round((best.traffic.delay || 0) / 60)} min`;
}

function createRouteCard(route, recommendations) {
    const card = document.createElement('div');
    card.className = 'route-card';
    card.dataset.routeId = route.route_id;

    const idx = route.route_id;
    const isFastest = recommendations?.fastest?.route_index === idx;
    const isShortest = recommendations?.shortest?.route_index === idx;
    const isBest = recommendations?.best?.route_index === idx;
    const isBalanced = recommendations?.balanced?.route_index === idx;

    if (isBest) card.classList.add('recommended');
    if (isFastest) card.classList.add('fastest');
    if (isShortest) card.classList.add('shortest');

    const trafficClass = `traffic-${route.traffic.status.toLowerCase()}`;
    const road = route.road_quality || {};
    const routeColor = route.color || ROUTE_COLORS[idx % ROUTE_COLORS.length];

    card.innerHTML = `
        <div class="route-color-bar" style="background:${routeColor}"></div>
        <div class="route-header">
            <h3>${route.route_name}</h3>
            <div class="route-badges">
                ${isBest ? '<span class="route-badge badge-best">★ Best</span>' : ''}
                ${isFastest ? '<span class="route-badge badge-fastest">⚡ Fastest</span>' : ''}
                ${isShortest ? '<span class="route-badge badge-shortest">📏 Shortest</span>' : ''}
                ${isBalanced ? '<span class="route-badge badge-balanced">⚖ Balanced</span>' : ''}
            </div>
        </div>

        <div class="route-explanation">
            <i class="fas fa-info-circle"></i>
            <p>${route.explanation || ''}</p>
        </div>

        <div class="route-details">
            <div class="detail-item">
                <i class="fas fa-road"></i>
                <span><strong>Distance:</strong> ${route.distance.text}</span>
            </div>
            <div class="detail-item">
                <i class="fas fa-clock"></i>
                <span><strong>Duration:</strong> ${route.duration.text}</span>
            </div>
            <div class="traffic-indicator ${trafficClass}">
                <i class="fas fa-traffic-light"></i>
                <span><strong>Traffic:</strong> ${route.traffic.status}</span>
            </div>
            <div class="detail-item road-quality">
                <i class="fas fa-road-circle-check"></i>
                <span><strong>Roads:</strong> ${road.rating || '—'} — ${road.label || 'Standard conditions'}</span>
            </div>
            ${route.traffic.delay > 0 ? `
                <div class="detail-item">
                    <i class="fas fa-exclamation-triangle"></i>
                    <span><strong>Delay:</strong> ${Math.round(route.traffic.delay / 60)} min</span>
                </div>
            ` : ''}
        </div>

        ${renderViaPoints(route.via_points)}
        <div class="route-summary">
            <p><i class="fas fa-route"></i> ${route.via_summary || route.summary || 'Direct route'}</p>
        </div>

        <div class="route-actions">
            <button class="btn-view" onclick="viewRouteOnMap(${route.route_id})">
                <i class="fas fa-map"></i> View on Map
            </button>
            <button class="btn-save" data-route-id="${route.route_id}" onclick="saveRoute(${route.route_id}, event)">
                <i class="fas fa-star"></i> Save
            </button>
        </div>
    `;

    card.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        highlightRouteOnMap(route.route_id);
    });

    return card;
}

function displayMap(data) {
    try {
        drawAllRoutesOnMap(data);
        setTimeout(() => map && map.resize(), 250);
    } catch (err) {
        console.warn('Map route display:', err.message);
        if (mapCtrl) mapCtrl.fitBoundsLatLng(INDIA_BOUNDS, { padding: 20 });
    }
}

function viewRouteOnMap(routeId) {
    if (!currentRoutes[routeId]) return;
    highlightRouteOnMap(routeId, true);
}

function getSaveKey(source, destination, routeIndex) {
    return `${(source || '').trim().toLowerCase()}|${(destination || '').trim().toLowerCase()}|${routeIndex}`;
}

function buildSavePayload(route, routeId) {
    const user = getCurrentUser();
    const data = currentSearchData || {};
    return {
        user_id: user.id,
        route_name: route.route_name,
        route_index: routeId,
        source: document.getElementById('source').value.trim(),
        destination: document.getElementById('destination').value.trim(),
        source_coords: data.origin?.coordinates || null,
        destination_coords: data.destination?.coordinates || null,
        distance: route.distance.value,
        duration: route.duration.value,
        travel_mode: document.getElementById('travelMode').value,
        traffic_status: route.traffic?.status || '',
        delay_time: route.traffic?.delay || 0,
        via_summary: route.via_summary || route.summary || '',
        auto_saved: false,
    };
}

async function refreshSavedRouteKeys() {
    savedRouteKeys.clear();
    const user = getCurrentUser();
    if (!user) return;

    try {
        const res = await API.getSavedRoutes(user.id);
        (res.routes || []).forEach((r) => {
            savedRouteKeys.add(getSaveKey(r.source, r.destination, r.route_index ?? 0));
        });
    } catch (err) {
        console.warn('Saved routes sync:', err.message);
    }
}

function updateSaveButtons() {
    const source = document.getElementById('source')?.value.trim() || '';
    const dest = document.getElementById('destination')?.value.trim() || '';

    document.querySelectorAll('.btn-save').forEach((btn) => {
        const routeId = parseInt(btn.dataset.routeId, 10);
        const key = getSaveKey(source, dest, routeId);
        if (savedRouteKeys.has(key)) {
            btn.classList.add('saved');
            btn.innerHTML = '<i class="fas fa-check"></i> Saved';
            btn.disabled = true;
        } else {
            btn.classList.remove('saved');
            btn.innerHTML = '<i class="fas fa-star"></i> Save';
            btn.disabled = false;
        }
    });
}

function showToast(message) {
    let toast = document.getElementById('navToast');
    if (!toast) {
        toast = document.createElement('div');
        toast.id = 'navToast';
        toast.style.cssText = `
            position:fixed;bottom:24px;right:24px;z-index:10000;
            background:#ff6a00;color:#000;padding:12px 20px;border-radius:10px;
            font-size:14px;font-weight:600;box-shadow:0 4px 20px rgba(255,106,0,0.4);
            transition:opacity 0.3s;
        `;
        document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.style.opacity = '1';
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => { toast.style.opacity = '0'; }, 3500);
}

async function saveRoute(routeId, event) {
    if (event) event.stopPropagation();

    const user = getCurrentUser();
    if (!user) {
        alert('Please login to save routes');
        window.location.href = 'login.html';
        return;
    }

    const route = currentRoutes[routeId];
    if (!route) return;

    const btn = event?.target?.closest('.btn-save');
    if (btn?.classList.contains('saved')) return;

    try {
        const routeData = buildSavePayload(route, routeId);
        await API.saveRoute(routeData);
        savedRouteKeys.add(getSaveKey(routeData.source, routeData.destination, routeId));
        updateSaveButtons();
        showToast(`${route.route_name} saved to Saved Routes`);
    } catch (error) {
        alert('Error saving route: ' + error.message);
    }
}

function formatTravelModeLabel(mode) {
    const labels = { driving: 'Car', walking: 'Walking', bicycling: 'Bike', transit: 'Transit' };
    return labels[mode] || mode || 'Car';
}

function truncateText(text, max = 28) {
    const s = String(text || '');
    return s.length > max ? `${s.slice(0, max)}…` : s;
}

async function loadRecentSearches() {
    const tbody = document.getElementById('recentSearches');
    if (!tbody) return;

    const user = getCurrentUser();
    if (!user) {
        tbody.innerHTML = '<tr><td colspan="6" class="history-empty">Login to see your last 5 route searches</td></tr>';
        return;
    }

    try {
        const response = await API.getHistory(user.id, 5);
        const items = (response.history || []).slice(0, 5);

        if (!items.length) {
            tbody.innerHTML = '<tr><td colspan="6" class="history-empty">No searches yet — find a route above</td></tr>';
            return;
        }

        tbody.innerHTML = '';
        items.forEach((item) => {
            const tr = document.createElement('tr');
            tr.className = 'recent-row';
            const traffic = item.traffic_status || '—';
            tr.innerHTML = `
                <td title="${escapeHtml(item.source)}">${escapeHtml(truncateText(item.source))}</td>
                <td title="${escapeHtml(item.destination)}">${escapeHtml(truncateText(item.destination))}</td>
                <td>${formatTravelModeLabel(item.travel_mode)}</td>
                <td>${formatDistance(item.distance)}</td>
                <td>${formatDuration(item.duration)}</td>
                <td class="traffic-${traffic.toLowerCase()}">${escapeHtml(traffic)}</td>
            `;
            tr.addEventListener('click', () => {
                document.getElementById('source').value = item.source;
                document.getElementById('destination').value = item.destination;
                document.getElementById('travelMode').value = item.travel_mode || 'driving';
                const mode = item.travel_mode || 'driving';
                document.querySelectorAll('#travelButtons button').forEach((btn) => {
                    btn.classList.toggle('active', btn.getAttribute('data-mode') === mode);
                });
                searchRoutes();
                window.scrollTo({ top: 0, behavior: 'smooth' });
            });
            tbody.appendChild(tr);
        });
    } catch (err) {
        console.warn('Recent searches:', err.message);
        tbody.innerHTML = '<tr><td colspan="6" class="history-empty">Could not load history</td></tr>';
    }
}

const SERVICE_DESTINATIONS = {
    airport: 'Kempegowda International Airport, Bengaluru',
    railway: 'KSR Bengaluru City Railway Station',
};

async function applyIncomingRouteParams() {
    const params = new URLSearchParams(window.location.search);
    const serviceType = params.get('service')
        || sessionStorage.getItem('navipulse_service_type');
    const fromParam = params.get('from') || sessionStorage.getItem('navipulse_route_from');
    const toParam = params.get('to') || sessionStorage.getItem('navipulse_route_to');
    const autoSearch = params.get('search') === '1';

    const destInput = document.getElementById('destination');
    const srcInput = document.getElementById('source');

    const serviceDest = sessionStorage.getItem('navipulse_service_dest')
        || SERVICE_DESTINATIONS[serviceType];
    if (serviceDest && destInput && !destInput.value && !toParam) {
        destInput.value = serviceDest;
    }
    sessionStorage.removeItem('navipulse_service_dest');
    sessionStorage.removeItem('navipulse_service_type');

    if (toParam && destInput) {
        destInput.value = toParam;
    }
    sessionStorage.removeItem('navipulse_route_to');

    const runSearch = () => {
        if (autoSearch && destInput?.value) {
            setTimeout(searchRoutes, 400);
        }
    };

    if (fromParam === 'me' || fromParam === 'geolocation') {
        if (!navigator.geolocation) {
            console.warn('Geolocation unavailable');
            runSearch();
            return;
        }
        navigator.geolocation.getCurrentPosition(
            (pos) => {
                if (srcInput) {
                    srcInput.value = `${pos.coords.latitude.toFixed(5)}, ${pos.coords.longitude.toFixed(5)}`;
                }
                runSearch();
            },
            () => {
                console.warn('Geolocation denied');
                runSearch();
            },
            { enableHighAccuracy: true, timeout: 12000 }
        );
    } else if (fromParam && srcInput) {
        srcInput.value = fromParam;
        runSearch();
    } else {
        runSearch();
    }
    sessionStorage.removeItem('navipulse_route_from');
}

document.addEventListener('DOMContentLoaded', () => {
    initIndiaMap();
    loadRecentSearches();
    refreshSavedRouteKeys();
    applyIncomingRouteParams();

    if (typeof NaviLocation !== 'undefined') {
        const applyDashLoc = (loc, force = false) => {
            if (!loc) return;
            const srcEl = document.getElementById('source');
            const label = loc.label && !loc.label.includes('Current Location')
                ? loc.label
                : `${loc.lat.toFixed(5)}, ${loc.lng.toFixed(5)}`;
            if (srcEl && (!srcEl.value.trim() || force)) {
                srcEl.value = label;
            }
        };
        applyDashLoc(NaviLocation.get(), false);
        window.addEventListener('navipulse:locationchange', (e) => {
            applyDashLoc(e.detail?.location, Boolean(e.detail?.interactive));
        });
    }

    const searchParams = sessionStorage.getItem('searchParams');
    if (searchParams) {
        const params = JSON.parse(searchParams);
        document.getElementById('source').value = params.source;
        document.getElementById('destination').value = params.destination;
        document.getElementById('travelMode').value = params.travelMode;
        
        sessionStorage.removeItem('searchParams');
        
        // Auto-search
        setTimeout(searchRoutes, 500);
    }
});

const style = document.createElement('style');
style.textContent = `
    .rec-best { cursor: pointer; }

    .route-card.recommended {
        border-color: #ff6a00;
        box-shadow: 0 0 20px rgba(255, 106, 0, 0.2);
    }

    .route-card.selected {
        outline: 2px solid #ff6a00;
        outline-offset: 2px;
    }

    .route-color-bar {
        height: 4px;
        border-radius: 4px 4px 0 0;
        margin: -1.5rem -1.5rem 1rem -1.5rem;
    }

    .route-explanation {
        display: flex;
        gap: 0.5rem;
        padding: 0.6rem 0.75rem;
        background: rgba(255, 106, 0, 0.08);
        border-radius: 8px;
        margin-bottom: 0.75rem;
        font-size: 0.8rem;
        color: #aaa;
        line-height: 1.35;
    }

    .route-explanation i {
        color: #ff6a00;
        font-size: 0.75rem;
        margin-top: 2px;
    }

    .route-card {
        padding: 1rem !important;
    }

    .route-card .route-header h3 {
        font-size: 1rem;
    }

    .road-quality {
        color: #36d636 !important;
    }
    
    .route-actions {
        display: flex;
        gap: 0.5rem;
        margin-top: 1rem;
    }
    
    .btn-view, .btn-save {
        flex: 1;
        padding: 0.8rem;
        border: none;
        border-radius: 8px;
        cursor: pointer;
        font-weight: 600;
        transition: all 0.3s;
    }
    
    .btn-view {
        background: var(--primary-color);
        color: white;
    }
    
    .btn-save {
        background: var(--dark-bg);
        color: var(--text-primary);
        border: 1px solid var(--border-color);
    }

    .btn-save.saved {
        background: rgba(54, 214, 54, 0.15);
        border-color: #36d636;
        color: #36d636;
        cursor: default;
    }
    
    .btn-view:hover, .btn-save:hover:not(.saved):not(:disabled) {
        transform: translateY(-2px);
    }
    
    .detail-item {
        display: flex;
        align-items: center;
        gap: 0.5rem;
        margin: 0.5rem 0;
        color: var(--text-secondary);
    }
    
    .route-summary {
        margin: 0.5rem 0 1rem;
        padding: 0.75rem 1rem;
        background: var(--dark-bg);
        border-radius: 8px;
        color: var(--text-secondary);
        font-size: 0.85rem;
    }

    .resolved-locations {
        font-size: 12px;
        color: #888;
        display: block;
        margin-top: 4px;
    }

    .via-points { margin: 0.75rem 0; }
    .via-label { font-size: 12px; color: #ff6a00; margin-bottom: 6px; font-weight: 600; }
    .via-chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .via-chip {
        display: inline-flex; align-items: center; gap: 4px;
        padding: 4px 10px; background: #171717; border: 1px solid #333;
        border-radius: 16px; font-size: 11px; color: #ccc;
    }
    .via-chip .via-num {
        background: #ff6a00; color: #000; width: 16px; height: 16px;
        border-radius: 50%; display: inline-flex; align-items: center;
        justify-content: center; font-size: 10px; font-weight: 700;
    }
    .via-type-highway { border-color: #4a9eff; }
    .via-type-city { border-color: #36d636; }
    .via-type-toll { border-color: #ff9900; }
`;
document.head.appendChild(style);
