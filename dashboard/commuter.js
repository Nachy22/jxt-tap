(function () {
  const params = new URLSearchParams(window.location.search);
  const localStaticServer = /^(127\.0\.0\.1|localhost):5500$/.test(window.location.host);
  const API_BASE = (params.get('api') || (localStaticServer ? 'http://localhost:3000' : window.location.origin)).replace(/\/$/, '');
  const STALE_SEC = Number(params.get('stale') || 180);

  const routeSelect = document.getElementById('routeSelect');
  const stopSelect = document.getElementById('stopSelect');
  const statusEl = document.getElementById('status');
  const errorEl = document.getElementById('error');
  const busesEl = document.getElementById('buses');

  let routesGeoJson = null;
  let routes = [];
  let socket = null;
  let refreshTimer = null;
  let lastVehicles = [];
  let usingDemoRoutes = false;
  let map = null;
  let vehicleLayer = null;
  let routeLayer = null;
  let stopLayer = null;

  const OCCUPANCY_LABELS = {
    empty: 'Empty',
    seats: 'Seats Available',
    standing: 'Standing Room Only',
    full: 'Full',
    unknown: 'Unknown',
  };

  const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));

  async function fetchJson(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const res = await fetch(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  function extractRoutes(geojson) {
    const map = new Map();
    for (const feature of geojson?.features || []) {
      const p = feature.properties || {};
      if (p.kind === 'route' && feature.geometry?.type === 'LineString') {
        map.set(p.routeId, { ...p, coordinates: feature.geometry.coordinates, stops: [] });
      }
    }
    for (const feature of geojson?.features || []) {
      const p = feature.properties || {};
      if (p.kind === 'stop' && feature.geometry?.type === 'Point' && map.has(p.routeId)) {
        map.get(p.routeId).stops.push({
          ...p,
          lng: feature.geometry.coordinates[0],
          lat: feature.geometry.coordinates[1],
        });
      }
    }
    for (const route of map.values()) route.stops.sort((a, b) => Number(a.order) - Number(b.order));
    return Array.from(map.values());
  }

  function selectedRoute() {
    return routes.find(route => route.routeId === routeSelect.value) || routes[0] || null;
  }

  function selectedStopSeq() {
    return stopSelect.value || null;
  }

  function populateRoutes() {
    routeSelect.innerHTML = '';
    for (const route of routes) {
      const opt = document.createElement('option');
      opt.value = route.routeId;
      opt.textContent = route.name || route.routeId;
      routeSelect.appendChild(opt);
    }
    populateStops();
  }

  function populateStops() {
    const route = selectedRoute();
    stopSelect.innerHTML = '';
    for (const stop of route?.stops || []) {
      const opt = document.createElement('option');
      opt.value = String(stop.order || stop.stopId);
      opt.textContent = `${stop.order || ''} ${stop.name || stop.stopId}`.trim();
      stopSelect.appendChild(opt);
    }
  }

  function renderMap(vehicles) {
    if (!window.L) return;
    if (!map) {
      map = window.L.map('map').setView([9.015, 38.775], 13);
      window.L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19 }).addTo(map);
      vehicleLayer = window.L.layerGroup().addTo(map);
      routeLayer = window.L.layerGroup().addTo(map);
      stopLayer = window.L.layerGroup().addTo(map);
    }

    const route = selectedRoute();
    vehicleLayer.clearLayers();
    routeLayer.clearLayers();
    stopLayer.clearLayers();

    if (route?.coordinates?.length) {
      const latLngs = route.coordinates.map(([lng, lat]) => [lat, lng]);
      window.L.polyline(latLngs, { color: '#026b6b', weight: 4 }).addTo(routeLayer);
      const bounds = window.L.latLngBounds(latLngs);
      if (bounds.isValid()) map.fitBounds(bounds, { padding: [20, 20] });
    }

    for (const stop of route?.stops || []) {
      window.L.circleMarker([stop.lat, stop.lng], { radius: 4, color: '#026b6b' })
        .bindPopup(escapeHtml(stop.name || stop.stopId))
        .addTo(stopLayer);
    }

    for (const vehicle of vehicles || []) {
      if (!vehicle.position) continue;
      const stale = isStale(vehicle);
      const occupancyLabel = OCCUPANCY_LABELS[vehicle.occupancy?.state] || 'Unknown';
      const etaLabel = vehicle.eta_minutes == null ? 'ETA unknown' : `ETA ${vehicle.eta_minutes} min`;
      const marker = window.L.marker([vehicle.position.lat, vehicle.position.lng], {
        icon: window.L.divIcon({
          className: `minibus-marker ${stale ? 'stale' : ''}`,
          html: '<span>BUS</span>',
          iconSize: [48, 26],
          iconAnchor: [24, 13],
        }),
      });
      const summary = `${vehicle.vehicle_id} · ${etaLabel} · ${occupancyLabel}`;
      marker.bindPopup(`<strong>${escapeHtml(vehicle.vehicle_id)}</strong><br>${escapeHtml(etaLabel)} · ${escapeHtml(occupancyLabel)}<br>Reading ${escapeHtml(ageText(vehicle.age_sec))}${stale ? ' · stale/sample' : ''}`);
      marker.bindTooltip(summary, { permanent: true, direction: 'top', offset: [0, -12] });
      marker.addTo(vehicleLayer);
    }
  }

  function isStale(vehicle) {
    return Boolean(vehicle.occupancy?.is_stale || vehicle.age_sec == null || vehicle.age_sec > STALE_SEC);
  }

  function renderDemoVehicle() {
    const route = selectedRoute();
    if (!route?.coordinates?.length) return;
    const [lng, lat] = route.coordinates[Math.floor(route.coordinates.length * 0.45)] || route.coordinates[0];
    lastVehicles = [];
    renderMap([{
      vehicle_id: 'DEMO BUS',
      route_id: route.routeId,
      direction: 'forward',
      position: { lat, lng },
      eta_minutes: 3,
      occupancy: { state: 'seats', estimated_load: 4, source: 'estimate', is_stale: false },
      updated_at: new Date().toISOString(),
      age_sec: 0,
    }]);
    busesEl.innerHTML = '<article class="bus"><div class="label">DEMO BUS</div><div class="muted">Sample vehicle marker only; no live minibus reading.</div><span class="occupancy seats">Seats Available</span><div class="muted">ETA 3 min · sample</div></article>';
  }

  function ageText(ageSec) {
    if (ageSec == null) return 'age unknown';
    if (ageSec < 60) return `${ageSec}s ago`;
    if (ageSec < 3600) return `${Math.round(ageSec / 60)}m ago`;
    return `${Math.round(ageSec / 3600)}h ago`;
  }

  function renderVehicles(vehicles) {
    lastVehicles = vehicles || [];
    if (lastVehicles.length === 0) {
      busesEl.innerHTML = '<div class="muted">No approaching buses for this stop right now.</div>';
      renderMap(lastVehicles);
      return;
    }

    busesEl.innerHTML = lastVehicles.map(vehicle => {
      const state = vehicle.occupancy?.state || 'unknown';
      const stale = isStale(vehicle);
      const eta = vehicle.eta_minutes == null ? 'ETA unknown' : `${vehicle.eta_minutes} min`;
      return `
        <article class="bus ${stale ? 'stale' : ''}">
          <div class="bus-top">
            <div>
              <div class="label">${escapeHtml(vehicle.vehicle_id)}</div>
              <div class="muted">${escapeHtml(vehicle.direction || 'direction unknown')}</div>
            </div>
            <div class="eta">${escapeHtml(eta)}</div>
          </div>
          <span class="occupancy ${escapeHtml(state)}">${escapeHtml(OCCUPANCY_LABELS[state] || 'Unknown')}</span>
          <div class="muted">Reading ${escapeHtml(ageText(vehicle.age_sec))}${vehicle.updated_at ? ` · ${escapeHtml(ageText(ageSecondsFromTimestamp(vehicle.updated_at)))}` : ''}</div>
          ${stale ? '<div class="muted">Reading is stale</div>' : ''}
        </article>`;
    }).join('');
    renderMap(lastVehicles);
  }

  function ageSecondsFromTimestamp(timestamp) {
    const t = Date.parse(timestamp);
    if (!Number.isFinite(t)) return null;
    return Math.max(0, Math.round((Date.now() - t) / 1000));
  }

  async function refresh() {
    const route = selectedRoute();
    if (!route) return;
    const stopSeq = selectedStopSeq();
    const query = stopSeq ? `stop_seq=${encodeURIComponent(stopSeq)}` : '';
    errorEl.textContent = '';
    statusEl.textContent = 'Updating…';

    try {
      const url = `${API_BASE}/api/v1/public/routes/${encodeURIComponent(route.routeId)}/vehicles${query ? `?${query}` : ''}`;
      const data = await fetchJson(url);
      const approaching = data.vehicles || [];
      if (approaching.length === 0 && usingDemoRoutes) renderDemoVehicle();
      else renderVehicles(approaching);
      statusEl.textContent = usingDemoRoutes
        ? 'Demo routes + sample vehicle · backend not connected'
        : `Updated ${new Date().toLocaleTimeString()} · ${approaching.length} approaching`;
    } catch (err) {
      errorEl.textContent = usingDemoRoutes
        ? 'Backend unavailable; showing demo routes + sample vehicle, not live data. Retrying…'
        : 'Could not refresh. Showing last synced readings; retrying…';
      statusEl.textContent = 'Connection problem';
      if (usingDemoRoutes) renderDemoVehicle();
    }
  }

  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refresh, 250);
  }

  function connectSocket() {
    if (!window.io) return;
    socket = window.io(API_BASE, { transports: ['websocket', 'polling'], reconnection: true });
    socket.on('connect', scheduleRefresh);
    socket.on('reconnect', scheduleRefresh);
    socket.io?.on?.('reconnect', scheduleRefresh);
    socket.on('vehicle:position', scheduleRefresh);
    socket.on('occupancy', scheduleRefresh);
    socket.on('segment:status', scheduleRefresh);
  }

  routeSelect.addEventListener('change', () => { populateStops(); renderMap(lastVehicles); scheduleRefresh(); });
  stopSelect.addEventListener('change', scheduleRefresh);
  window.addEventListener('online', scheduleRefresh);

  async function loadRoutes() {
    try {
      return await fetchJson(`${API_BASE}/api/v1/routes`);
    } catch (backendError) {
      usingDemoRoutes = true;
      const mockUrl = new URL('./mock/routes.json', window.location.href).toString();
      return await fetchJson(mockUrl);
    }
  }

  async function init() {
    try {
      routesGeoJson = await loadRoutes();
      routes = extractRoutes(routesGeoJson);
      populateRoutes();
      renderMap(lastVehicles);
      await refresh();
      connectSocket();
      statusEl.textContent = 'Ready';
    } catch (err) {
      errorEl.textContent = 'Could not load routes. Check connection and retry.';
      statusEl.textContent = 'Error';
    }
  }

  init();
  setInterval(refresh, 15000);
})();
