/**
 * Global current-location detector, cache, and everywhere Location Access button for NaviPulse.
 * Automatically requests GPS when opening the site and renders a clickable location button on every page.
 */
const NaviLocation = (function () {
    const STORAGE_KEY = 'navipulse_user_location';
    const SESSION_ASKED_KEY = 'navipulse_loc_asked';
    const CACHE_MAX_AGE_MS = 5 * 60 * 1000;

    let cachedLocation = null;
    let inFlightPromise = null;
    let stylesInjected = false;

    function loadStored() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (Number.isFinite(parsed?.lat) && Number.isFinite(parsed?.lng)) {
                cachedLocation = parsed;
                return parsed;
            }
        } catch (_) {}
        return null;
    }

    function saveStored(loc) {
        cachedLocation = loc;
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(loc));
        } catch (_) {}
    }

    function injectStyles() {
        if (stylesInjected || typeof document === 'undefined') return;
        stylesInjected = true;
        const style = document.createElement('style');
        style.id = 'navipulse-location-styles';
        style.textContent = `
            .np-loc-btn {
                display: inline-flex;
                align-items: center;
                gap: 7px;
                padding: 7px 12px;
                border-radius: 999px;
                border: 1px solid #333;
                background: rgba(15, 18, 25, 0.92);
                color: #e5e7eb;
                font-size: 12px;
                font-weight: 600;
                cursor: pointer;
                transition: 0.2s;
                max-width: 230px;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
                vertical-align: middle;
            }
            .np-loc-btn:hover {
                border-color: #38bdf8;
                color: #fff;
            }
            .np-loc-btn.active {
                border-color: rgba(56, 189, 248, 0.55);
                background: rgba(14, 116, 144, 0.24);
                color: #38bdf8;
            }
            .np-loc-btn.denied {
                border-color: rgba(245, 158, 11, 0.5);
                color: #fbbf24;
            }
            .np-loc-btn span.np-loc-text {
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .theme-light .np-loc-btn {
                background: #f0f9ff;
                border-color: #bae6fd;
                color: #0369a1;
            }
            .theme-light .np-loc-btn.active {
                background: #e0f2fe;
                border-color: #0284c7;
                color: #0369a1;
            }
            .np-loc-floating {
                position: fixed;
                top: 14px;
                right: 14px;
                z-index: 1200;
                box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
            }
            @keyframes np-loc-ping {
                75%, 100% { transform: scale(2.1); opacity: 0; }
            }
        `;
        document.head.appendChild(style);
    }

    async function reverseGeocode(lat, lng) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3500);
        try {
            const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}`;
            const res = await fetch(url, {
                headers: { 'Accept-Language': 'en', 'User-Agent': 'NaviPulse/1.0' },
                signal: controller.signal,
            });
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
            if (area && city && area !== city) {
                return { label: `${area}, ${city}`, shortLabel: area };
            }
            const fallback = area || data?.display_name?.split(',')[0] || `${lat.toFixed(3)}, ${lng.toFixed(3)}`;
            return { label: fallback, shortLabel: fallback };
        } catch (_) {
            const coordStr = `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
            return { label: coordStr, shortLabel: 'GPS Active' };
        } finally {
            clearTimeout(timer);
        }
    }

    function updateButtons(state, text) {
        document.querySelectorAll('.np-loc-btn').forEach((btn) => {
            btn.classList.remove('active', 'denied');
            if (state === 'active') btn.classList.add('active');
            if (state === 'denied') btn.classList.add('denied');

            const icon = btn.querySelector('i');
            if (icon) {
                icon.className =
                    state === 'loading'
                        ? 'fa-solid fa-spinner fa-spin'
                        : 'fa-solid fa-location-crosshairs';
            }
            const span = btn.querySelector('.np-loc-text');
            if (span) span.textContent = text;
            btn.title =
                state === 'active'
                    ? `Current location: ${cachedLocation?.label || text} (click to refresh)`
                    : 'Click to allow & show your current location';
        });
    }

    function createButtonElement(extraClass = '') {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.id = 'npGlobalLocationBtn';
        btn.className = `np-loc-btn ${extraClass}`.trim();
        btn.innerHTML = `<i class="fa-solid fa-location-crosshairs"></i><span class="np-loc-text">Enable Location</span>`;
        btn.addEventListener('click', () => {
            request({ interactive: true });
        });
        return btn;
    }

    function mountButton() {
        if (document.getElementById('npGlobalLocationBtn')) return;

        // 1. Standard dashboard/app pages with .topbar .icons
        const topbarIcons = document.querySelector('.topbar .icons');
        if (topbarIcons) {
            const btn = createButtonElement();
            btn.style.marginRight = '8px';
            topbarIcons.prepend(btn);
            return;
        }

        // 2. Full-screen map chrome (live-tracking, train-tracking, command-center)
        const topChrome = document.querySelector('.top-chrome');
        if (topChrome) {
            const btn = createButtonElement();
            topChrome.appendChild(btn);
            return;
        }

        // 3. Home page nav-auth or About page nav-menu
        const navAuth = document.querySelector('nav .nav-auth');
        if (navAuth) {
            navAuth.prepend(createButtonElement());
            return;
        }
        const navMenu = document.querySelector('nav .nav-menu');
        if (navMenu) {
            const li = document.createElement('li');
            li.style.display = 'flex';
            li.style.alignItems = 'center';
            li.appendChild(createButtonElement());
            navMenu.appendChild(li);
            return;
        }

        // 4. Auth / standalone pages fallback
        document.body.appendChild(createButtonElement('np-loc-floating'));
    }

    function setKnownLocation(loc, interactive = false) {
        saveStored(loc);
        updateButtons('active', loc.shortLabel || loc.label || 'GPS Active');
        window.dispatchEvent(
            new CustomEvent('navipulse:locationchange', {
                detail: { location: loc, interactive },
            })
        );
    }

    function request({ interactive = false } = {}) {
        if (inFlightPromise && !interactive) return inFlightPromise;

        if (!navigator.geolocation) {
            updateButtons('denied', 'Location N/A');
            return Promise.resolve(null);
        }

        try {
            sessionStorage.setItem(SESSION_ASKED_KEY, '1');
        } catch (_) {}

        updateButtons('loading', 'Locating…');

        const promise = new Promise((resolve) => {
            navigator.geolocation.getCurrentPosition(
                async (pos) => {
                    const lat = pos.coords.latitude;
                    const lng = pos.coords.longitude;
                    const geo = await reverseGeocode(lat, lng);
                    const loc = {
                        lat,
                        lng,
                        label: geo.label,
                        shortLabel: geo.shortLabel,
                        timestamp: Date.now(),
                    };
                    setKnownLocation(loc, interactive);
                    inFlightPromise = null;
                    resolve(loc);
                },
                (err) => {
                    inFlightPromise = null;
                    if (cachedLocation) {
                        updateButtons('active', cachedLocation.shortLabel || 'GPS Saved');
                    } else {
                        updateButtons('denied', err?.code === 1 ? 'Allow Location' : 'Location Off');
                    }
                    window.dispatchEvent(
                        new CustomEvent('navipulse:locationerror', {
                            detail: { code: err?.code, message: err?.message, interactive },
                        })
                    );
                    resolve(null);
                },
                { enableHighAccuracy: true, timeout: 7000, maximumAge: 60000 }
            );
        });

        inFlightPromise = promise;
        return promise;
    }

    function attachMapMarker(mapCtrl, options = {}) {
        if (!mapCtrl?.map || typeof maplibregl === 'undefined') return null;
        const map = mapCtrl.map;
        const flyZoom = options.flyZoom || 13;
        let userMarker = null;

        function render(loc, shouldFly = false) {
            if (!loc || !Number.isFinite(loc.lat) || !Number.isFinite(loc.lng)) return;

            if (!userMarker) {
                const el = document.createElement('div');
                el.style.cssText = 'position:relative;display:flex;align-items:center;justify-content:center;cursor:pointer;';
                el.innerHTML = `
                    <span style="position:absolute;width:28px;height:28px;border-radius:50%;background:#38bdf8;opacity:0.45;animation:np-loc-ping 1.6s cubic-bezier(0,0,0.2,1) infinite;"></span>
                    <span style="position:relative;width:14px;height:14px;border-radius:50%;background:#0284c7;border:2.5px solid #ffffff;box-shadow:0 2px 8px rgba(0,0,0,0.6);"></span>
                `;
                userMarker = new maplibregl.Marker({ element: el, anchor: 'center' })
                    .setLngLat([loc.lng, loc.lat])
                    .setPopup(
                        new maplibregl.Popup({ offset: 14 }).setHTML(
                            `<b style="color:#38bdf8;">Your Current Location</b><br>${loc.label || ''}`
                        )
                    )
                    .addTo(map);
            } else {
                userMarker.setLngLat([loc.lng, loc.lat]);
                userMarker.setPopup(
                    new maplibregl.Popup({ offset: 14 }).setHTML(
                        `<b style="color:#38bdf8;">Your Current Location</b><br>${loc.label || ''}`
                    )
                );
            }

            if (shouldFly) {
                map.flyTo({ center: [loc.lng, loc.lat], zoom: Math.max(map.getZoom(), flyZoom), essential: true });
            }
        }

        const existing = get();
        if (existing) render(existing, false);

        window.addEventListener('navipulse:locationchange', (e) => {
            const loc = e.detail?.location;
            const interactive = Boolean(e.detail?.interactive);
            render(loc, interactive || Boolean(options.flyOnAuto));
        });

        return { render };
    }

    function get() {
        return cachedLocation || loadStored();
    }

    function init() {
        injectStyles();
        mountButton();

        const stored = loadStored();
        if (stored) {
            updateButtons('active', stored.shortLabel || stored.label || 'GPS Active');
        }

        const isFresh = stored && Date.now() - (stored.timestamp || 0) < CACHE_MAX_AGE_MS;
        const alreadyAsked = sessionStorage.getItem(SESSION_ASKED_KEY) === '1';

        // On first site open (or if stale/missing), access current location automatically.
        if (!isFresh && !alreadyAsked) {
            request({ interactive: false });
        } else if (stored) {
            // Re-broadcast stored location so newly opened page maps/inputs can use it right away.
            window.dispatchEvent(
                new CustomEvent('navipulse:locationchange', {
                    detail: { location: stored, interactive: false },
                })
            );
        } else {
            // Even if asked earlier in session, keep retrying gently if not stored yet.
            request({ interactive: false });
        }
    }

    document.addEventListener('DOMContentLoaded', init);

    return {
        request,
        get,
        setKnownLocation,
        attachMapMarker,
    };
})();
