/**
 * Cross-module deep links into the route planner dashboard.
 */
(function (global) {
    function buildDashboardUrl({ from, to, service, search }) {
        const q = new URLSearchParams();
        if (service) q.set('service', service);
        if (from) q.set('from', from);
        if (to) q.set('to', to);
        if (search) q.set('search', '1');
        const qs = q.toString();
        return qs ? `dashboard.html?${qs}` : 'dashboard.html';
    }

    function planRoute({ from, to, service, useGeolocation, search = true }) {
        sessionStorage.removeItem('navipulse_route_from');
        sessionStorage.removeItem('navipulse_route_to');
        sessionStorage.removeItem('navipulse_service_type');

        if (useGeolocation) {
            sessionStorage.setItem('navipulse_route_from', 'geolocation');
        } else if (from) {
            sessionStorage.setItem('navipulse_route_from', from);
        }
        if (to) sessionStorage.setItem('navipulse_route_to', to);
        if (service) sessionStorage.setItem('navipulse_service_type', service);

        global.location.href = buildDashboardUrl({
            from: useGeolocation ? 'me' : from,
            to,
            service,
            search,
        });
    }

    function planRouteActionHtml({ toLabel, service, useGeolocation, from, to, icon = 'fa-route' }) {
        if (!to && !toLabel) return '';
        const safeTo = (to || toLabel || '').replace(/"/g, '&quot;');
        const attrs = [
            `data-route-to="${safeTo}"`,
            service ? `data-route-service="${service}"` : '',
            useGeolocation ? 'data-route-geoloc="1"' : '',
            from ? `data-route-from="${from.replace(/"/g, '&quot;')}"` : '',
        ].filter(Boolean).join(' ');

        return `
            <div class="detail-actions">
                <button type="button" class="plan-route-btn" ${attrs}>
                    <i class="fa-solid ${icon}"></i>
                    ${useGeolocation ? 'Plan route from my location' : 'Plan route to destination'}
                </button>
            </div>`;
    }

    function bindDetailActions(container, onMissing) {
        if (!container) return;
        container.addEventListener('click', (event) => {
            const btn = event.target.closest('.plan-route-btn');
            if (!btn) return;
            const to = btn.dataset.routeTo;
            if (!to) {
                onMissing?.('Destination unavailable for routing');
                return;
            }
            planRoute({
                from: btn.dataset.routeFrom || undefined,
                to,
                service: btn.dataset.routeService || undefined,
                useGeolocation: btn.dataset.routeGeoloc === '1',
            });
        });
    }

    global.NaviRouteLinks = {
        buildDashboardUrl,
        planRoute,
        planRouteActionHtml,
        bindDetailActions,
    };
})(window);
