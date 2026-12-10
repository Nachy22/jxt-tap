// Small in-memory sliding-window limiter. Good enough for one backend
// instance; swap for a shared store if the API is scaled out.
const buckets = new Map(); // key -> number[] (request times)

function clientKey(req) {
  if (req.device) return `device:${req.device.id}`;
  return `ip:${req.ip || req.socket?.remoteAddress || 'unknown'}`;
}

function rateLimit({ windowMs = 60_000, max = 120, scope = '' } = {}) {
  return (req, res, next) => {
    const key = `${scope}:${clientKey(req)}`;
    const now = Date.now();
    const recent = (buckets.get(key) || []).filter(t => now - t < windowMs);

    if (recent.length >= max) {
      res.set('Retry-After', String(Math.ceil(windowMs / 1000)));
      return res.status(429).json({ error: 'Too many requests, slow down' });
    }

    recent.push(now);
    buckets.set(key, recent);
    return next();
  };
}

// Drop stale buckets now and then so the map does not grow forever.
setInterval(() => {
  const cutoff = Date.now() - 10 * 60_000;
  for (const [key, times] of buckets) {
    if (times.length === 0 || times[times.length - 1] < cutoff) buckets.delete(key);
  }
}, 10 * 60_000).unref();

module.exports = { rateLimit };
