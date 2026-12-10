const express = require('express');
const router = express.Router();
const pool = require('../db');

router.get('/congestion/history', async (req, res) => {
  try {
    const { segmentId, routeId } = req.query;
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const params = [];
    const filters = [];

    if (segmentId) {
      params.push(String(segmentId));
      filters.push(`segment_id = $${params.length}`);
    }
    if (routeId) {
      params.push(String(routeId));
      filters.push(`route_id = $${params.length}`);
    }
    params.push(limit);

    const result = await pool.query(
      `SELECT id, segment_id, route_id, event_type, from_state, to_state, severity,
              avg_speed_kmh, baseline_speed_kmh, vehicle_count, duration_ms, created_at
       FROM segment_state_history
       ${filters.length ? `WHERE ${filters.join(' AND ')}` : ''}
       ORDER BY created_at DESC
       LIMIT $${params.length}`,
      params,
    );

    return res.json({
      history: result.rows.map(row => ({
        id: row.id,
        segmentId: row.segment_id,
        routeId: row.route_id,
        eventType: row.event_type,
        fromState: row.from_state,
        toState: row.to_state,
        severity: row.severity,
        avgSpeedKmh: row.avg_speed_kmh == null ? null : Number(row.avg_speed_kmh),
        baselineSpeedKmh: row.baseline_speed_kmh == null ? null : Number(row.baseline_speed_kmh),
        vehicleCount: row.vehicle_count,
        durationMs: Number(row.duration_ms || 0),
        createdAt: row.created_at,
      })),
    });
  } catch (err) {
    console.error('Failed to read congestion history:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
