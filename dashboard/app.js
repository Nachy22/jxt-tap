/**
 * JxtTap 2.0 Mobility Dashboard
 *
 * Implements API_CONTRACT.md sections 5 (REST), 6 (Socket.IO), and 8 (Mock mode).
 * Switching from mock to live backend only requires changing the base URL.
 */

const CONGESTION_STATE_COLORS = {
  active: '#ef4444',
  cleared: '#10b981',
  unknown: '#94a3b8',
};

const ROAD_QUALITY_COLORS = {
  good: '#10b981',
  fair: '#f59e0b',
  rough: '#ef4444',
  unknown: '#94a3b8',
};

const HAZARD_COLORS = {
  accident: '#ef4444',
  flooding: '#3b82f6',
  roadblock: '#f59e0b',
  broken_road: '#a855f7',
  police_stop: '#0ea5e9',
};

const STATUS_COLORS = {
  free: '#10b981',
  slow: '#f59e0b',
  congested: '#ef4444',
  unknown: '#94a3b8',
};

function congestionState(seg) {
  if (seg?.state) return seg.state;
  if (!seg || seg.status === 'unknown') return 'unknown';
  return seg.status === 'free' ? 'cleared' : 'active';
}

const state = {
  mode: 'mock', // 'mock' | 'live'
  baseUrl: 'http://localhost:3000',
  selectedRoute: 'ALL',
  routesGeoJson: null,
  segments: [],
  vehicles: new Map(),
  hazards: [],
  alerts: [],
  busyStops: [],
  peakHours: [],
  socket: null,
};

// --- Map Setup ---
const map = L.map('map').setView([9.015, 38.775], 13);
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  attribution: '&copy; OpenStreetMap contributors',
}).addTo(map);

const layers = {
  segments: L.layerGroup().addTo(map),
  stops: L.layerGroup().addTo(map),
  vehicles: L.layerGroup().addTo(map),
  hazards: L.layerGroup().addTo(map),
};

// --- DOM Elements ---
const routeFilterEl = document.getElementById('routeFilter');
const modeSelectEl = document.getElementById('modeSelect');
const apiUrlWrapEl = document.getElementById('apiUrlWrap');
const apiBaseUrlEl = document.getElementById('apiBaseUrl');
const connectBtnEl = document.getElementById('connectBtn');
const statusBadgeEl = document.getElementById('statusBadge');
const statusTextEl = document.getElementById('statusText');

// --- Data Fetching (Section 5 & Section 8) ---
async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

function endpointUrl(kind) {
  if (state.mode === 'mock') {
    const mapFiles = {
      routes: './mock/routes.json',
      segments: './mock/segments-status.json',
      vehicles: './mock/vehicles.json',
      alerts: './mock/alerts.json',
      hazards: './mock/hazards.json',
      busyStops: './mock/busy-stops.json',
      peakHours: './mock/peak-hours.json',
    };
    return mapFiles[kind];
  }

  const base = state.baseUrl.replace(/\/$/, '');
  const routeParam = state.selectedRoute !== 'ALL' ? `routeId=${encodeURIComponent(state.selectedRoute)}&` : '';
  const today = new Date().toISOString().slice(0, 10);
  const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);

  switch (kind) {
    case 'routes':
      return `${base}/api/v1/routes`;
    case 'segments':
      return `${base}/api/v1/segments/status`;
    case 'vehicles':
      return `${base}/api/v1/vehicles`;
    case 'alerts':
      return `${base}/api/v1/alerts`;
    case 'hazards':
      return `${base}/api/v1/hazards?includeCleared=true`;
    case 'busyStops':
      return `${base}/api/v1/stats/busy-stops?${routeParam}from=${weekAgo}&to=${today}`;
    case 'peakHours':
      return `${base}/api/v1/stats/peak-hours?${routeParam}from=${weekAgo}&to=${today}`;
    default:
      throw new Error(`Unknown endpoint kind: ${kind}`);
  }
}

