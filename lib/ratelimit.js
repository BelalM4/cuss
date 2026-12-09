// Small in-memory rate limiter (one server instance, so memory is enough).
// Keyed by signed-in student when known (a whole campus can share one IP), else IP; Render sits behind a proxy, so server.js trusts it.
export function rateLimit({ windowMs, max, message = "Too many requests. Wait a minute and try again.", key = (req) => req.ip }) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [key, h] of hits) if (h.reset <= now) hits.delete(key);
  }, windowMs).unref();
  return (req, res, next) => {
    const id = key(req) || "unknown";
    const now = Date.now();
    let h = hits.get(id);
    if (!h || h.reset <= now) {
      h = { count: 0, reset: now + windowMs };
      hits.set(id, h);
    }
    h.count++;
    if (h.count > max) {
      res.set("Retry-After", String(Math.ceil((h.reset - now) / 1000)));
      return res.status(429).json({ error: message });
    }
    next();
  };
}
