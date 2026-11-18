/**
 * Live Command Center — flights + trains on one India map
 */
(function () {
    const REFRESH_MS = 30000;
    const INDIA = { center: [22.5, 79], zoom: 5, lamin: 6, lomin: 68, lamax: 37, lomax: 98 };
    const TRAIN_HUBS = 'NDLS,CSTM,HWH,MAS,SBC,SC,ADI,PUNE';
    const PLANE_SVG =
        '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">' +
        '<path d="M21 16v-2l-8-5V3.5c0-.83-.67-1.5-1.5-1.5S10 2.67 10 3.5V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5l8 2.5z"/>' +
        '</svg>';

    let map;
    let flightLayer;
    let trainLayer;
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

    function planeIcon(heading) {
        return L.divIcon({
            className: '',
            html: `<div class="plane-icon" style="transform:rotate(${heading || 0}deg)">${PLANE_SVG}</div>`,
            iconSize: [24, 24],
            iconAnchor: [12, 12],
        });
    }

    function trainIcon() {
        return L.divIcon({
            className: '',
            html: '<div class="train-icon-cc"><i class="fa-solid fa-train"></i></div>',
            iconSize: [24, 24],
            iconAnchor: [12, 12],
        });
    }

    function initMap() {
        map = L.map('commandMap', {
            zoomControl: true,
            minZoom: 4,
            maxZoom: 12,
        }).setView(INDIA.center, INDIA.zoom);

        L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
            attribution: '&copy; OpenStreetMap &copy; CARTO',
            subdomains: 'abcd',
            maxZoom: 19,
        }).addTo(map);

        flightLayer = L.layerGroup().addTo(map);
        trainLayer = L.layerGroup().addTo(map);
    }

    function renderFlights(flights) {
        flightLayer.clearLayers();
        if (!showFlights) return;
        flights.forEach((f) => {
            if (f.lat == null || f.lon == null) return;
            L.marker([f.lat, f.lon], { icon: planeIcon(f.heading) })
                .bindTooltip(f.callsign || f.icao24, { className: 'flight-tip', direction: 'top' })
                .addTo(flightLayer);
        });
    }

    function renderTrains(trains) {
        trainLayer.clearLayers();
        if (!showTrains) return;
        trains.forEach((t) => {
            if (t.lat == null || t.lng == null) return;
            L.marker([t.lat, t.lng], { icon: trainIcon() })
                .bindTooltip(String(t.trainNo), { className: 'train-tip', direction: 'top' })
                .addTo(trainLayer);
        });
    }

    function applyLayers() {
        if (showFlights && !map.hasLayer(flightLayer)) flightLayer.addTo(map);
        if (!showFlights && map.hasLayer(flightLayer)) map.removeLayer(flightLayer);
        if (showTrains && !map.hasLayer(trainLayer)) trainLayer.addTo(map);
        if (!showTrains && map.hasLayer(trainLayer)) map.removeLayer(trainLayer);
    }

    async function refreshAll() {
        if (loading) return;
        loading = true;
        setLiveStatus('warn', 'Updating…');

        try {
            const [summary, flightsData, trainsData] = await Promise.all([
                API.getLiveSummary().catch(() => null),
                API.getLiveFlights(INDIA).catch(() => ({ flights: [] })),
                API.getLiveTrains(TRAIN_HUBS).catch(() => ({ trains: [] })),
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
        document.querySelectorAll('.layer-btn').forEach((btn) => {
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
