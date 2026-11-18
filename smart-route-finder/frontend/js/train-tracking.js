/**
 * Live Train Tracking — India map via NTES station boards + train number track
 */
(function () {
    const REFRESH_MS = 60000;
    const REGIONS = {
        india: {
            center: [22.5, 79],
            zoom: 5,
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
    let markersLayer;
    let markerByNo = new Map();
    let displayPos = new Map();
    let trainsByNo = new Map();
    let selectedNo = null;
    let routeLine = null;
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

    function trainIcon(selected) {
        const cls = selected ? 'train-icon selected' : 'train-icon';
        return L.divIcon({
            className: '',
            html: `<div class="${cls}">${TRAIN_SVG}</div>`,
            iconSize: [30, 30],
            iconAnchor: [15, 15],
        });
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

    function initMap() {
        const r = REGIONS.india;
        map = L.map('trainMap', {
            zoomControl: true,
            worldCopyJump: false,
            minZoom: 4,
            maxZoom: 12,
        }).setView(r.center, r.zoom);

        L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
            attribution: '&copy; OpenStreetMap &copy; CARTO · Live status: NTES / Indian Railways',
            subdomains: 'abcd',
            maxZoom: 19,
        }).addTo(map);

        markersLayer = L.layerGroup().addTo(map);
    }

    function drawSegmentLine(t) {
        if (routeLine) {
            map.removeLayer(routeLine);
            routeLine = null;
        }
        const fromLat = t.lastLat ?? t.lat;
        const fromLng = t.lastLng ?? t.lng;
        if (t.nextLat == null || t.nextLng == null) return;
        routeLine = L.polyline(
            [[fromLat, fromLng], [t.nextLat, t.nextLng]],
            { color: '#00b4d8', weight: 3, opacity: 0.75, dashArray: '6, 8' }
        ).addTo(map);
    }

    function ensureMarker(t) {
        const key = String(t.trainNo);
        let marker = markerByNo.get(key);
        const selected = key === selectedNo;
        if (!marker) {
            marker = L.marker([t.lat, t.lng], {
                icon: trainIcon(selected),
                title: `${t.trainNo} ${t.name || ''}`.trim(),
            });
            marker.bindTooltip(`${t.trainNo}`, {
                permanent: false,
                direction: 'top',
                offset: [0, -12],
                className: 'train-tip',
            });
            marker.on('click', () => selectTrain(t.trainNo));
            marker.addTo(markersLayer);
            markerByNo.set(key, marker);
        } else {
            marker.setIcon(trainIcon(selected));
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
                markersLayer.removeLayer(marker);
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
                marker.setLatLng([point.lat, point.lng]);
                return;
            }

            pos.lat += ((pos.targetLat ?? pos.lat) - pos.lat) * 0.08;
            pos.lng += ((pos.targetLng ?? pos.lng) - pos.lng) * 0.08;
            marker.setLatLng([pos.lat, pos.lng]);
        });
        animFrame = requestAnimationFrame(animateMarkers);
    }

    function selectTrain(trainNo, enrich = true) {
        selectedNo = String(trainNo);
        const t = trainsByNo.get(selectedNo);
        if (!t) return;

        if (routeLine) {
            map.removeLayer(routeLine);
            routeLine = null;
        }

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
        map.panTo([t.lat, t.lng], { animate: true });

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
        if (routeLine) {
            map.removeLayer(routeLine);
            routeLine = null;
        }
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
        map.setView(r.center, r.zoom);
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
            map.setView([live.lat, live.lng], Math.max(map.getZoom(), 7));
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