async function loadAllData() {
  try {
    const [routes, segRes, vehRes, alertRes, hazardRes, stopsRes, hoursRes] = await Promise.all([
      fetchJson(endpointUrl('routes')),
      fetchJson(endpointUrl('segments')),
      fetchJson(endpointUrl('vehicles')),
      fetchJson(endpointUrl('alerts')),
      fetchJson(endpointUrl('hazards')),
      fetchJson(endpointUrl('busyStops')),
      fetchJson(endpointUrl('peakHours')),
    ]);

    state.routesGeoJson = routes;
    state.segments = segRes.segments || [];
    state.vehicles = new Map((vehRes.vehicles || []).map(v => [v.vehicleId, v]));
    state.alerts = alertRes.alerts || [];
    state.hazards = hazardRes.hazards || [];
    state.busyStops = stopsRes.stops || [];
    state.peakHours = hoursRes.hours || [];

    populateRouteFilter();
    renderAll();

    setBadge(
      state.mode === 'live' ? 'live' : 'mock',
      state.mode === 'live' ? `Live · ${state.baseUrl}` : 'Mock Mode',
    );
  } catch (err) {
    console.error('Failed to load dashboard data:', err);
    setBadge('error', `Error: ${err.message}`);
  }
}

function setBadge(kind, text) {
  statusBadgeEl.className = `status-badge ${kind}`;
  statusTextEl.textContent = text;
}

// --- Socket.IO Live Updates (Section 6) ---
function disconnectSocket() {
  if (state.socket) {
    state.socket.disconnect();
    state.socket = null;
  }
}

function connectSocket() {
  disconnectSocket();
  if (state.mode !== 'live' || typeof window.io !== 'function') return;

  const socket = window.io(state.baseUrl.replace(/\/$/, ''), {
    transports: ['websocket', 'polling'],
  });

  socket.on('vehicle:position', vehicle => {
    if (!vehicle?.vehicleId) return;
    state.vehicles.set(vehicle.vehicleId, vehicle);
    renderVehicles();
    renderFleet();
    renderKpis();
  });

  socket.on('segment:status', segment => {
    if (!segment?.segmentId) return;
    const idx = state.segments.findIndex(s => s.segmentId === segment.segmentId);
    if (idx >= 0) state.segments[idx] = segment;
    else state.segments.push(segment);
    renderRoutesAndSegments();
    renderCongestionList();
    renderKpis();
  });

  socket.on('congestion:raised', () => { renderCongestionList(); });
  socket.on('congestion:updated', () => { renderCongestionList(); });
  socket.on('congestion:cleared', () => { renderCongestionList(); });

  socket.on('hazard:created', hazard => {
    if (!hazard?.hazard_id) return;
    upsertHazard(hazard);
    renderHazards();
    renderCongestionList();
  });
  socket.on('hazard:confirmed', hazard => {
    if (!hazard?.hazard_id) return;
    upsertHazard(hazard);
    renderHazards();
  });
  socket.on('hazard:expired_or_cleared', hazard => {
    if (!hazard?.hazard_id) return;
    upsertHazard(hazard);
    renderHazards();
  });

  socket.on('occupancy', occupancyUpdate => {
    if (!occupancyUpdate?.vehicleId) return;
    const vehicle = state.vehicles.get(occupancyUpdate.vehicleId);
    if (vehicle) vehicle.occupancy = occupancyUpdate;
    renderVehicles();
    renderFleet();
  });

  socket.on('sms:log', () => {
    loadSmsLog();
  });

  socket.on('alert:new', alert => {
    if (!alert?.alertId) return;
    state.alerts.unshift(alert);
    state.alerts = state.alerts.slice(0, 50);
    renderAlerts();
    renderKpis();
  });

  state.socket = socket;
}

// --- Geometry Helpers ---
function extractRoutesAndStops() {
  const routes = new Map();
  const stops = [];
  for (const f of state.routesGeoJson?.features || []) {
    const p = f.properties || {};
    if (p.kind === 'route' && f.geometry?.type === 'LineString') {
      routes.set(p.routeId, {
        ...p,
        coordinates: f.geometry.coordinates, // [lng, lat]
        stops: [],
      });
    }
  }
  for (const f of state.routesGeoJson?.features || []) {
    const p = f.properties || {};
    if (p.kind === 'stop' && f.geometry?.type === 'Point') {
      const stop = {
        ...p,
        lng: f.geometry.coordinates[0],
        lat: f.geometry.coordinates[1],
      };
      stops.push(stop);
      if (routes.has(p.routeId)) {
        routes.get(p.routeId).stops.push(stop);
      }
    }
  }
  for (const r of routes.values()) {
    r.stops.sort((a, b) => a.order - b.order);
  }
  return { routes, stops };
}

