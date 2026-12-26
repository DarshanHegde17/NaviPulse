/**
 * Live Train Tracking — 3D MapLibre India map via NTES station boards + train number track
 */
(function () {
    const REFRESH_MS = 60000;
    const REGIONS = {
        india: {
            center: [22.5, 79],
            zoom: 4.5,
            hubs: 'NDLS,CSTM,HWH,MAS,SBC,SC,ADI,PUNE',
        },
        north: {
            center: [28.6, 77.2],
            zoom: 6,
            hubs: 'NDLS,NZM,LKO,JP,ASR,JAT,CNB',
        },
        west: {
            center: [20.5, 74],
            zoom: 6,
            hubs: 'CSTM,BCT,PUNE,ADI,NGP,ST',
        },
        south: {
            center: [13.0, 77.5],
            zoom: 6,
            hubs: 'SBC,MAS,SC,ERS,CBE,MYS',
        },
        east: {
            center: [22.6, 88.4],
            zoom: 6,
            hubs: 'HWH,SDAH,PNBE,BBS,GHY,RNC',
        },
    };

    const TRAIN_SVG = '<i class="fa-solid fa-train"></i>';

    let map;
    let mapCtrl = null;
    let markerByNo = new Map();
    let displayPos = new Map();
    let trainsByNo = new Map();
    let selectedNo = null;
    let currentRoutePoints = null;
    let refreshTimer = null;
    let animFrame = null;
    let currentRegion = 'india';
    let loading = false;

    function $(id) {
        return document.getElementById(id);
    }

    function showToast(msg, ms = 4500) {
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

    function createTrainElement(selected) {
        const wrap = document.createElement('div');
        const cls = selected ? 'train-icon selected' : 'train-icon';
        wrap.innerHTML = `<div class="${cls}" style="cursor:pointer;">${TRAIN_SVG}</div>`;
        return wrap;
    }

    function setMarkerSelected(marker, selected) {
        const inner = marker.getElement()?.querySelector('.train-icon');
        if (inner) inner.classList.toggle('selected', Boolean(selected));
    }

    function stationRouteLabel(t) {
        if (t.nextStationName && t.nextStationName !== '—') {
            return t.nextStationName;
        }
        if (t.lastStationName && t.lastStationName !== '—') {
            return t.lastStationName;
        }
        if (t.nextStation && t.nextStation !== '—') {
            return t.nextStation;
        }
        if (t.lastStation && t.lastStation !== '—') {
            return t.lastStation;
        }
        return null;
    }

    function trainRouteActionsHtml(t) {
        const dest = stationRouteLabel(t);
        if (!dest) return '';
        const safeDest = dest.replace(/"/g, '&quot;');
        return `
            <div class="detail-actions">
                <button type="button" class="plan-route-btn" data-route-to="${safeDest}" data-route-service="railway" data-route-geoloc="1">
                    <i class="fa-solid fa-train"></i> Plan route to this station
                </button>
            </div>`;
    }

    function hasSegment(t) {
        return (
            t.lastLat != null
            && t.lastLng != null
            && t.nextLat != null
            && t.nextLng != null
            && (t.lastLat !== t.nextLat || t.lastLng !== t.nextLng)
        );
    }

    function posAlongSegment(t, progress) {
        const p = Math.max(0, Math.min(1, progress));
        return {
            lat: t.lastLat + (t.nextLat - t.lastLat) * p,
            lng: t.lastLng + (t.nextLng - t.lastLng) * p,
        };
    }

    function syncDisplayTarget(trainNo, t) {
        const key = String(trainNo);
        const prev = displayPos.get(key);

        if (hasSegment(t)) {
            let progress = t.segmentProgress ?? 0;
            if (
                prev
                && prev.hasSegment
                && prev.lastLat === t.lastLat
                && prev.nextLat === t.nextLat
            ) {
                progress = Math.max(prev.progress ?? 0, progress);
            }
            const pos = posAlongSegment(t, progress);
            displayPos.set(key, {
                lat: pos.lat,
                lng: pos.lng,
                progress,
                drift: 0.00035,
                lastLat: t.lastLat,
                lastLng: t.lastLng,
                nextLat: t.nextLat,
                nextLng: t.nextLng,
                hasSegment: true,
            });
            return;
        }

        const current = prev || { lat: t.lat, lng: t.lng };
        displayPos.set(key, {
            lat: current.lat ?? t.lat,
            lng: current.lng ?? t.lng,
            targetLat: t.lat,
            targetLng: t.lng,
            hasSegment: false,
        });
    }

    function syncTrainRouteLine() {
        if (!map || !mapCtrl?.isLoaded()) return;
        const data = currentRoutePoints
            ? mapCtrl.toGeoJsonLine(currentRoutePoints)
            : { type: 'FeatureCollection', features: [] };

        if (map.getSource('train-route')) {
            map.getSource('train-route').setData(data);
            return;
        }
        map.addSource('train-route', { type: 'geojson', data });
        map.addLayer({
            id: 'train-route-line',
            type: 'line',
            source: 'train-route',
            layout: { 'line-join': 'round', 'line-cap': 'round' },
            paint: {
                'line-color': '#00b4d8',
                'line-width': 3,
                'line-opacity': 0.85,
                'line-dasharray': [2, 2],
            },
        });
    }

    function initMap() {
        const r = REGIONS.india;
        mapCtrl = NaviMap3D.create({
            container: 'trainMap',
            center: [r.center[1], r.center[0]],
            zoom: r.zoom,
            minZoom: 3,
            maxZoom: 18,
            initialBasemap: 'google',
            initial3D: true,
            defaultPitch: 28,
            defaultBearing: 0,
            onStyleReady: syncTrainRouteLine,
        });
        map = mapCtrl.map;
        window.addEventListener('resize', () => map && map.resize());
        if (typeof NaviLocation !== 'undefined') {
            NaviLocation.attachMapMarker(mapCtrl, { flyZoom: 7 });
        }
    }

    function drawSegmentLine(t) {
        const fromLat = t.lastLat ?? t.lat;
        const fromLng = t.lastLng ?? t.lng;
        if (t.nextLat == null || t.nextLng == null) {
            currentRoutePoints = null;
        } else {
            currentRoutePoints = [[fromLat, fromLng], [t.nextLat, t.nextLng]];
        }
        syncTrainRouteLine();
    }

    function ensureMarker(t) {
        const key = String(t.trainNo);
        let marker = markerByNo.get(key);
        const selected = key === selectedNo;
        if (!marker) {
            const el = createTrainElement(selected);
            el.addEventListener('click', (e) => {
                e.stopPropagation();
                selectTrain(t.trainNo);
            });
            marker = new maplibregl.Marker({ element: el, anchor: 'center' })
                .setLngLat([t.lng, t.lat])
                .addTo(map);
            mapCtrl.bindHoverTip(marker, `${t.trainNo}`);
            markerByNo.set(key, marker);
        } else {
            setMarkerSelected(marker, selected);
        }
        syncDisplayTarget(key, t);
        return marker;
    }

    function renderMarkers(trains) {
        const active = new Set();
        trains.forEach((t) => {
            if (t.lat == null || t.lng == null) return;
            active.add(String(t.trainNo));
            ensureMarker(t);
        });

        markerByNo.forEach((marker, key) => {
            if (!active.has(key)) {
                marker.remove();
                markerByNo.delete(key);
                displayPos.delete(key);
            }
        });
    }

    function animateMarkers() {
        displayPos.forEach((pos, key) => {
            const marker = markerByNo.get(key);
            if (!marker) return;

            if (pos.hasSegment) {
                pos.progress = Math.min(0.9, (pos.progress || 0) + (pos.drift || 0.00035));
                const p = {
                    lastLat: pos.lastLat,
                    lastLng: pos.lastLng,
                    nextLat: pos.nextLat,
                    nextLng: pos.nextLng,
                };
                const point = posAlongSegment(p, pos.progress);
                marker.setLngLat([point.lng, point.lat]);
                return;
            }

            pos.lat += ((pos.targetLat ?? pos.lat) - pos.lat) * 0.08;
            pos.lng += ((pos.targetLng ?? pos.lng) - pos.lng) * 0.08;
            marker.setLngLat([pos.lng, pos.lat]);
        });
        animFrame = requestAnimationFrame(animateMarkers);
    }

    function selectTrain(trainNo, enrich = true) {
        selectedNo = String(trainNo);
        const t = trainsByNo.get(selectedNo);
        if (!t) return;

        currentRoutePoints = null;

        $('detailTrainNo').textContent = t.trainNo;
        $('detailTrainName').textContent = t.name || '—';

        const delayed = (t.status || '').toLowerCase().includes('delay') || (t.delayMin || 0) > 0;
        const status = delayed
            ? `<span class="status-pill gnd">${t.status || 'Delayed'}</span>`
            : `<span class="status-pill air">${t.status || 'On Time'}</span>`;

        const progressRow = t.progressPercent != null && hasSegment(t)
            ? `<div class="detail-row"><span class="label">Segment</span><span class="value">${t.progressPercent}% between stops</span></div>`
            : '';

        $('detailBody').innerHTML = `
            <div class="detail-row"><span class="label">Status</span><span class="value">${status}</span></div>
            <div class="detail-row"><span class="label">Note</span><span class="value">${t.statusNote || '—'}</span></div>
            <div class="detail-row"><span class="label">Last station</span><span class="value">${t.lastStationName || t.lastStation || '—'}</span></div>
            <div class="detail-row"><span class="label">Next</span><span class="value">${t.nextStationName || t.nextStation || '—'}</span></div>
            ${progressRow}
            <div class="detail-row"><span class="label">From</span><span class="value">${t.sourceName || t.source || '—'}</span></div>
            <div class="detail-row"><span class="label">To</span><span class="value">${t.destinationName || t.destination || '—'}</span></div>
            <div class="detail-row"><span class="label">Platform</span><span class="value">${t.platform || '—'}</span></div>
            <div class="detail-row"><span class="label">Updated</span><span class="value">${t.updated || '—'}</span></div>
            <div class="detail-row"><span class="label">Position</span><span class="value">${Number(t.lat).toFixed(3)}, ${Number(t.lng).toFixed(3)}</span></div>
            ${trainRouteActionsHtml(t)}
        `;

        $('detailPanel').classList.add('open');
        renderMarkers([...trainsByNo.values()]);
        drawSegmentLine(t);
        map.easeTo({ center: [t.lng, t.lat], duration: 500 });

        if (enrich && /^\d{4,5}$/.test(selectedNo)) {
            API.trackTrain(selectedNo)
                .then((live) => {
                    if (!live || String(live.trainNo) !== selectedNo) return;
                    trainsByNo.set(String(live.trainNo), { ...t, ...live });
                    selectTrain(live.trainNo, false);
                })
                .catch(() => {});
        }
    }

    function closeDetail() {
        selectedNo = null;
        currentRoutePoints = null;
        syncTrainRouteLine();
        $('detailPanel').classList.remove('open');
        renderMarkers([...trainsByNo.values()]);
    }

    function updateStats(trains, hubs, timeUnix) {
        $('statCount').textContent = String(trains.length);
        $('statHubs').textContent = String((hubs || []).length);
        const d = timeUnix ? new Date(timeUnix * 1000) : new Date();
        $('statUpdated').textContent = d.toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
        });
    }

    async function loadTrains() {
        if (loading) return;
        loading = true;
        setLiveStatus('warn', 'Updating…');

        const hubs = REGIONS[currentRegion]?.hubs || REGIONS.india.hubs;
        try {
            const data = await API.getLiveTrains(hubs);
            const trains = data.trains || [];
            trainsByNo = new Map(trains.map((t) => [String(t.trainNo), t]));
            renderMarkers(trains);
            updateStats(trains, data.hubs, data.time);
            setLiveStatus('ok', `Live · ${trains.length} trains`);

            if (selectedNo && trainsByNo.has(selectedNo)) {
                selectTrain(selectedNo, false);
            } else if (selectedNo) {
                closeDetail();
            }
        } catch (err) {
            console.error(err);
            setLiveStatus('err', 'Offline');
            showToast(err.message || 'Could not load live trains. Is the backend running?');
        } finally {
            loading = false;
        }
    }

    function goRegion(key) {
        currentRegion = key;
        document.querySelectorAll('.region-btn').forEach((btn) => {
            btn.classList.toggle('active', btn.dataset.region === key);
        });
        const r = REGIONS[key] || REGIONS.india;
        map.flyTo({ center: [r.center[1], r.center[0]], zoom: r.zoom, essential: true });
        loadTrains();
    }

    async function trackByNumber(q) {
        const number = String(q || '').trim();
        if (!/^\d{4,5}$/.test(number)) {
            showToast('Enter a 4–5 digit train number (e.g. 12301)');
            return;
        }
        setLiveStatus('warn', `Tracking ${number}…`);
        try {
            const live = await API.trackTrain(number);
            trainsByNo.set(String(live.trainNo), live);
            renderMarkers([...trainsByNo.values()]);
            selectTrain(String(live.trainNo), false);
            map.flyTo({ center: [live.lng, live.lat], zoom: Math.max(map.getZoom(), 7), essential: true });
            setLiveStatus('ok', `Tracked · ${live.trainNo}`);
            updateStats([...trainsByNo.values()], REGIONS[currentRegion]?.hubs?.split(',') || [], Date.now() / 1000);
        } catch (err) {
            setLiveStatus('err', 'Not found');
            showToast(err.message || `Could not track train ${number}`);
        }
    }

    function bindUI() {
        $('detailClose').addEventListener('click', closeDetail);
        $('regionBar').addEventListener('click', (e) => {
            const btn = e.target.closest('.region-btn');
            if (btn) goRegion(btn.dataset.region);
        });
        const search = $('trainSearch');
        const btn = $('trainSearchBtn');
        search.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') trackByNumber(search.value);
        });
        btn.addEventListener('click', () => trackByNumber(search.value));

        document.querySelectorAll('.np-map-btn[data-basemap]').forEach((b) => {
            b.addEventListener('click', () => {
                const style = b.dataset.basemap;
                mapCtrl?.setBasemap(style);
                document.querySelectorAll('.np-map-btn[data-basemap]').forEach((other) => {
                    other.classList.toggle('active', other.dataset.basemap === style);
                });
            });
        });

        const btn3D = $('train3DToggle');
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
        loadTrains();
        refreshTimer = setInterval(loadTrains, REFRESH_MS);
        animFrame = requestAnimationFrame(animateMarkers);
    });

    window.addEventListener('beforeunload', () => {
        if (refreshTimer) clearInterval(refreshTimer);
        if (animFrame) cancelAnimationFrame(animFrame);
    });
})();
