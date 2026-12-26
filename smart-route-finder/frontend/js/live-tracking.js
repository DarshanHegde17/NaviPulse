/**
 * Live Flight Tracking — 3D MapLibre world map via OpenSky Network
 */
(function () {
    const REFRESH_MS = 15000;
    const REGIONS = {
        india: { center: [22.5, 79], zoom: 4.5, lamin: 6, lomin: 68, lamax: 37, lomax: 98 },
        asia: { center: [25, 90], zoom: 3, lamin: -10, lomin: 60, lamax: 55, lomax: 150 },
        europe: { center: [50, 10], zoom: 4, lamin: 35, lomin: -15, lamax: 72, lomax: 40 },
        usa: { center: [39, -98], zoom: 4, lamin: 24, lomin: -126, lamax: 50, lomax: -66 },
        world: { center: [20, 20], zoom: 2, lamin: -55, lomin: -170, lamax: 72, lomax: 170 },
    };

    const PLANE_SVG =
        '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">' +
        '<path d="M21 16v-2l-8-5V3.5c0-.83-.67-1.5-1.5-1.5S10 2.67 10 3.5V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5l8 2.5z"/>' +
        '</svg>';

    let map;
    let mapCtrl = null;
    let flightMarkers = [];
    let flightsByIcao = new Map();
    let selectedIcao = null;
    let currentRoutePoints = null;
    let refreshTimer = null;
    let currentRegion = 'india';
    let loading = false;

    function $(id) {
        return document.getElementById(id);
    }

    function showToast(msg, ms = 4000) {
        const el = $('mapToast');
        if (!el) return;
        el.textContent = msg;
        el.classList.add('show');
        clearTimeout(showToast._t);
        showToast._t = setTimeout(() => el.classList.remove('show'), ms);
    }

    function setLiveStatus(state, label) {
        const dot = $('liveDot');
        const text = $('liveLabel');
        if (text) text.textContent = label;
        if (!dot) return;
        dot.classList.remove('warn', 'err');
        if (state === 'warn') dot.classList.add('warn');
        if (state === 'err') dot.classList.add('err');
    }

    function formatAlt(meters) {
        if (meters == null) return '—';
        const ft = Math.round(meters * 3.28084);
        return `${ft.toLocaleString()} ft · ${Math.round(meters).toLocaleString()} m`;
    }

    function formatSpeed(ms) {
        if (ms == null) return '—';
        const knots = Math.round(ms * 1.94384);
        const kmh = Math.round(ms * 3.6);
        return `${knots} kt · ${kmh} km/h`;
    }

    function formatVRate(ms) {
        if (ms == null) return '—';
        const fpm = Math.round(ms * 196.85);
        if (fpm > 50) return `Climbing ${fpm} fpm`;
        if (fpm < -50) return `Descending ${Math.abs(fpm)} fpm`;
        return 'Level';
    }

    function createPlaneElement(heading, selected) {
        const rot = heading || 0;
        const cls = selected ? 'plane-icon selected' : 'plane-icon';
        const wrap = document.createElement('div');
        wrap.innerHTML = `<div class="${cls}" style="transform:rotate(${rot}deg);cursor:pointer;">${PLANE_SVG}</div>`;
        return wrap;
    }

    function syncFlightRouteLine() {
        if (!map || !mapCtrl?.isLoaded()) return;
        const data = currentRoutePoints
            ? mapCtrl.toGeoJsonLine(currentRoutePoints)
            : { type: 'FeatureCollection', features: [] };

        if (map.getSource('flight-route')) {
            map.getSource('flight-route').setData(data);
            return;
        }
        map.addSource('flight-route', { type: 'geojson', data });
        map.addLayer({
            id: 'flight-route-line',
            type: 'line',
            source: 'flight-route',
            layout: { 'line-join': 'round', 'line-cap': 'round' },
            paint: {
                'line-color': '#ff6a00',
                'line-width': 2.5,
                'line-opacity': 0.85,
                'line-dasharray': [2, 2],
            },
        });
    }

    function initMap() {
        const r = REGIONS.india;
        mapCtrl = NaviMap3D.create({
            container: 'liveMap',
            center: [r.center[1], r.center[0]],
            zoom: r.zoom,
            minZoom: 2,
            maxZoom: 18,
            initialBasemap: 'google',
            initial3D: true,
            defaultPitch: 25,
            defaultBearing: 0,
            onStyleReady: syncFlightRouteLine,
        });
        map = mapCtrl.map;
        window.addEventListener('resize', () => map && map.resize());
        if (typeof NaviLocation !== 'undefined') {
            NaviLocation.attachMapMarker(mapCtrl, { flyZoom: 6 });
        }
    }

    function bboxForRegion(key) {
        if (key === 'viewport' && map) {
            const b = map.getBounds();
            let lamin = b.getSouth();
            let lomin = b.getWest();
            let lamax = b.getNorth();
            let lomax = b.getEast();
            if (lamax - lamin > 85) {
                const mid = (lamax + lamin) / 2;
                lamin = mid - 42;
                lamax = mid + 42;
            }
            if (lomax - lomin > 170) {
                const mid = (lomax + lomin) / 2;
                lomin = mid - 85;
                lomax = mid + 85;
            }
            return {
                lamin: Math.max(-90, lamin),
                lomin: Math.max(-180, lomin),
                lamax: Math.min(90, lamax),
                lomax: Math.min(180, lomax),
            };
        }
        const r = REGIONS[key] || REGIONS.india;
        return { lamin: r.lamin, lomin: r.lomin, lamax: r.lamax, lomax: r.lomax };
    }

    function clearMarkers() {
        flightMarkers.forEach((m) => m.remove());
        flightMarkers = [];
    }

    function renderMarkers(flights) {
        clearMarkers();
        if (!map) return;
        flights.forEach((f) => {
            if (f.lat == null || f.lon == null) return;
            const selected = f.icao24 === selectedIcao;
            const el = createPlaneElement(f.heading, selected);
            el.addEventListener('click', (e) => {
                e.stopPropagation();
                selectFlight(f.icao24);
            });
            const marker = new maplibregl.Marker({ element: el, anchor: 'center' })
                .setLngLat([f.lon, f.lat])
                .addTo(map);
            if (f.callsign) {
                mapCtrl.bindHoverTip(marker, f.callsign);
            }
            flightMarkers.push(marker);
            f._marker = marker;
        });
    }

    function flightDestinationLabel(f) {
        if (f.destCoords?.name) return f.destCoords.name;
        if (f.destinationName && f.destinationName !== '—') return f.destinationName;
        if (f.destination && f.destination !== '—') return `${f.destination} Airport`;
        return null;
    }

    function flightRouteActionsHtml(f) {
        const dest = flightDestinationLabel(f);
        if (!dest) {
            return `
                <div class="detail-actions">
                    <button type="button" class="plan-route-btn secondary" id="planNearestAirportBtn">
                        <i class="fa-solid fa-plane-arrival"></i> Plan route to nearest airport
                    </button>
                </div>`;
        }

        const from = f.sourceName && f.sourceName !== '—' ? f.sourceName : '';
        const safeDest = dest.replace(/"/g, '&quot;');
        const safeFrom = from.replace(/"/g, '&quot;');
        const fromBtn = from
            ? `<button type="button" class="plan-route-btn secondary" data-route-from="${safeFrom}" data-route-to="${safeDest}" data-route-service="airport">
                    <i class="fa-solid fa-route"></i> Plan from ${f.source || 'origin'}
               </button>`
            : '';

        return `
            <div class="detail-actions">
                <button type="button" class="plan-route-btn" data-route-to="${safeDest}" data-route-service="airport" data-route-geoloc="1">
                    <i class="fa-solid fa-plane-arrival"></i> Plan route to this flight
                </button>
                ${fromBtn}
            </div>`;
    }

    async function planNearestAirportFromFlight(f) {
        try {
            const data = await API.getNearestAirport(f.lat, f.lon);
            const nearest = data.nearest;
            if (!nearest?.label) throw new Error('No nearby airport found');
            NaviRouteLinks.planRoute({
                to: nearest.label,
                service: 'airport',
                useGeolocation: true,
            });
        } catch (err) {
            showToast(err.message || 'Could not find nearest airport');
        }
    }

    function selectFlight(icao24, enrich = true) {
        selectedIcao = icao24;
        const f = flightsByIcao.get(icao24);
        if (!f) return;

        currentRoutePoints = null;

        $('detailCallsign').textContent = f.callsign || f.icao24.toUpperCase();
        $('detailCountry').textContent = f.airline || f.originCountry || '—';

        const status = f.onGround
            ? '<span class="status-pill gnd">On ground</span>'
            : '<span class="status-pill air">In flight</span>';

        const extraRows = [];
        if (f.airline || f.airlineName) {
            extraRows.push(`<div class="detail-row"><span class="label">Airline</span><span class="value">${f.airline || f.airlineName}</span></div>`);
        }
        if (f.registration) {
            extraRows.push(`<div class="detail-row"><span class="label">Registration</span><span class="value">${f.registration}</span></div>`);
        }
        if (f.aircraftType) {
            extraRows.push(`<div class="detail-row"><span class="label">Aircraft</span><span class="value">${f.aircraftType}</span></div>`);
        }

        const srcVal = f.sourceName && f.sourceName !== '—'
            ? `<strong style="color:#ff6a00">${f.source}</strong><br><small style="color:#888;font-size:11px">${f.sourceName}</small>`
            : (f.source || '—');
        const destVal = f.destinationName && f.destinationName !== '—'
            ? `<strong style="color:#ff6a00">${f.destination}</strong><br><small style="color:#888;font-size:11px">${f.destinationName}</small>`
            : (f.destination || '—');

        $('detailBody').innerHTML = `
            <div class="detail-row"><span class="label">Status</span><span class="value">${status}</span></div>
            <div class="detail-row"><span class="label">From</span><span class="value" style="text-align:right">${srcVal}</span></div>
            <div class="detail-row"><span class="label">To</span><span class="value" style="text-align:right">${destVal}</span></div>
            <div class="detail-row"><span class="label">Dep Time</span><span class="value">${f.depTime || '—'}</span></div>
            <div class="detail-row"><span class="label">Arr Time</span><span class="value">${f.arrTime || '—'}</span></div>
            <div class="detail-row"><span class="label">ICAO24</span><span class="value">${(f.icao24 || '').toUpperCase()}</span></div>
            ${extraRows.join('')}
            <div class="detail-row"><span class="label">Country</span><span class="value">${f.originCountry || '—'}</span></div>
            <div class="detail-row"><span class="label">Altitude</span><span class="value">${formatAlt(f.altitude)}</span></div>
            <div class="detail-row"><span class="label">Ground speed</span><span class="value">${formatSpeed(f.velocity)}</span></div>
            <div class="detail-row"><span class="label">Heading</span><span class="value">${f.heading != null ? `${f.heading}°` : '—'}</span></div>
            <div class="detail-row"><span class="label">Vertical rate</span><span class="value">${formatVRate(f.verticalRate)}</span></div>
            <div class="detail-row"><span class="label">Squawk</span><span class="value">${f.squawk || '—'}</span></div>
            <div class="detail-row"><span class="label">Position</span><span class="value">${f.lat.toFixed(4)}, ${f.lon.toFixed(4)}</span></div>
            ${flightRouteActionsHtml(f)}
        `;

        const nearestBtn = $('planNearestAirportBtn');
        nearestBtn?.addEventListener('click', () => planNearestAirportFromFlight(f), { once: true });

        $('detailPanel').classList.add('open');
        renderMarkers([...flightsByIcao.values()]);
        map.easeTo({ center: [f.lon, f.lat], duration: 500 });

        if (f.sourceCoords && f.destCoords) {
            currentRoutePoints = [
                [f.sourceCoords.lat, f.sourceCoords.lng],
                [f.lat, f.lon],
                [f.destCoords.lat, f.destCoords.lng],
            ];
        }
        syncFlightRouteLine();

        if (enrich && f.callsign) {
            API.trackFlight(f.callsign)
                .then((live) => {
                    if (!live || selectedIcao !== icao24) return;
                    const updatedFlight = {
                        ...f,
                        source: live.source,
                        sourceName: live.sourceName,
                        destination: live.destination,
                        destinationName: live.destinationName,
                        depTime: live.depTime,
                        arrTime: live.arrTime,
                        airlineName: live.airline,
                        sourceCoords: live.sourceCoords,
                        destCoords: live.destCoords,
                    };
                    flightsByIcao.set(icao24, updatedFlight);
                    selectFlight(icao24, false);
                })
                .catch((err) => {
                    console.warn('Flight enrichment failed', err);
                });
        }
    }

    function closeDetail() {
        selectedIcao = null;
        currentRoutePoints = null;
        syncFlightRouteLine();
        $('detailPanel').classList.remove('open');
        renderMarkers([...flightsByIcao.values()]);
    }

    function updateStats(flights, timeUnix) {
        const air = flights.filter((f) => !f.onGround).length;
        $('statCount').textContent = String(flights.length);
        $('statAir').textContent = String(air);
        if (timeUnix) {
            const d = new Date(timeUnix * 1000);
            $('statUpdated').textContent = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        } else {
            $('statUpdated').textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        }
    }

    async function loadFlights() {
        if (loading) return;
        loading = true;
        setLiveStatus('warn', 'Updating…');

        const bbox = bboxForRegion(currentRegion);
        try {
            const data = await API.getLiveFlights(bbox);
            const flights = data.flights || [];
            flightsByIcao = new Map(flights.map((f) => [f.icao24, f]));
            renderMarkers(flights);
            updateStats(flights, data.time);
            const src = data.source === 'skylink' ? 'SkyLink' : (data.authenticated ? 'OpenSky ✓' : 'OpenSky');
            setLiveStatus('ok', `Live · ${src} · ${flights.length}`);
            if (data.fallbackNote) {
                showToast(data.fallbackNote, 6000);
            }

            if (selectedIcao && flightsByIcao.has(selectedIcao)) {
                selectFlight(selectedIcao);
            } else if (selectedIcao) {
                closeDetail();
            }
        } catch (err) {
            console.error(err);
            setLiveStatus('err', 'Offline');
            showToast(err.message || 'Could not load live flights. Is the backend running?');
        } finally {
            loading = false;
        }
    }

    function goRegion(key) {
        currentRegion = key;
        document.querySelectorAll('.region-btn').forEach((btn) => {
            btn.classList.toggle('active', btn.dataset.region === key);
        });
        if (key !== 'viewport' && REGIONS[key]) {
            const r = REGIONS[key];
            map.flyTo({ center: [r.center[1], r.center[0]], zoom: r.zoom, essential: true });
        }
        loadFlights();
    }

    function searchFlights(q) {
        const query = (q || '').trim().toUpperCase();
        if (!query) return;
        const match = [...flightsByIcao.values()].find((f) => {
            const cs = (f.callsign || '').toUpperCase();
            const id = (f.icao24 || '').toUpperCase();
            return cs.includes(query) || id.includes(query);
        });
        if (match) {
            selectFlight(match.icao24);
            map.flyTo({ center: [match.lon, match.lat], zoom: Math.max(map.getZoom(), 7), essential: true });
        } else {
            showToast(`No flight matching “${q}” in this region`);
        }
    }

    function bindUI() {
        $('detailClose').addEventListener('click', closeDetail);
        $('regionBar').addEventListener('click', (e) => {
            const btn = e.target.closest('.region-btn');
            if (btn) goRegion(btn.dataset.region);
        });
        const search = $('flightSearch');
        search.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') searchFlights(search.value);
        });
        const searchBtn = $('flightSearchBtn');
        if (searchBtn) {
            searchBtn.addEventListener('click', () => searchFlights(search.value));
        }

        document.querySelectorAll('.np-map-btn[data-basemap]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const style = btn.dataset.basemap;
                mapCtrl?.setBasemap(style);
                document.querySelectorAll('.np-map-btn[data-basemap]').forEach((b) => {
                    b.classList.toggle('active', b.dataset.basemap === style);
                });
            });
        });

        const btn3D = $('flight3DToggle');
        if (btn3D) {
            btn3D.addEventListener('click', () => {
                if (!mapCtrl) return;
                const enabled = mapCtrl.toggle3D();
                btn3D.classList.toggle('active', enabled);
                btn3D.innerHTML = enabled
                    ? '<i class="fa-solid fa-cube"></i> 3D'
                    : '<i class="fa-solid fa-square"></i> 2D';
            });
        }
    }

    document.addEventListener('DOMContentLoaded', () => {
        initMap();
        bindUI();
        NaviRouteLinks.bindDetailActions($('detailPanel'), (msg) => showToast(msg));
        loadFlights();
        refreshTimer = setInterval(loadFlights, REFRESH_MS);
    });

    window.addEventListener('beforeunload', () => {
        if (refreshTimer) clearInterval(refreshTimer);
    });
})();