function closestCoordIndex(coords, targetLngLat) {
  let bestIdx = 0;
  let bestDist = Infinity;
  coords.forEach(([lng, lat], idx) => {
    const d = (lng - targetLngLat[0]) ** 2 + (lat - targetLngLat[1]) ** 2;
    if (d < bestDist) {
      bestDist = d;
      bestIdx = idx;
    }
  });
  return bestIdx;
}

// --- Rendering ---
function populateRouteFilter() {
  const { routes } = extractRoutesAndStops();
  const prev = state.selectedRoute;
  routeFilterEl.innerHTML = '<option value="ALL">All Routes</option>';
  for (const r of routes.values()) {
    const opt = document.createElement('option');
    opt.value = r.routeId;
    opt.textContent = `${r.routeId} · ${r.name}`;
    routeFilterEl.appendChild(opt);
  }
  routeFilterEl.value = routes.has(prev) || prev === 'ALL' ? prev : 'ALL';
}

function renderRoutesAndSegments() {
  layers.segments.clearLayers();
  layers.stops.clearLayers();

  const { routes, stops } = extractRoutesAndStops();
  const segMap = new Map(state.segments.map(s => [s.segmentId, s]));

  for (const route of routes.values()) {
    if (state.selectedRoute !== 'ALL' && route.routeId !== state.selectedRoute) continue;

    // Draw each stop-to-stop segment with its congestion color
    for (let i = 0; i < route.stops.length - 1; i += 1) {
      const sA = route.stops[i];
      const sB = route.stops[i + 1];
      const segmentId = `${route.routeId}-S${String(sA.order).padStart(2, '0')}-S${String(sB.order).padStart(2, '0')}`;
      const seg = segMap.get(segmentId);
      const congestionStatus = congestionState(seg);
      const status = seg?.status || 'unknown';
      const roadQuality = seg?.road_quality || seg?.roadQuality || 'unknown';
      const roadQualityScore = seg?.road_quality_score ?? seg?.roadQualityScore ?? 0;
      const roadQualitySampleCount = seg?.road_quality_sample_count ?? seg?.roadQualitySampleCount ?? seg?.sample_count ?? seg?.sampleCount ?? 0;
      let color = CONGESTION_STATE_COLORS[congestionStatus] || CONGESTION_STATE_COLORS.unknown;
      if (congestionStatus === 'active' && seg?.severity !== 'severe') color = '#f59e0b';
      if (congestionStatus === 'unknown') color = ROAD_QUALITY_COLORS[roadQuality] || ROAD_QUALITY_COLORS.unknown;

      const idxA = closestCoordIndex(route.coordinates, [sA.lng, sA.lat]);
      const idxB = closestCoordIndex(route.coordinates, [sB.lng, sB.lat]);
      const start = Math.min(idxA, idxB);
      const end = Math.max(idxA, idxB);
      const latLngs = route.coordinates.slice(start, end + 1).map(([lng, lat]) => [lat, lng]);

      const line = L.polyline(latLngs, { color, weight: 6, opacity: 0.88 });
      const speedText = seg?.avgSpeedKmh != null ? `${seg.avgSpeedKmh} km/h` : 'N/A';
      line.bindPopup(
        `<strong>${segmentId}</strong><br>${sA.name} &rarr; ${sB.name}<br>State: <b>${congestionStatus}</b>${seg?.severity ? ` (${seg.severity})` : ''}<br>Avg speed: ${speedText} (baseline ${seg?.baselineSpeedKmh ?? route.normalSpeedKmh} km/h; normal ${route.normalSpeedKmh} km/h)<br>Vehicles: ${seg?.vehicleCount ?? 0}<br>Telemetry age: ${seg?.telemetryAgeSeconds == null ? 'unknown' : `${seg.telemetryAgeSeconds}s`}<br>Road quality: <b>${roadQuality}</b> · score ${roadQualityScore} · samples ${roadQualitySampleCount}<br>Road data age: ${seg?.road_quality_last_updated_at || seg?.roadQualityLastUpdatedAt ? formatAge(seg.road_quality_last_updated_at || seg.roadQualityLastUpdatedAt) : 'unknown'}`,
      );
      line.addTo(layers.segments);
    }
  }

  for (const stop of stops) {
    if (state.selectedRoute !== 'ALL' && stop.routeId !== state.selectedRoute) continue;
    L.circleMarker([stop.lat, stop.lng], {
      radius: 6,
      color: '#026b6b',
      weight: 2,
      fillColor: '#f8fafc',
      fillOpacity: 1,
    })
      .bindPopup(`<strong>${stop.name}</strong><br>${stop.stopId} (${stop.routeId})`)
      .addTo(layers.stops);
  }
}

