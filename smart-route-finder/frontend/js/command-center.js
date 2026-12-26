/**
 * Live Command Center — flights + trains on one 3D India map
 */
(function () {
    const REFRESH_MS = 30000;
    const INDIA = { center: [22.5, 79], zoom: 4.5, lamin: 6, lomin: 68, lamax: 37, lomax: 98 };
    const TRAIN_HUBS = 'NDLS,CSTM,HWH,MAS,SBC,SC,ADI,PUNE';
    const PLANE_SVG =
        '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">' +
        '<path d="M21 16v-2l-8-5V3.5c0-.83-.67-1.5-1.5-1.5S10 2.67 10 3.5V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5l8 2.5z"/>' +
        '</svg>';

    let map;
    let mapCtrl = null;
    let flightMarkers = [];
    let trainMarkers = [];
    let showFlights = true;
    let showTrains = true;
    let refreshTimer = null;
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

    function createPlaneElement(heading) {
        const wrap = document.createElement('div');
        wrap.innerHTML = `<div class="plane-icon" style="transform:rotate(${heading || 0}deg);cursor:pointer;">${PLANE_SVG}</div>`;
        return wrap;
    }

    function createTrainElement() {
        const wrap = document.createElement('div');
        wrap.innerHTML = '<div class="train-icon-cc" style="cursor:pointer;"><i class="fa-solid fa-train"></i></div>';
        return wrap;
    }

    function initMap() {
        mapCtrl = NaviMap3D.create({
            container: 'commandMap',
            center: [INDIA.center[1], INDIA.center[0]],
            zoom: INDIA.zoom,
            minZoom: 3,
            maxZoom: 18,
            initialBasemap: 'google',
            initial3D: true,
            defaultPitch: 28,
            defaultBearing: 0,
        });
        map = mapCtrl.map;
        window.addEventListener('resize', () => map && map.resize());
        if (typeof NaviLocation !== 'undefined') {
            NaviLocation.attachMapMarker(mapCtrl, { flyZoom: 7 });
        }
    }

    function clearFlights() {
        flightMarkers.forEach((m) => m.remove());
        flightMarkers = [];
    }

    function clearTrains() {
        trainMarkers.forEach((m) => m.remove());
        trainMarkers = [];
    }

    function renderFlights(flights) {
        clearFlights();
        if (!showFlights || !map) return;
        flights.forEach((f) => {
            if (f.lat == null || f.lon == null) return;
            const marker = new maplibregl.Marker({
                element: createPlaneElement(f.heading),
                anchor: 'center',
            })
                .setLngLat([f.lon, f.lat])
                .addTo(map);
            mapCtrl.bindHoverTip(marker, f.callsign || f.icao24);
            flightMarkers.push(marker);
        });
    }

    function renderTrains(trains) {
        clearTrains();
        if (!showTrains || !map) return;
        trains.forEach((t) => {
            if (t.lat == null || t.lng == null) return;
            const marker = new maplibregl.Marker({
                element: createTrainElement(),
                anchor: 'center',
            })
                .setLngLat([t.lng, t.lat])
                .addTo(map);
            mapCtrl.bindHoverTip(marker, String(t.trainNo));
            trainMarkers.push(marker);
        });
    }

    function applyLayers() {
        flightMarkers.forEach((m) => {
            const el = m.getElement();
            if (el) el.style.display = showFlights ? '' : 'none';
        });
        trainMarkers.forEach((m) => {
            const el = m.getElement();
            if (el) el.style.display = showTrains ? '' : 'none';
        });
    }

    async function refreshAll() {
        if (loading) return;
        loading = true;
        setLiveStatus('warn', 'Updating…');

        try {
            const [summary, flightsData, trainsData] = await Promise.all([
                API.getLiveSummary().catch(() => null),
                API.getLiveFlights(INDIA).catch(() => ({ flights: [] })),
                API.getLiveTrains(TRAIN_HUBS, 30, false).catch(() => ({ trains: [] })),
            ]);

            const flights = flightsData.flights || [];
            const trains = trainsData.trains || [];
            renderFlights(flights);
            renderTrains(trains);
            applyLayers();

            $('statFlights').textContent = String(summary?.flights?.count ?? flights.length);
            $('statTrains').textContent = String(summary?.trains?.count ?? trains.length);
            const ts = summary?.time || flightsData.time || trainsData.time;
            if (ts) {
                $('statUpdated').textContent = new Date(ts * 1000).toLocaleTimeString([], {
                    hour: '2-digit',
                    minute: '2-digit',
                });
            }

            setLiveStatus('ok', `Live · ${flights.length} flights · ${trains.length} trains`);
        } catch (err) {
            console.error(err);
            setLiveStatus('err', 'Offline');
            showToast(err.message || 'Could not refresh command center');
        } finally {
            loading = false;
        }
    }

    function bindUI() {
        document.querySelectorAll('.layer-btn[data-layer]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const layer = btn.dataset.layer;
                if (layer === 'flights') {
                    showFlights = !showFlights;
                    btn.classList.toggle('active', showFlights);
                }
                if (layer === 'trains') {
                    showTrains = !showTrains;
                    btn.classList.toggle('active', showTrains);
                }
                applyLayers();
            });
        });

        document.querySelectorAll('.layer-btn[data-basemap]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const style = btn.dataset.basemap;
                mapCtrl?.setBasemap(style);
                document.querySelectorAll('.layer-btn[data-basemap]').forEach((b) => {
                    b.classList.toggle('active', b.dataset.basemap === style);
                });
            });
        });

        const btn3D = $('cc3DToggle');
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
        refreshAll();
        refreshTimer = setInterval(refreshAll, REFRESH_MS);
    });

    window.addEventListener('beforeunload', () => {
        if (refreshTimer) clearInterval(refreshTimer);
    });
})();
