/**
 * 单机限流。多实例部署时要换成 Redis，否则每个实例各限各的。
 * 这里用固定窗口 + 惰性清理，够单机用。
 */
const buckets = new Map();
let lastSweep = Date.now();

function sweep(now) {
  if (now - lastSweep < 60_000) return;
  lastSweep = now;
  for (const [key, b] of buckets) {
    if (b.resetAt < now) buckets.delete(key);
  }
}

/**
 * @param {string} key      限流维度，如 `create:${userId}`
 * @param {number} limit    窗口内允许次数
 * @param {number} windowMs 窗口长度
 */
export function consume(key, limit, windowMs) {
  const now = Date.now();
  sweep(now);

  let b = buckets.get(key);
  if (!b || b.resetAt <= now) {
    b = { count: 0, resetAt: now + windowMs };
    buckets.set(key, b);
  }
  b.count += 1;

  if (b.count > limit) {
    const retryAfter = Math.ceil((b.resetAt - now) / 1000);
    const err = new Error(`请求过于频繁，请 ${retryAfter} 秒后再试`);
    err.status = 429;
    err.code = 'rate_limited';
    err.retryAfter = retryAfter;
    throw err;
  }
  return b.count;
}