// --- Formatting helpers ---
function formatAge(timestamp) {
  if (!timestamp) return 'never';
  const t = new Date(timestamp).getTime();
  if (Number.isNaN(t)) return 'unknown';
  const secs = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (secs < 5) return 'just now';
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  return `${hrs}h ago`;
}

function occupancyLabel(v) {
  const occupancy = v.occupancy;
  if (!occupancy) return 'unknown';
  if (occupancy.state === 'seats') return 'seats';
  return occupancy.state || 'unknown';
}

function vehiclePresence(v) {
  const t = v.lastSeen ? new Date(v.lastSeen).getTime() : 0;
  const ageMs = Date.now() - t;
  if (!t || ageMs > 90_000) return 'offline';
  if (v.speedKmh === 0 || v.speedKmh === null) return 'stopped';
  return v.status || 'moving';
}

function renderCongestionList() {
  const body = document.getElementById('congestionBody');
  if (!body) return;
  body.innerHTML = '';

  const filtered = state.segments.filter(
    s => state.selectedRoute === 'ALL' || s.routeId === state.selectedRoute,
  );
  if (filtered.length === 0) {
    body.innerHTML = '<tr><td colspan="6" class="muted">No segments.</td></tr>';
    return;
  }

  for (const seg of filtered) {
    const tr = document.createElement('tr');
    const congestionStatus = congestionState(seg);
    const speed = seg.avgSpeedKmh == null ? '—' : `${seg.avgSpeedKmh} km/h`;
    tr.innerHTML = `
      <td><button type="button" class="link-button segment-history" data-segment="${seg.segmentId}">${seg.segmentId}</button></td>
      <td>${congestionStatus}</td>
      <td>${seg.severity || '—'}</td>
      <td>${speed}</td>
      <td>${seg.vehicleCount ?? 0}</td>
      <td>${seg.telemetryAgeSeconds == null ? formatAge(seg.lastTelemetryAt) : `${seg.telemetryAgeSeconds}s`}</td>`;
    body.appendChild(tr);
  }

  for (const button of body.querySelectorAll('.segment-history')) {
    button.addEventListener('click', () => loadSegmentHistory(button.dataset.segment));
  }
}

async function loadSegmentHistory(segmentId) {
  if (!segmentId) return;
  const list = document.getElementById('segmentHistory');
  const title = document.getElementById('segmentHistoryTitle');
  if (!list) return;
  if (title) title.textContent = segmentId;

  if (state.mode !== 'live') {
    list.innerHTML = '<li class="muted">State history needs Live Backend.</li>';
    return;
  }

  try {
    const base = state.baseUrl.replace(/\/$/, '');
    const res = await fetchJson(`${base}/api/v1/congestion/history?segmentId=${encodeURIComponent(segmentId)}&limit=50`);
    const items = res.history || res.events || [];
    list.innerHTML = '';
    if (items.length === 0) list.innerHTML = '<li class="muted">No recorded state changes.</li>';
    for (const item of items) {
      const li = document.createElement('li');
      const when = item.createdAt || item.timestamp || item.created_at;
      const vehicleCount = item.vehicleCount ?? item.vehicle_count ?? 0;
      const durationMs = item.durationMs ?? item.duration_ms;
      li.innerHTML = `<div class="alert-meta"><span>${item.eventType || item.event_type || item.type || 'change'}</span><span>${formatAge(when)}</span></div><div class="alert-body">${item.severity || ''} ${item.fromState || item.from_state || ''}${item.toState || item.to_state ? ` → ${item.toState || item.to_state}` : ''} · ${vehicleCount} vehicles${durationMs != null ? ` · ${Math.round(durationMs / 60000)}m` : ''}</div>`;
      list.appendChild(li);
    }
  } catch (err) {
    list.innerHTML = `<li class="muted">${err.message}</li>`;
  }
}

