// Counts wrong tokens per address, for the guess limit in server.mjs. An
// address with `max` wrong tries inside `windowMs` is locked until the oldest
// of them is older than that. Addresses with nothing recent are forgotten, so
// the list cannot grow without end. The clock can be passed in for tests.

export function makeLimiter({ max = 10, windowMs = 60000, sweepMs = 15000, maxKeys = 5000, now = Date.now } = {}) {
  const fails = new Map(); // address -> times of recent wrong tries
  let sweptAt = 0;
  const recent = (key) => (fails.get(key) || []).filter((t) => t > now() - windowMs);
  return {
    locked: (key) => recent(key).length >= max,
    fail(key) {
      const t = now();
      fails.set(key, [...recent(key), t]);
      if (t - sweptAt > sweepMs || fails.size > maxKeys) {
        sweptAt = t;
        for (const [k, v] of fails) if (!v.some((x) => x > t - windowMs)) fails.delete(k);
      }
    },
    size: () => fails.size,
  };
}
