/**
 * Live India Train Tracking ("Where is My Train" style) — 1-min auto-updates,
 * station boards ("which station has which train"), train name/no search, and full route timeline.
 */
(function () {
    const REFRESH_SECONDS = 60;
    const REFRESH_MS = REFRESH_SECONDS * 1000;

    const REGIONS = {
        india: {
            center: [22.5, 79],
            zoom: 4.5,
            hubs: 'NDLS,JAT,ASR,UMB,AGC,LKO,CNB,PRYJ,BSB,GKP,JP,JU,BKN,UDZ,KOTA,ADI,RJT,BRC,ST,BCT,CSTM,PUNE,NGP,BPL,JBP,INDB,GWL,BSP,R,HWH,SDAH,PNBE,BBS,RNC,TATA,NJP,GHY,SC,WL,BZA,VSKP,MAS,SBC,MYS,ERS,TVC,MAO',
        },
        north: {
            center: [28.6, 77.2],
            zoom: 6,
            hubs: 'NDLS,NZM,DLI,LKO,JP,ASR,JAT,CNB,PRYJ,GKP',
        },
        west: {
            center: [20.5, 74],
            zoom: 6,
            hubs: 'CSTM,BCT,LTT,PUNE,ADI,NGP,ST,BRC',
        },
        south: {
            center: [13.0, 77.5],
            zoom: 6,
            hubs: 'SBC,YPR,MAS,SC,KCG,ERS,CBE,MYS,BZA,VSKP',
        },
        east: {
            center: [22.6, 88.4],
            zoom: 6,
            hubs: 'HWH,SDAH,PNBE,BBS,GHY,RNC,KGP,TATA',
        },
    };

    const TRAIN_SVG =
        '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">' +
        '<path d="M12 2c-4 0-8 .5-8 4v9.5C4 17.43 5.57 19 7.5 19L6 20.5v.5h2.23l2-2H14l2 2h2v-.5L16.5 19c1.93 0 3.5-1.57 3.5-3.5V6c0-3.5-3.58-4-8-4zM7.5 17c-.83 0-1.5-.67-1.5-1.5S6.67 14 7.5 14s1.5.67 1.5 1.5S8.33 17 7.5 17zm3.5-7H6V6h5v4zm2 0V6h5v4h-5zm3.5 7c-.83 0-1.5-.67-1.5-1.5s.67-1.5 1.5-1.5 1.5.67 1.5 1.5-.67 1.5-1.5 1.5z"/>' +
        '</svg>';

    let map;
    let mapCtrl = null;
    let markerByNo = new Map();
    let stationMarkers = [];
    let displayPos = new Map();
    let trainsByNo = new Map();
    let stationBoardsByCode = new Map();

    let selectedNo = null;
    let selectedStationCode = null;
    let showStationHubs = false;
    let currentRoutePoints = null;
    let currentStopsForMap = [];
    let refreshTimer = null;
    let countdownTimer = null;
    let secondsRemaining = REFRESH_SECONDS;
    let animFrame = null;
    let currentRegion = 'india';
    let currentLimit = 200;
    let loading = false;
    let trainSearchDebounce = null;
    let stationSearchDebounce = null;

    function $(id) {
        return document.getElementById(id);
    }

    function escapeHtml(text) {
        const el = document.createElement('span');
        el.textContent = text || '';
        return el.innerHTML;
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

    function resetCountdown() {
        secondsRemaining = REFRESH_SECONDS;
        const el = $('countdownLabel');
        if (el) el.textContent = `(${secondsRemaining}s)`;
    }

    function startCountdownTicker() {
        if (countdownTimer) clearInterval(countdownTimer);
        countdownTimer = setInterval(() => {
            secondsRemaining = Math.max(0, secondsRemaining - 1);
            const el = $('countdownLabel');
            if (el) el.textContent = `(${secondsRemaining}s)`;
        }, 1000);
    }

    function createTrainElement(t, selected) {
        const wrap = document.createElement('div');
        const delayed = (t.status || '').toLowerCase().includes('delay') || (t.delayMin || 0) > 0;
        const cls = [
            'train-icon',
            delayed ? 'delayed' : '',
            selected ? 'selected' : '',
        ].filter(Boolean).join(' ');
        wrap.innerHTML = `<div class="${cls}" style="cursor:pointer;">${TRAIN_SVG}</div>`;
        return wrap;
    }

    function setMarkerSelected(marker, t, selected) {
        const inner = marker.getElement()?.querySelector('.train-icon');
        if (!inner) return;
        const delayed = (t.status || '').toLowerCase().includes('delay') || (t.delayMin || 0) > 0;
        inner.classList.toggle('delayed', delayed);
        inner.classList.toggle('selected', Boolean(selected));
    }

    function stationRouteLabel(t) {
        if (t.nextStationName && t.nextStationName !== '—') return t.nextStationName;
        if (t.lastStationName && t.lastStationName !== '—') return t.lastStationName;
        if (t.nextStation && t.nextStation !== '—') return t.nextStation;
        if (t.lastStation && t.lastStation !== '—') return t.lastStation;
        return null;
    }

    function trainRouteActionsHtml(t) {
        const dest = stationRouteLabel(t);
        if (!dest) return '';
        const safeDest = dest.replace(/"/g, '&quot;');
        return `
            <div class="detail-actions">
                <button type="button" class="plan-route-btn" data-route-to="${safeDest}" data-route-service="railway" data-route-geoloc="1">
                    <i class="fa-solid fa-train"></i> Plan route to next station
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
            if (prev && prev.hasSegment && prev.lastLat === t.lastLat && prev.nextLat === t.nextLat) {
                progress = Math.max(prev.progress ?? 0, progress);
            }
            const pos = posAlongSegment(t, progress);
            displayPos.set(key, {
                lat: pos.lat,
                lng: pos.lng,
                progress,
                drift: 0.00025,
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

        const lineData = currentRoutePoints
            ? mapCtrl.toGeoJsonLine(currentRoutePoints)
            : { type: 'FeatureCollection', features: [] };

        if (map.getSource('train-route')) {
            map.getSource('train-route').setData(lineData);
        } else {
            map.addSource('train-route', { type: 'geojson', data: lineData });
            map.addLayer({
                id: 'train-route-line',
                type: 'line',
                source: 'train-route',
                layout: { 'line-join': 'round', 'line-cap': 'round' },
                paint: {
                    'line-color': '#00b4d8',
                    'line-width': 3.5,
                    'line-opacity': 0.9,
                    'line-dasharray': [2, 1.5],
                },
            });
        }

        const stopFeatures = (currentStopsForMap || [])
            .filter((s) => s.lat != null && s.lng != null)
            .map((s) => ({
                type: 'Feature',
                properties: {
                    code: s.code,
                    name: s.name,
                    color: s.isCurrent ? '#00b4d8' : s.passed ? '#36d636' : s.isNext ? '#ff6a00' : '#94a3b8',
                },
                geometry: { type: 'Point', coordinates: [s.lng, s.lat] },
            }));
        const stopsGeo = { type: 'FeatureCollection', features: stopFeatures };

        if (map.getSource('train-route-stops')) {
            map.getSource('train-route-stops').setData(stopsGeo);
        } else {
            map.addSource('train-route-stops', { type: 'geojson', data: stopsGeo });
            map.addLayer({
                id: 'train-route-stops-circle',
                type: 'circle',
                source: 'train-route-stops',
                paint: {
                    'circle-radius': 4.5,
                    'circle-color': ['get', 'color'],
                    'circle-stroke-width': 1.5,
                    'circle-stroke-color': '#ffffff',
                },
            });
        }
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

    function drawTrainRouteOnMap(t) {
        if (Array.isArray(t.routePolyline) && t.routePolyline.length > 1) {
            currentRoutePoints = t.routePolyline;
        } else if (t.nextLat != null && t.nextLng != null) {
            currentRoutePoints = [[t.lastLat ?? t.lat, t.lastLng ?? t.lng], [t.nextLat, t.nextLng]];
        } else {
            currentRoutePoints = null;
        }
        currentStopsForMap = Array.isArray(t.routeStations) ? t.routeStations : [];
        syncTrainRouteLine();
    }

    function ensureMarker(t) {
        const key = String(t.trainNo);
        let marker = markerByNo.get(key);
        const selected = key === selectedNo;
        if (!marker) {
            const el = createTrainElement(t, selected);
            el.addEventListener('click', (e) => {
                e.stopPropagation();
                selectTrain(t.trainNo);
            });
            marker = new maplibregl.Marker({ element: el, anchor: 'center' })
                .setLngLat([t.lng, t.lat])
                .addTo(map);
            const spdTip = t.speedKmh ? ` · ${t.speedKmh} km/h` : '';
            const tip = t.nextStation && t.nextStation !== '—'
                ? `${t.trainNo} · ${t.name || 'Train'}${spdTip} (${t.lastStation} → ${t.nextStation} · ${t.status || 'On Time'})`
                : `${t.trainNo} · ${t.name || 'Train'}${spdTip} (${t.status || 'On Time'})`;
            mapCtrl.bindHoverTip(marker, tip);
            markerByNo.set(key, marker);
        } else {
            setMarkerSelected(marker, t, selected);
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

    function renderStationHubMarkers(boards) {
        stationMarkers.forEach((m) => m.remove());
        stationMarkers = [];
        if (!map || !showStationHubs) return;

        (boards || []).forEach((sb) => {
            if (sb.lat == null || sb.lng == null) return;
            const el = document.createElement('div');
            const isSel = selectedStationCode === sb.code;
            el.innerHTML = `<div class="station-pin ${isSel ? 'selected' : ''}"><span>${escapeHtml(sb.code)}</span><span class="stn-count">${sb.trainCount || 0}</span></div>`;
            el.addEventListener('click', (e) => {
                e.stopPropagation();
                openStationBoard(sb.code, sb.name, sb.lat, sb.lng);
            });
            const m = new maplibregl.Marker({ element: el, anchor: 'bottom' })
                .setLngLat([sb.lng, sb.lat])
                .addTo(map);
            mapCtrl.bindHoverTip(m, `${sb.name} (${sb.code}) · ${sb.trainCount} trains`);
            stationMarkers.push(m);
        });
    }

    function animateMarkers() {
        displayPos.forEach((pos, key) => {
            const marker = markerByNo.get(key);
            if (!marker) return;

            if (pos.hasSegment) {
                pos.progress = Math.min(0.9, (pos.progress || 0) + (pos.drift || 0.00025));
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

    function renderWimtTimelineHtml(stops) {
        if (!Array.isArray(stops) || !stops.length) {
            return '<div style="margin-top:12px;color:#9ca3af;font-size:12px;">Click again or wait 1 min for full station-by-station schedule.</div>';
        }

        const rows = stops.map((s, idx) => {
            const cls = s.isCurrent ? 'current' : s.passed ? 'passed' : s.isNext ? 'next' : '';
            const arrTxt = s.eta && s.eta !== '—' ? s.eta : (s.sta || '—');
            const depTxt = s.etd && s.etd !== '—' ? s.etd : (s.std || '—');
            const pfBadge = s.platform && s.platform !== '—' ? `PF ${escapeHtml(s.platform)}` : '';
            const badge = s.isCurrent
                ? '<span style="color:#00b4d8;font-weight:700;">● HERE NOW</span>'
                : s.isNext
                  ? '<span style="color:#ff6a00;font-weight:700;">→ NEXT</span>'
                  : '';
            return `
                <div class="wimt-stop ${cls}" data-stop-idx="${idx}">
                    <span class="wimt-dot"></span>
                    <div style="display:flex;justify-content:space-between;gap:6px;align-items:center;">
                        <strong>${escapeHtml(s.name)} <span style="color:#9ca3af;font-weight:400;">(${escapeHtml(s.code)})</span></strong>
                        ${badge}
                    </div>
                    <div style="color:#9ca3af;font-size:11px;margin-top:2px;display:flex;justify-content:space-between;">
                        <span>Arr ${escapeHtml(arrTxt)} · Dep ${escapeHtml(depTxt)}</span>
                        <span>${pfBadge}${s.distanceKm ? ` · ${s.distanceKm} km` : ''}</span>
                    </div>
                </div>
            `;
        }).join('');

        return `
            <div class="wimt-timeline">
                <div style="font-size:12px;font-weight:700;color:#ff6a00;margin-bottom:8px;">
                    <i class="fa-solid fa-route"></i> Where is My Train — Route Stops (${stops.length})
                </div>
                ${rows}
            </div>
        `;
    }

    function selectTrain(trainNo, enrich = true) {
        selectedStationCode = null;
        selectedNo = String(trainNo);
        const t = trainsByNo.get(selectedNo);
        if (!t) return;

        $('detailTrainNo').textContent = `${t.trainNo}`;
        $('detailTrainName').textContent = t.name || 'Live Train';

        const delayed = (t.status || '').toLowerCase().includes('delay') || (t.delayMin || 0) > 0;
        const status = delayed
            ? `<span class="status-pill gnd">${escapeHtml(t.status || 'Delayed')}</span>`
            : `<span class="status-pill air">${escapeHtml(t.status || 'On Time')}</span>`;

        const pct = t.progressPercent != null && hasSegment(t) ? t.progressPercent : 45;
        const lastStn = `${t.lastStationName || t.lastStation || '—'} (${t.lastStation || '—'})`;
        const nextStn = `${t.nextStationName || t.nextStation || '—'} (${t.nextStation || '—'})`;

        const spdTxt = t.speedKmh ? `${t.speedKmh} km/h` : 'Halted / Station';
        const hdgTxt = t.heading != null ? `${t.heading}°` : '—';

        $('detailBody').innerHTML = `
            <div class="wimt-banner">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
                    <strong style="color:#00b4d8;"><i class="fa-solid fa-location-dot"></i> Current Position</strong>
                    ${status}
                </div>
                <div style="font-size:12px;color:#e5e7eb;margin-bottom:4px;">${escapeHtml(t.statusNote || 'At / near station')}</div>
                <div style="display:flex;justify-content:space-between;font-size:11px;color:#9ca3af;">
                    <span>Last: <strong style="color:#36d636;">${escapeHtml(t.lastStation || '—')}</strong></span>
                    <span>Speed: <strong style="color:#fbbf24;">${escapeHtml(spdTxt)}</strong></span>
                    <span>Next: <strong style="color:#ff6a00;">${escapeHtml(t.nextStation || '—')}</strong></span>
                </div>
                <div class="wimt-progress-bar"><div class="wimt-progress-fill" style="width:${pct}%"></div></div>
            </div>
            <div class="detail-row"><span class="label">Speed</span><span class="value">${escapeHtml(spdTxt)}</span></div>
            <div class="detail-row"><span class="label">Heading</span><span class="value">${escapeHtml(hdgTxt)}</span></div>
            <div class="detail-row"><span class="label">Last station</span><span class="value">${escapeHtml(lastStn)}</span></div>
            <div class="detail-row"><span class="label">Next station</span><span class="value">${escapeHtml(nextStn)}</span></div>
            <div class="detail-row"><span class="label">Route</span><span class="value">${escapeHtml(t.sourceName || t.source || '—')} → ${escapeHtml(t.destinationName || t.destination || '—')}</span></div>
            <div class="detail-row"><span class="label">Platform</span><span class="value">${escapeHtml(t.platform || '—')}</span></div>
            <div class="detail-row"><span class="label">Last update</span><span class="value">${escapeHtml(t.updated || 'Live (1 min)')}</span></div>
            ${trainRouteActionsHtml(t)}
            ${renderWimtTimelineHtml(t.routeStations)}
        `;

        $('detailBody').querySelectorAll('.wimt-stop[data-stop-idx]').forEach((row) => {
            row.addEventListener('click', () => {
                const stop = t.routeStations?.[Number(row.dataset.stopIdx)];
                if (stop?.lat != null && stop?.lng != null) {
                    map.flyTo({ center: [stop.lng, stop.lat], zoom: 11, essential: true });
                }
            });
        });

        $('detailPanel').classList.add('open');
        renderMarkers([...trainsByNo.values()]);
        renderStationHubMarkers([...stationBoardsByCode.values()]);
        drawTrainRouteOnMap(t);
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

    async function openStationBoard(code, nameHint = '', lat = null, lng = null) {
        selectedNo = null;
        selectedStationCode = String(code || '').trim().toUpperCase();
        if (!selectedStationCode) return;

        currentRoutePoints = null;
        currentStopsForMap = [];
        syncTrainRouteLine();

        $('detailTrainNo').textContent = selectedStationCode;
        $('detailTrainName').textContent = nameHint || 'Loading live station board…';
        $('detailBody').innerHTML = '<div style="padding:16px 0;color:#9ca3af;font-size:12px;"><i class="fa-solid fa-spinner fa-spin"></i> Checking which trains are at this station…</div>';
        $('detailPanel').classList.add('open');
        renderStationHubMarkers([...stationBoardsByCode.values()]);

        if (lat != null && lng != null) {
            map.flyTo({ center: [lng, lat], zoom: Math.max(map.getZoom(), 8), essential: true });
        }

        try {
            const data = await API.getRailwayStationTrains(selectedStationCode, 4);
            const stMeta = data.station;
            const stName = stMeta?.name || nameHint || selectedStationCode;
            if (stMeta?.lat != null && stMeta?.lng != null && lat == null) {
                map.flyTo({ center: [stMeta.lng, stMeta.lat], zoom: Math.max(map.getZoom(), 8), essential: true });
            }

            const trains = data.trains || [];
            $('detailTrainName').textContent = `${stName} · ${trains.length} trains in next ${data.hours || 4}h`;

            if (!trains.length) {
                $('detailBody').innerHTML = '<div style="padding:16px 0;color:#9ca3af;font-size:12px;">No live trains reported at this station in the current 4-hour window.</div>';
                return;
            }

            $('detailBody').innerHTML = `
                <div style="font-size:11px;color:#38bdf8;margin-bottom:10px;">
                    <i class="fa-solid fa-circle-info"></i> Click any train below to track where it is right now
                </div>
                ${trains.map((tr) => {
                    const isDelayed = (tr.status || '').toLowerCase().includes('delay');
                    const badgeCls = isDelayed ? 'gnd' : 'air';
                    return `
                        <div class="station-train-card" data-train-no="${escapeHtml(tr.trainNo)}">
                            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:3px;">
                                <strong style="color:#ff6a00;">${escapeHtml(tr.trainNo)} · ${escapeHtml(tr.name)}</strong>
                                <span class="status-pill ${badgeCls}" style="padding:2px 7px;font-size:10px;">${escapeHtml(tr.status || 'On Time')}</span>
                            </div>
                            <div style="color:#d1d5db;font-size:11px;">${escapeHtml(tr.source || '—')} → ${escapeHtml(tr.destination || '—')}</div>
                            <div style="color:#9ca3af;font-size:11px;margin-top:3px;display:flex;justify-content:space-between;">
                                <span>Arr ${escapeHtml(tr.arr || '—')} · Dep ${escapeHtml(tr.dep || '—')}</span>
                                <span>PF ${escapeHtml(tr.platform || '—')}</span>
                            </div>
                        </div>
                    `;
                }).join('')}
            `;

            $('detailBody').querySelectorAll('.station-train-card[data-train-no]').forEach((card) => {
                card.addEventListener('click', () => {
                    trackByNumber(card.dataset.trainNo);
                });
            });
        } catch (err) {
            $('detailBody').innerHTML = `<div style="padding:16px 0;color:#fca5a5;font-size:12px;">Could not load station trains: ${escapeHtml(err.message)}</div>`;
        }
    }

    function closeDetail() {
        selectedNo = null;
        selectedStationCode = null;
        currentRoutePoints = null;
        currentStopsForMap = [];
        syncTrainRouteLine();
        $('detailPanel').classList.remove('open');
        renderMarkers([...trainsByNo.values()]);
        renderStationHubMarkers([...stationBoardsByCode.values()]);
    }

    function updateStats(trains, _hubs, timeUnix) {
        const onTime = trains.filter((t) => !(t.status || '').toLowerCase().includes('delay') && (t.delayMin || 0) === 0).length;
        $('statCount').textContent = String(trains.length);
        const onTimeEl = $('statOnTime');
        if (onTimeEl) onTimeEl.textContent = String(onTime);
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
            const data = await API.getLiveTrains(hubs, currentLimit, true);
            const trains = data.trains || [];
            trainsByNo = new Map(trains.map((t) => [String(t.trainNo), t]));
            stationBoardsByCode = new Map((data.stationBoards || []).map((sb) => [sb.code, sb]));

            renderMarkers(trains);
            renderStationHubMarkers(data.stationBoards || []);
            updateStats(trains, data.hubs, data.time);
            setLiveStatus('ok', `Live · NTES · ${trains.length}`);
            resetCountdown();

            if (selectedNo && /^\d{4,5}$/.test(selectedNo)) {
                API.trackTrain(selectedNo)
                    .then((live) => {
                        if (!live || String(live.trainNo) !== selectedNo) return;
                        trainsByNo.set(String(live.trainNo), live);
                        selectTrain(live.trainNo, false);
                    })
                    .catch(() => {});
            } else if (selectedStationCode) {
                openStationBoard(selectedStationCode);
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
        document.querySelectorAll('.region-btn[data-region]').forEach((btn) => {
            btn.classList.toggle('active', btn.dataset.region === key);
        });
        const r = REGIONS[key] || REGIONS.india;
        map.flyTo({ center: [r.center[1], r.center[0]], zoom: r.zoom, essential: true });
        loadTrains();
    }

    async function trackByNumber(q) {
        const raw = String(q || '').trim();
        const digitsMatch = raw.match(/\b(\d{4,5})\b/);
        if (!digitsMatch) {
            await runTrainAutocomplete(raw, true);
            return;
        }
        const number = digitsMatch[1];
        $('trainDropdown')?.classList.remove('open');
        setLiveStatus('warn', `Tracking ${number}…`);
        try {
            const live = await API.trackTrain(number);
            trainsByNo.set(String(live.trainNo), live);
            renderMarkers([...trainsByNo.values()]);
            selectTrain(String(live.trainNo), false);
            map.flyTo({ center: [live.lng, live.lat], zoom: Math.max(map.getZoom(), 6.8), essential: true });
            setLiveStatus('ok', `Tracked · ${live.trainNo}`);
            updateStats([...trainsByNo.values()], [...stationBoardsByCode.keys()], Date.now() / 1000);
        } catch (err) {
            setLiveStatus('err', 'Not found');
            showToast(err.message || `Could not track train ${number}`);
        }
    }

    async function runTrainAutocomplete(query, autoPickFirst = false) {
        const dd = $('trainDropdown');
        if (!dd) return;
        const q = (query || '').trim();
        if (q.length < 2) {
            dd.classList.remove('open');
            return;
        }
        try {
            const res = await API.searchTrains(q);
            const list = res.trains || [];
            if (autoPickFirst && list.length) {
                trackByNumber(list[0].trainNo);
                return;
            }
            if (!list.length) {
                dd.innerHTML = '<div class="search-opt"><small>No matching train found. Try 4–5 digit train no.</small></div>';
                dd.classList.add('open');
                return;
            }
            dd.innerHTML = list.map((tr) => `
                <div class="search-opt" data-tno="${escapeHtml(tr.trainNo)}">
                    <strong>${escapeHtml(tr.trainNo)}</strong> · ${escapeHtml(tr.name)}
                    <small>${escapeHtml(tr.source)} → ${escapeHtml(tr.destination)}</small>
                </div>
            `).join('');
            dd.classList.add('open');
            dd.querySelectorAll('.search-opt[data-tno]').forEach((opt) => {
                opt.addEventListener('click', () => {
                    $('trainSearch').value = opt.dataset.tno;
                    dd.classList.remove('open');
                    trackByNumber(opt.dataset.tno);
                });
            });
        } catch (_) {
            if (autoPickFirst) showToast('Enter a 4–5 digit train number (e.g. 12301)');
        }
    }

    async function runStationAutocomplete(query, autoOpenFirst = false) {
        const dd = $('stationDropdown');
        if (!dd) return;
        const q = (query || '').trim();
        if (q.length < 2) {
            dd.classList.remove('open');
            return;
        }
        try {
            const res = await API.searchRailwayStations(q, 12);
            const list = res.stations || [];
            if (autoOpenFirst && list.length) {
                dd.classList.remove('open');
                openStationBoard(list[0].code, list[0].name, list[0].lat, list[0].lng);
                return;
            }
            if (!list.length) {
                dd.innerHTML = '<div class="search-opt"><small>No matching station found.</small></div>';
                dd.classList.add('open');
                return;
            }
            dd.innerHTML = list.map((st) => `
                <div class="search-opt" data-scode="${escapeHtml(st.code)}" data-sname="${escapeHtml(st.name)}" data-slat="${st.lat ?? ''}" data-slng="${st.lng ?? ''}">
                    <strong>${escapeHtml(st.code)}</strong> · ${escapeHtml(st.name)}
                    <small>${escapeHtml(st.city || '')}${st.state ? `, ${escapeHtml(st.state)}` : ''}</small>
                </div>
            `).join('');
            dd.classList.add('open');
            dd.querySelectorAll('.search-opt[data-scode]').forEach((opt) => {
                opt.addEventListener('click', () => {
                    $('stationSearch').value = `${opt.dataset.scode} - ${opt.dataset.sname}`;
                    dd.classList.remove('open');
                    const slat = opt.dataset.slat ? parseFloat(opt.dataset.slat) : null;
                    const slng = opt.dataset.slng ? parseFloat(opt.dataset.slng) : null;
                    openStationBoard(opt.dataset.scode, opt.dataset.sname, slat, slng);
                });
            });
        } catch (err) {
            showToast(err.message || 'Station search failed');
        }
    }

    function bindUI() {
        $('detailClose').addEventListener('click', closeDetail);
        $('regionBar').addEventListener('click', (e) => {
            const stnBtn = e.target.closest('#toggleStationsBtn');
            if (stnBtn) {
                showStationHubs = !showStationHubs;
                stnBtn.classList.toggle('active', showStationHubs);
                renderStationHubMarkers([...stationBoardsByCode.values()]);
                return;
            }
            const limitBtn = e.target.closest('.train-limit-btn');
            if (limitBtn) {
                currentLimit = parseInt(limitBtn.dataset.limit || '200', 10) || 200;
                document.querySelectorAll('.train-limit-btn').forEach((b) => {
                    b.classList.toggle('active', b === limitBtn);
                });
                loadTrains();
                return;
            }
            const btn = e.target.closest('.region-btn[data-region]');
            if (btn) goRegion(btn.dataset.region);
        });

        const trainInput = $('trainSearch');
        trainInput.addEventListener('input', () => {
            clearTimeout(trainSearchDebounce);
            trainSearchDebounce = setTimeout(() => runTrainAutocomplete(trainInput.value, false), 320);
        });
        trainInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') trackByNumber(trainInput.value);
        });
        $('trainSearchBtn').addEventListener('click', () => trackByNumber(trainInput.value));

        const stnInput = $('stationSearch');
        stnInput.addEventListener('input', () => {
            clearTimeout(stationSearchDebounce);
            stationSearchDebounce = setTimeout(() => runStationAutocomplete(stnInput.value, false), 260);
        });
        stnInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') runStationAutocomplete(stnInput.value, true);
        });
        $('stationSearchBtn').addEventListener('click', () => runStationAutocomplete(stnInput.value, true));

        $('refreshTrainsBtn')?.addEventListener('click', () => {
            resetCountdown();
            loadTrains();
        });

        document.addEventListener('click', (e) => {
            if (!e.target.closest('.search-wrap')) {
                $('trainDropdown')?.classList.remove('open');
                $('stationDropdown')?.classList.remove('open');
            }
        });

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
        startCountdownTicker();
        loadTrains();
        refreshTimer = setInterval(loadTrains, REFRESH_MS);
        animFrame = requestAnimationFrame(animateMarkers);
    });

    window.addEventListener('beforeunload', () => {
        if (refreshTimer) clearInterval(refreshTimer);
        if (countdownTimer) clearInterval(countdownTimer);
        if (animFrame) cancelAnimationFrame(animFrame);
    });
})();