function renderFleet() {
  const body = document.getElementById('vehicleFleetBody');
  if (!body) return;
  body.innerHTML = '';

  const filtered = Array.from(state.vehicles.values()).filter(
    v => state.selectedRoute === 'ALL' || v.routeId === state.selectedRoute,
  );

  if (filtered.length === 0) {
    body.innerHTML = '<tr><td colspan="7" class="muted">No vehicles for this selection.</td></tr>';
    return;
  }

  for (const v of filtered) {
    const presence = vehiclePresence(v);
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td><strong>${v.vehicleId}</strong></td>
      <td>${v.routeId || ''}</td>
      <td>${presence}</td>
      <td>${v.speedKmh == null ? '—' : `${v.speedKmh} km/h`}</td>
      <td>${occupancyLabel(v)}${v.occupancy ? ` (${v.occupancy.estimatedLoad}/${(v.occupancy.capacity || 12) + (v.occupancy.standingAllowance ?? 3)} · ${formatAge(v.occupancy.updatedAt || v.occupancy.updated_at)})` : ''}</td>
      <td>${formatAge(v.lastSeen)}</td>
      <td>${v.source || ''}</td>`;
    body.appendChild(tr);
  }
}

function upsertHazard(hazard) {
  const idx = state.hazards.findIndex(h => h.hazard_id === hazard.hazard_id);
  if (idx >= 0) state.hazards[idx] = hazard;
  else state.hazards.push(hazard);
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function hazardTypeLabel(type) {
  return String(type || 'hazard').replace(/_/g, ' ');
}

function renderHazards() {
  layers.hazards.clearLayers();
  for (const hazard of state.hazards) {
    if (typeof hazard.lat !== 'number' || typeof hazard.lng !== 'number') continue;
    const cleared = Boolean(hazard.cleared_at || hazard.clearedAt);
    const type = hazard.type || 'accident';
    const severity = hazard.severity || 'moderate';
    const confirmationCount = hazard.confirmation_count ?? hazard.confirmationCount ?? 0;
    const recordedAt = hazard.recorded_at || hazard.recordedAt;
    const color = cleared ? '#94a3b8' : (HAZARD_COLORS[type] || '#ef4444');
    const marker = L.circleMarker([hazard.lat, hazard.lng], {
      radius: 9,
      color,
      weight: 3,
      fillColor: color,
      fillOpacity: cleared ? 0.25 : 0.75,
    });
    marker.bindPopup(
      `<strong>${escapeHtml(hazardTypeLabel(type))}</strong><br>Severity: <b>${escapeHtml(severity)}</b><br>State: <b>${cleared ? 'cleared' : 'active'}</b><br>Confirmations: ${confirmationCount}<br>Route segment: ${escapeHtml(hazard.route_segment_id || hazard.routeSegmentId || 'unknown')}<br>Update age: ${formatAge(recordedAt)}${hazard.cleared_at || hazard.clearedAt ? `<br>Cleared ${formatAge(hazard.cleared_at || hazard.clearedAt)}` : ''}`,
    );
    marker.addTo(layers.hazards);
  }
}

function renderVehicles() {
  layers.vehicles.clearLayers();
  for (const v of state.vehicles.values()) {
    if (state.selectedRoute !== 'ALL' && v.routeId !== state.selectedRoute) continue;
    const isFull = v.status === 'full';
    const marker = L.circleMarker([v.lat, v.lng], {
      radius: 8,
      color: '#ffffff',
      weight: 2,
      fillColor: isFull ? '#fd6b0a' : '#026b6b',
      fillOpacity: 0.95,
    });
    marker.bindPopup(
      `<strong>${v.vehicleId}</strong> (${v.routeId})<br>Status: <b>${v.status}</b><br>Occupancy: <b>${occupancyLabel(v)}</b>${v.occupancy ? ` ${v.occupancy.estimatedLoad}/${(v.occupancy.capacity || 12) + (v.occupancy.standingAllowance ?? 3)} · ${formatAge(v.occupancy.updatedAt || v.occupancy.updated_at)}` : ''}<br>Speed: ${v.speedKmh} km/h<br>Source: ${v.source}<br>Last seen: ${formatAge(v.lastSeen)}`,
    );
    marker.addTo(layers.vehicles);
  }
  renderFleet();
}

// --- SMS dispatch log -------------------------------------------------------

function renderSmsLog(messages) {
  const body = document.getElementById('smsLogBody');
  const updatedEl = document.getElementById('smsLogUpdated');
  if (!body) return;

  body.innerHTML = '';
  if (updatedEl) updatedEl.textContent = `${messages.length} shown`;

  if (messages.length === 0) {
    body.innerHTML = '<tr><td colspan="5" class="muted">No SMS sent.</td></tr>';
    return;
  }

  for (const m of messages) {
    const tr = document.createElement('tr');
    const when = m.createdAt
      ? new Date(m.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : '';
    tr.innerHTML = `
      <td>${when}</td>
      <td>${m.alertId || ''}${m.kind ? ` ${m.kind}` : ''}</td>
      <td>${m.routeId || ''}</td>
      <td>${m.status}${m.error ? ` — ${m.error}` : ''}</td>
      <td>${m.recipientMasked || ''}</td>`;
    body.appendChild(tr);
  }
}

async function loadSmsLog() {
  if (state.mode !== 'live') {
    renderSmsLog([]);
    return;
  }
  try {
    const base = state.baseUrl.replace(/\/$/, '');
    const res = await fetchJson(`${base}/api/v1/sms/log?limit=50`);
    renderSmsLog(res.messages || []);
  } catch (err) {
    console.error('Failed to load SMS log:', err);
  }
}

function renderAlerts() {
  const listEl = document.getElementById('alertsList');
  const updatedEl = document.getElementById('alertsUpdated');
  const filtered = state.alerts.filter(
    a => state.selectedRoute === 'ALL' || a.routeId === state.selectedRoute,
  );

  updatedEl.textContent = `${filtered.length} shown`;
  listEl.innerHTML = '';

  if (filtered.length === 0) {
    listEl.innerHTML = '<li class="muted">No alerts for this selection.</li>';
    return;
  }

  for (const a of filtered) {
    const li = document.createElement('li');
    li.className = `alert-item ${a.kind}`;
    const timeStr = new Date(a.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    li.innerHTML = `
      <div class="alert-meta">
        <span>${a.routeId} · ${a.kind.toUpperCase()}${a.subtype ? ` (${a.subtype})` : ''}</span>
        <span>${timeStr}</span>
      </div>
      <div class="alert-msg">${a.message}</div>
    `;
    li.addEventListener('click', () => {
      if (typeof a.lat === 'number' && typeof a.lng === 'number') {
        map.setView([a.lat, a.lng], 15);
      }
    });
    listEl.appendChild(li);
  }
}

function renderBusyStops() {
  const tbody = document.getElementById('busyStopsBody');
  const filtered = state.busyStops
    .filter(s => state.selectedRoute === 'ALL' || s.stopId.startsWith(`${state.selectedRoute}-`))
    .slice()
    .sort((a, b) => b.boardings - a.boardings);

  tbody.innerHTML = '';
  for (const s of filtered) {
    const routeId = s.stopId.split('-')[0];
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td><strong>${s.name}</strong> <span class="muted">(${s.stopId})</span></td>
      <td>${routeId}</td>
      <td>${s.boardings.toLocaleString()}</td>
      <td>${Math.round(s.cashShare * 100)}%</td>
      <td>${s.fullReports}</td>
    `;
    tbody.appendChild(tr);
  }
}

