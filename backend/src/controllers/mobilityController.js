// JxtTap 2.0: read endpoints for the dashboard (API_CONTRACT.md section 5)
const pool = require('../db');
const network = require('../services/network');
const congestion = require('../services/congestion');
const hazards = require('../services/hazards');
const { toApiAlert } = require('../services/alerts');
const occupancy = require('../services/occupancy');

// Hours in peak-hours stats are shown in the pilot city's local time
const LOCAL_TIMEZONE = process.env.LOCAL_TIMEZONE || 'Africa/Addis_Ababa';

const isDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

// from/to are dates (YYYY-MM-DD), both inclusive; default = the last 7 days
function dateRange(query) {
  const today = new Date().toISOString().slice(0, 10);
  const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  return {
    from: isDate(query.from) ? query.from : weekAgo,
    to: isDate(query.to) ? query.to : today,
  };
}

// GET /api/v1/routes — the shared routes.geojson
const getRoutes = (req, res) => {
  res.json(network.getGeoJson());
};

// GET /api/v1/segments/status — latest congestion status per segment
const getSegmentsStatus = async (req, res) => {
  try {
    const current = congestion.getStatus();
    let roadQuality = new Map();
    try {
      roadQuality = await hazards.getRoadQualityBySegment();
    } catch (err) {
      console.error('Failed to read road quality:', err.message);
    }
    const segments = current.segments.map(segment => {
      const quality = roadQuality.get(segment.segmentId) || {
        road_quality: 'unknown',
        roadQuality: 'unknown',
        road_quality_score: 0,
        roadQualityScore: 0,
        road_quality_sample_count: 0,
        roadQualitySampleCount: 0,
        sample_count: 0,
        sampleCount: 0,
        road_quality_last_updated_at: null,
        roadQualityLastUpdatedAt: null,
      };
      return { ...segment, ...quality };
    });
    return res.json({ ...current, segments });
  } catch (err) {
    console.error('Failed to get segments status:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
};

// GET /api/v1/vehicles — latest position and full/seats status of each active bus
const getVehicles = async (req, res) => {
  try {
    const positions = await pool.query(
      `SELECT DISTINCT ON (vehicle_id)
              vehicle_id, route_id, speed_kmh, recorded_at, source,
               ST_Y(geom::geometry) AS lat, ST_X(geom::geometry) AS lng
       FROM location_pings
       ORDER BY vehicle_id, recorded_at DESC, id DESC`,
      [],
    );

    const occupancyRows = await occupancy.getAllOccupancy();
    const occupancyByVehicle = new Map(occupancyRows.map(row => [row.vehicleId, row]));

    res.json({
      vehicles: positions.rows.map(r => ({
        vehicleId: r.vehicle_id,
        routeId: r.route_id,
        lat: r.lat,
        lng: r.lng,
        speedKmh: r.speed_kmh,
        status: occupancyByVehicle.get(r.vehicle_id)?.state === 'full' ? 'full' : 'seats_available',
        occupancy: occupancyByVehicle.get(r.vehicle_id) || null,
        lastSeen: r.recorded_at,
        source: r.source,
      })),
    });
  } catch (err) {
    console.error('Failed to get vehicles:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// GET /api/v1/alerts?since=ISO — newest first, last 24 hours by default
const getAlerts = async (req, res) => {
  const since = req.query.since && !Number.isNaN(Date.parse(req.query.since))
    ? req.query.since
    : new Date(Date.now() - 86400000).toISOString();

  try {
    const result = await pool.query(
      `SELECT id, kind, subtype, route_id, segment_id,
              ST_Y(geom::geometry) AS lat, ST_X(geom::geometry) AS lng, message, created_at
       FROM alerts
       WHERE created_at >= $1
       ORDER BY created_at DESC
       LIMIT 50`,
      [since],
    );
    res.json({ alerts: result.rows.map(toApiAlert) });
  } catch (err) {
    console.error('Failed to get alerts:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// GET /api/v1/stats/busy-stops?routeId=R1&from=YYYY-MM-DD&to=YYYY-MM-DD
const getBusyStops = async (req, res) => {
  const { from, to } = dateRange(req.query);
  const routeId = req.query.routeId || null;

  try {
    const result = await pool.query(
      `SELECT stop_id,
              COUNT(*) FILTER (WHERE type IN ('tap', 'cash_fare')) AS boardings,
              COUNT(*) FILTER (WHERE type = 'cash_fare') AS cash,
              COUNT(*) FILTER (WHERE type = 'full') AS full_reports
       FROM trip_events
       WHERE stop_id IS NOT NULL
         AND ($1::text IS NULL OR route_id = $1)
         AND recorded_at >= $2::date
         AND recorded_at < $3::date + 1
       GROUP BY stop_id
       ORDER BY boardings DESC`,
      [routeId, from, to],
    );

    res.json({
      stops: result.rows.map(r => {
        const boardings = Number(r.boardings);
        return {
          stopId: r.stop_id,
          name: network.getStop(r.stop_id)?.name || r.stop_id,
          boardings,
          cashShare: boardings > 0 ? Number((Number(r.cash) / boardings).toFixed(2)) : 0,
          fullReports: Number(r.full_reports),
        };
      }),
    });
  } catch (err) {
    console.error('Failed to get busy stops:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// GET /api/v1/stats/peak-hours?routeId=R1&from=YYYY-MM-DD&to=YYYY-MM-DD
const getPeakHours = async (req, res) => {
  const { from, to } = dateRange(req.query);
  const routeId = req.query.routeId || null;

  try {
    const events = await pool.query(
      `SELECT EXTRACT(HOUR FROM recorded_at AT TIME ZONE $4)::int AS hour,
              COUNT(*) FILTER (WHERE type IN ('tap', 'cash_fare')) AS boardings,
              COUNT(*) FILTER (WHERE type = 'full') AS full_reports
       FROM trip_events
       WHERE ($1::text IS NULL OR route_id = $1)
         AND recorded_at >= $2::date
         AND recorded_at < $3::date + 1
       GROUP BY 1`,
      [routeId, from, to, LOCAL_TIMEZONE],
    );

    const speeds = await pool.query(
      `SELECT EXTRACT(HOUR FROM recorded_at AT TIME ZONE $4)::int AS hour,
              AVG(speed_kmh) AS avg_speed
       FROM location_pings
       WHERE ($1::text IS NULL OR route_id = $1)
         AND recorded_at >= $2::date
         AND recorded_at < $3::date + 1
         AND speed_kmh IS NOT NULL
       GROUP BY 1`,
      [routeId, from, to, LOCAL_TIMEZONE],
    );

    const byHour = new Map();
    for (const r of events.rows) {
      byHour.set(r.hour, {
        hour: r.hour,
        boardings: Number(r.boardings),
        fullReports: Number(r.full_reports),
        avgSpeedKmh: null,
      });
    }
    for (const r of speeds.rows) {
      const entry = byHour.get(r.hour) || { hour: r.hour, boardings: 0, fullReports: 0 };
      entry.avgSpeedKmh = Number(Number(r.avg_speed).toFixed(1));
      byHour.set(r.hour, entry);
    }

    res.json({ hours: Array.from(byHour.values()).sort((a, b) => a.hour - b.hour) });
  } catch (err) {
    console.error('Failed to get peak hours:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

module.exports = {
  getRoutes,
  getSegmentsStatus,
  getVehicles,
  getAlerts,
  getBusyStops,
  getPeakHours,
};
