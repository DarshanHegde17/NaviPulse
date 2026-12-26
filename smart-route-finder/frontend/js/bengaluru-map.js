/**
 * Bengaluru Smart Map — Integrated from Ben_Smart (EV Stations, Petrol Pumps, GPS & Routing)
 * Powered by NaviMap3D (Google Map, Google Hybrid, 3D Vector Map, Satellite + 2D/3D toggle).
 */
(function () {
    const BENGALURU_CENTER = [12.9716, 77.5946];
    const BENGALURU_RING = [
        [77.5400, 13.0600],
        [77.5900, 13.0800],
        [77.6600, 13.0500],
        [77.7200, 12.9900],
        [77.7300, 12.9400],
        [77.6800, 12.8700],
        [77.6000, 12.8500],
        [77.5200, 12.8900],
        [77.5000, 12.9400],
        [77.5100, 13.0100],
        [77.5400, 13.0600],
    ];

    const BRANDS = [
        { id: 'all', label: 'All Brands', color: '#fbbf24' },
        { id: 'Indian Oil', label: 'Indian Oil', color: '#ea580c' },
        { id: 'Hindustan Petroleum (HP)', label: 'HP', color: '#3b82f6' },
        { id: 'Bharat Petroleum (BPCL)', label: 'BPCL', color: '#eab308' },
        { id: 'Shell', label: 'Shell', color: '#ef4444' },
        { id: 'Jio-bp', label: 'Jio-bp', color: '#0284c7' },
        { id: 'Nayara Energy', label: 'Nayara', color: '#0d9488' },
    ];

    let map = null;
    let mapCtrl = null;
    let allStations = [];
    let stationMarkers = [];
    let userMarker = null;
    let activeCategory = 'all';
    let petrolBrandFilter = 'all';
    let searchQuery = '';
    let selectedStation = null;

    let userLocation = {
        lat: BENGALURU_CENTER[0],
        lng: BENGALURU_CENTER[1],
        name: 'Central Bengaluru',
        isGPS: false,
    };

    function $(id) {
        return document.getElementById(id);
    }

    function haversineKm(lat1, lng1, lat2, lng2) {
        const R = 6371;
        const toRad = (d) => (d * Math.PI) / 180;
        const dLat = toRad(lat2 - lat1);
        const dLng = toRad(lng2 - lng1);
        const a =
            Math.sin(dLat / 2) ** 2 +
            Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
        return Number((R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))).toFixed(2));
    }

    function escapeHtml(str) {
        const el = document.createElement('span');
        el.textContent = str || '';
        return el.innerHTML;
    }

    function syncBoundaryRing() {
        if (!map || !mapCtrl?.isLoaded()) return;

        const ringGeoJson = {
            type: 'Feature',
            properties: {},
            geometry: {
                type: 'Polygon',
                coordinates: [BENGALURU_RING],
            },
        };

        if (!map.getSource('bengaluru-ring')) {
            map.addSource('bengaluru-ring', { type: 'geojson', data: ringGeoJson });
            map.addLayer({
                id: 'bengaluru-ring-fill',
                type: 'fill',
                source: 'bengaluru-ring',
                paint: {
                    'fill-color': '#f59e0b',
                    'fill-opacity': 0.04,
                },
            });
            map.addLayer({
                id: 'bengaluru-ring-line',
                type: 'line',
                source: 'bengaluru-ring',
                paint: {
                    'line-color': '#dc2626',
                    'line-width': 2.2,
                    'line-opacity': 0.78,
                    'line-dasharray': [4, 4],
                },
            });
        }
    }

    function getFilteredStations() {
        const q = searchQuery.trim().toLowerCase();
        return allStations.filter((fac) => {
            if (!Number.isFinite(fac.lat) || !Number.isFinite(fac.lng)) return false;

            if (activeCategory !== 'all' && fac.type !== activeCategory) return false;

            if (activeCategory === 'petrol' && petrolBrandFilter !== 'all') {
                const brand = fac.brand || fac.details?.brand || '';
                if (brand !== petrolBrandFilter) return false;
            }

            if (q) {
                const hay = [
                    fac.name,
                    fac.area,
                    fac.address,
                    fac.brand,
                    fac.details?.operator,
                    fac.details?.brand,
                ]
                    .filter(Boolean)
                    .join(' ')
                    .toLowerCase();
                if (!hay.includes(q)) return false;
            }
            return true;
        });
    }

    function renderBrandBar() {
        const bar = $('petrolBrandBar');
        if (!bar) return;

        bar.classList.toggle('visible', activeCategory === 'petrol');
        if (activeCategory !== 'petrol') return;

        const petrols = allStations.filter((s) => s.type === 'petrol');
        const labelHtml =
            '<span style="font-size:11px;font-weight:700;color:#9ca3af;margin-right:4px;"><i class="fa-solid fa-filter"></i> Brand:</span>';

        const buttonsHtml = BRANDS.map((b) => {
            const count =
                b.id === 'all'
                    ? petrols.length
                    : petrols.filter((s) => (s.brand || s.details?.brand) === b.id).length;
            const activeCls = petrolBrandFilter === b.id ? 'active' : '';
            return `<button type="button" class="brand-btn ${activeCls}" data-brand="${escapeHtml(b.id)}">
                <span style="color:${b.color}">${escapeHtml(b.label)} (${count})</span>
            </button>`;
        }).join('');

        bar.innerHTML = labelHtml + buttonsHtml;
        bar.querySelectorAll('.brand-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                petrolBrandFilter = btn.dataset.brand;
                renderBrandBar();
                renderMarkers();
            });
        });
    }

    function createStationElement(fac) {
        const isPetrol = fac.type === 'petrol';
        const markerColor =
            isPetrol && (fac.brandColor || fac.details?.brandColor)
                ? fac.brandColor || fac.details.brandColor
                : isPetrol
                  ? '#ef4444'
                  : '#f59e0b';
        const icon = isPetrol ? '⛽' : '⚡';

        const wrap = document.createElement('div');
        wrap.innerHTML = `
            <div style="
                background: radial-gradient(circle, ${markerColor} 35%, #111 100%);
                border: 2px solid #ffffff;
                box-shadow: 0 0 12px ${markerColor}, 0 2px 6px rgba(0,0,0,0.8);
                width: 30px; height: 30px; border-radius: 50%;
                display: flex; align-items: center; justify-content: center;
                font-size: 13px; cursor: pointer;
            ">${icon}</div>
        `;
        return wrap;
    }

    function buildStationPopupHtml(fac, distKm, estMins) {
        const isPetrol = fac.type === 'petrol';
        const markerColor =
            isPetrol && (fac.brandColor || fac.details?.brandColor)
                ? fac.brandColor || fac.details.brandColor
                : isPetrol
                  ? '#ef4444'
                  : '#f59e0b';
        const brandLabel = isPetrol
            ? fac.brand || fac.details?.brand || 'Petrol Pump'
            : 'EV Station';
        const operatorLine =
            fac.details?.operator || (isPetrol && (fac.brand || fac.details?.brand))
                ? `<div style="font-size:11px;color:#f59e0b;font-weight:600;margin-bottom:4px;">
                        ${isPetrol ? '⛽' : '⚡'} ${escapeHtml(fac.details?.operator || fac.brand || fac.details?.brand)}
                        ${fac.details?.chargerType ? ' • ' + escapeHtml(fac.details.chargerType) : ''}
                   </div>`
                : '';

        const fuelLine = isPetrol
            ? `<div style="font-size:11px;color:#9ca3af;margin-bottom:6px;display:flex;justify-content:space-between;align-items:center;">
                    <span>Petrol ₹${fac.pricePetrol || fac.details?.pricePetrol || '—'} · Diesel ₹${fac.priceDiesel || fac.details?.priceDiesel || '—'}</span>
                    ${fac.hasCNG || fac.details?.hasCNG ? '<span style="font-size:9px;font-weight:800;background:rgba(16,185,129,0.2);color:#34d399;padding:1px 5px;border-radius:4px;">CNG</span>' : ''}
               </div>`
            : '';

        const googleUrl = `https://www.google.com/maps/dir/?api=1&origin=${userLocation.lat},${userLocation.lng}&destination=${fac.lat},${fac.lng}&travelmode=driving`;

        return `
            <div style="min-width:235px;">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px;">
                    <span style="font-size:10px;font-weight:800;text-transform:uppercase;padding:2px 7px;border-radius:999px;background:${markerColor}25;color:${markerColor};border:1px solid ${markerColor}55;">
                        ${escapeHtml(brandLabel)}
                    </span>
                    <span style="font-size:11px;color:#fbbf24;font-weight:700;">★ ${fac.rating || 4.7}</span>
                </div>
                <div style="font-weight:800;font-size:13px;margin-bottom:3px;">${escapeHtml(fac.name)}</div>
                ${operatorLine}
                ${fuelLine}
                <div style="font-size:11px;color:#9ca3af;margin-bottom:8px;">${escapeHtml(fac.address || fac.area || 'Bengaluru')}</div>
                <div style="display:flex;justify-content:space-between;background:rgba(0,0,0,0.35);padding:6px 8px;border-radius:8px;margin-bottom:8px;font-size:11px;">
                    <span>Distance: <strong style="color:#38bdf8;">${distKm} km</strong></span>
                    <span>Drive: <strong style="color:#34d399;">~${estMins} min</strong></span>
                </div>
                <div style="display:flex;gap:6px;">
                    <button type="button" onclick="window.__benRouteNaviPulse(${fac.lat}, ${fac.lng}, '${escapeHtml(fac.name).replace(/'/g, "\\'")}')"
                        style="flex:1;background:linear-gradient(135deg,#dc2626,#ff6a00);color:#fff;border:none;border-radius:8px;padding:7px 8px;font-size:11px;font-weight:700;cursor:pointer;">
                        🧭 Route Here
                    </button>
                    <a href="${googleUrl}" target="_blank" rel="noopener"
                        style="background:#1f2937;color:#fff;border:1px solid #374151;border-radius:8px;padding:7px 9px;font-size:11px;font-weight:700;text-decoration:none;">
                        GMaps
                    </a>
                </div>
            </div>
        `;
    }

    function selectStation(fac, distKm, estMins) {
        selectedStation = { ...fac, distKm, estMins };
        $('selName').textContent = fac.name;
        $('selMeta').textContent = `${distKm} km · ~${estMins} mins · ${fac.area || 'Bengaluru'}`;
        $('selectedStationBar').classList.add('open');
    }

    window.__benRouteNaviPulse = function (lat, lng, name) {
        const from = `${userLocation.lat.toFixed(5)}, ${userLocation.lng.toFixed(5)}`;
        const to = `${lat}, ${lng}`;
        if (typeof NaviRouteLinks !== 'undefined') {
            NaviRouteLinks.planRoute({ from, to, service: 'bengaluru-smart', autoSearch: true });
        } else {
            const qs = new URLSearchParams({ from, to, search: '1' });
            window.location.href = `dashboard.html?${qs}`;
        }
    };

    function clearStationMarkers() {
        stationMarkers.forEach((m) => m.remove());
        stationMarkers = [];
    }

    function renderMarkers() {
        if (!map) return;
        clearStationMarkers();

        const visible = getFilteredStations();
        $('statVisibleCount').textContent = String(visible.length);

        visible.forEach((fac) => {
            const distKm = haversineKm(userLocation.lat, userLocation.lng, fac.lat, fac.lng);
            const estMins = Math.max(3, Math.round((distKm / 22) * 60));

            const el = createStationElement(fac);
            el.addEventListener('click', () => selectStation(fac, distKm, estMins));

            const popup = new maplibregl.Popup({ offset: 18, maxWidth: '280px' }).setHTML(
                buildStationPopupHtml(fac, distKm, estMins)
            );

            const marker = new maplibregl.Marker({ element: el, anchor: 'center' })
                .setLngLat([fac.lng, fac.lat])
                .setPopup(popup)
                .addTo(map);

            mapCtrl.bindHoverTip(marker, `${fac.name} (${distKm} km)`);
            stationMarkers.push(marker);
        });
    }

    function renderUserMarker() {
        if (!map) return;
        if (userMarker) userMarker.remove();

        const el = document.createElement('div');
        el.innerHTML = `
            <div style="position:relative;width:32px;height:32px;display:flex;align-items:center;justify-content:center;cursor:pointer;">
                <span style="position:absolute;width:32px;height:32px;border-radius:50%;background:rgba(56,189,248,0.4);animation:np-ping 1.8s cubic-bezier(0,0,0.2,1) infinite;"></span>
                <span style="position:relative;width:16px;height:16px;border-radius:50%;background:#0284c7;border:3px solid #fff;box-shadow:0 0 14px #38bdf8;"></span>
            </div>
        `;

        const popup = new maplibregl.Popup({ offset: 16 }).setHTML(
            `<div style="text-align:center;">
                <strong style="color:#38bdf8;">📍 ${escapeHtml(userLocation.name)}</strong><br>
                <small style="color:#9ca3af;">${userLocation.lat.toFixed(5)}, ${userLocation.lng.toFixed(5)}</small><br>
                <small style="color:#34d399;">All station distances calculated from here</small>
            </div>`
        );

        userMarker = new maplibregl.Marker({ element: el, anchor: 'center' })
            .setLngLat([userLocation.lng, userLocation.lat])
            .setPopup(popup)
            .addTo(map);
    }

    function fitAllStations() {
        const visible = getFilteredStations();
        if (!visible.length) return;
        mapCtrl.fitBoundsLatLng(
            visible.map((s) => [s.lat, s.lng]),
            { padding: 45, maxZoom: 14 }
        );
    }

    function locateUserGPS() {
        const btn = $('locateMeBtn');
        if (!navigator.geolocation) {
            alert('Geolocation is not supported by your browser.');
            return;
        }
        if (btn) btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Locating...';

        navigator.geolocation.getCurrentPosition(
            (pos) => {
                userLocation = {
                    lat: pos.coords.latitude,
                    lng: pos.coords.longitude,
                    name: 'Your Live GPS Location',
                    isGPS: true,
                };
                if (btn) {
                    btn.classList.add('gps-active');
                    btn.innerHTML = '<i class="fa-solid fa-location-crosshairs"></i> GPS Active';
                }
                $('statOriginLabel').textContent = 'Live GPS';
                renderUserMarker();
                renderMarkers();
                map.flyTo({ center: [userLocation.lng, userLocation.lat], zoom: 13.5, essential: true });
                if (typeof NaviLocation !== 'undefined') {
                    NaviLocation.setKnownLocation({
                        lat: userLocation.lat,
                        lng: userLocation.lng,
                        label: 'Your Live GPS Location',
                        shortLabel: 'Live GPS',
                        timestamp: Date.now(),
                    }, false);
                }
            },
            (err) => {
                if (btn) btn.innerHTML = '<i class="fa-solid fa-location-crosshairs"></i> Use My Location';
                alert('Could not get GPS location: ' + err.message);
            },
            { enableHighAccuracy: true, timeout: 10000 }
        );
    }

    async function loadStationsData() {
        const [evRes, petrolRes] = await Promise.all([
            fetch('../data/ev_stations.json'),
            fetch('../data/petrol_stations.json'),
        ]);
        const evList = evRes.ok ? await evRes.json() : [];
        const petrolList = petrolRes.ok ? await petrolRes.json() : [];

        allStations = [...evList, ...petrolList];
        $('statEvCount').textContent = String(evList.length);
        $('statPetrolCount').textContent = String(petrolList.length);

        renderBrandBar();
        renderUserMarker();
        renderMarkers();
    }

    function initMap() {
        mapCtrl = NaviMap3D.create({
            container: 'bengaluruSmartMap',
            center: [BENGALURU_CENTER[1], BENGALURU_CENTER[0]],
            zoom: 11.8,
            minZoom: 9,
            maxZoom: 20,
            initialBasemap: 'google',
            initial3D: true,
            defaultPitch: 42,
            defaultBearing: -8,
            onStyleReady: syncBoundaryRing,
        });
        map = mapCtrl.map;
        window.addEventListener('resize', () => map && map.resize());
    }

    function bindUI() {
        document.querySelectorAll('[data-category]').forEach((btn) => {
            btn.addEventListener('click', () => {
                activeCategory = btn.dataset.category;
                document.querySelectorAll('[data-category]').forEach((b) => {
                    b.classList.toggle('active', b.dataset.category === activeCategory);
                });
                renderBrandBar();
                renderMarkers();
            });
        });

        document.querySelectorAll('[data-basemap]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const style = btn.dataset.basemap;
                mapCtrl?.setBasemap(style);
                document.querySelectorAll('[data-basemap]').forEach((b) => {
                    b.classList.toggle('active', b.dataset.basemap === style);
                });
            });
        });

        $('ben3DToggle')?.addEventListener('click', () => {
            if (!mapCtrl) return;
            const enabled = mapCtrl.toggle3D();
            const btn = $('ben3DToggle');
            btn.classList.toggle('active', enabled);
            btn.innerHTML = enabled
                ? '<i class="fa-solid fa-cube"></i> 3D'
                : '<i class="fa-solid fa-square"></i> 2D';
        });

        $('locateMeBtn')?.addEventListener('click', locateUserGPS);
        $('fitAllBtn')?.addEventListener('click', fitAllStations);

        $('stationSearch')?.addEventListener('input', (e) => {
            searchQuery = e.target.value;
            renderMarkers();
        });

        document.querySelectorAll('.area-chip').forEach((chip) => {
            chip.addEventListener('click', () => {
                document.querySelectorAll('.area-chip').forEach((c) => c.classList.remove('active'));
                chip.classList.add('active');
                const lat = parseFloat(chip.dataset.lat);
                const lng = parseFloat(chip.dataset.lng);
                const zoom = parseFloat(chip.dataset.zoom || '13');
                map?.flyTo({ center: [lng, lat], zoom, essential: true });
            });
        });

        $('selNaviRouteBtn')?.addEventListener('click', () => {
            if (!selectedStation) return;
            window.__benRouteNaviPulse(selectedStation.lat, selectedStation.lng, selectedStation.name);
        });

        $('selGoogleMapsBtn')?.addEventListener('click', () => {
            if (!selectedStation) return;
            const url = `https://www.google.com/maps/dir/?api=1&origin=${userLocation.lat},${userLocation.lng}&destination=${selectedStation.lat},${selectedStation.lng}&travelmode=driving`;
            window.open(url, '_blank', 'noopener');
        });
    }

    document.addEventListener('DOMContentLoaded', async () => {
        initMap();
        bindUI();
        try {
            await loadStationsData();
        } catch (err) {
            console.error('Failed to load Bengaluru stations:', err);
        }

        const applyGlobalLoc = (loc, shouldFly = false) => {
            if (!loc || !Number.isFinite(loc.lat) || !Number.isFinite(loc.lng)) return;
            userLocation = {
                lat: loc.lat,
                lng: loc.lng,
                name: loc.label || 'Your Live GPS Location',
                isGPS: true,
            };
            const btn = $('locateMeBtn');
            if (btn) {
                btn.classList.add('gps-active');
                btn.innerHTML = '<i class="fa-solid fa-location-crosshairs"></i> GPS Active';
            }
            if ($('statOriginLabel')) $('statOriginLabel').textContent = loc.shortLabel || 'Live GPS';
            renderUserMarker();
            renderMarkers();
            if (shouldFly) {
                map?.flyTo({ center: [loc.lng, loc.lat], zoom: 13.5, essential: true });
            }
        };

        if (typeof NaviLocation !== 'undefined') {
            applyGlobalLoc(NaviLocation.get(), false);
            window.addEventListener('navipulse:locationchange', (e) => {
                applyGlobalLoc(e.detail?.location, Boolean(e.detail?.interactive));
            });
        }
    });
})();