function renderPeakHours() {
  const container = document.getElementById('peakHoursChart');
  const maxBoardings = Math.max(1, ...state.peakHours.map(h => h.boardings));
  container.innerHTML = '';

  for (const h of state.peakHours) {
    const pct = Math.round((h.boardings / maxBoardings) * 100);
    const isSlow = h.avgSpeedKmh < 15;
    const row = document.createElement('div');
    row.className = 'peak-row';
    row.innerHTML = `
      <span>${String(h.hour).padStart(2, '0')}:00</span>
      <div class="peak-bar-track">
        <div class="peak-bar-fill ${isSlow ? 'slow' : ''}" style="width: ${pct}%"></div>
      </div>
      <span class="muted">${h.boardings} · ${h.avgSpeedKmh} km/h</span>
    `;
    container.appendChild(row);
  }
}

function renderKpis() {
  const vehicles = Array.from(state.vehicles.values()).filter(
    v => state.selectedRoute === 'ALL' || v.routeId === state.selectedRoute,
  );
  const fullCount = vehicles.filter(v => v.status === 'full').length;
  document.getElementById('kpiVehicles').textContent = vehicles.length;
  document.getElementById('kpiVehiclesSub').textContent = `${fullCount} full · ${vehicles.length - fullCount} seats available`;

  const segments = state.segments.filter(
    s => state.selectedRoute === 'ALL' || s.routeId === state.selectedRoute,
  );
  const congestedCount = segments.filter(s => s.status === 'congested').length;
  const slowCount = segments.filter(s => s.status === 'slow').length;
  document.getElementById('kpiCongested').textContent = congestedCount;
  document.getElementById('kpiCongestedSub').textContent = `${slowCount} slow · ${segments.length} total`;

  const alerts = state.alerts.filter(
    a => state.selectedRoute === 'ALL' || a.routeId === state.selectedRoute,
  );
  document.getElementById('kpiAlerts').textContent = alerts.length;

  const stops = state.busyStops.filter(
    s => state.selectedRoute === 'ALL' || s.stopId.startsWith(`${state.selectedRoute}-`),
  );
  const totalBoardings = stops.reduce((acc, s) => acc + s.boardings, 0);
  const weightedCash = stops.reduce((acc, s) => acc + s.boardings * s.cashShare, 0);
  const cashPct = totalBoardings > 0 ? Math.round((weightedCash / totalBoardings) * 100) : 0;
  document.getElementById('kpiBoardings').textContent = totalBoardings.toLocaleString();
  document.getElementById('kpiCashShare').textContent = `Cash share: ${cashPct}%`;
}

function renderAll() {
  renderRoutesAndSegments();
  renderCongestionList();
  renderHazards();
  renderVehicles();
  renderFleet();
  renderAlerts();
  renderBusyStops();
  renderPeakHours();
  renderKpis();
  loadSmsLog();
}

// --- Event Listeners ---
setInterval(() => {
  if (state.mode === 'live') {
    loadAllData();
  } else {
    renderFleet();
    renderHazards();
  }
}, 5000);
routeFilterEl.addEventListener('change', () => {
  state.selectedRoute = routeFilterEl.value;
  if (state.mode === 'live') {
    loadAllData();
  } else {
    renderAll();
  }
});

modeSelectEl.addEventListener('change', () => {
  state.mode = modeSelectEl.value;
  if (state.mode === 'live') {
    apiUrlWrapEl.classList.remove('hidden');
    state.baseUrl = apiBaseUrlEl.value.trim() || 'http://localhost:3000';
    loadAllData();
    connectSocket();
  } else {
    apiUrlWrapEl.classList.add('hidden');
    disconnectSocket();
    loadAllData();
  }
});

connectBtnEl.addEventListener('click', () => {
  state.baseUrl = apiBaseUrlEl.value.trim() || 'http://localhost:3000';
  loadAllData();
  connectSocket();
});

// Support URL query params: ?mode=live&api=http://localhost:3000
const params = new URLSearchParams(window.location.search);
if (params.get('mode') === 'live') {
  state.mode = 'live';
  modeSelectEl.value = 'live';
  apiUrlWrapEl.classList.remove('hidden');
  if (params.get('api')) {
    state.baseUrl = params.get('api');
    apiBaseUrlEl.value = state.baseUrl;
  }
  connectSocket();
}

loadAllData();
