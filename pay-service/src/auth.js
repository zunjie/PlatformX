/**
 * 用户身份校验：把前端的 access token 交给云端 auth 校验，拿到 user id。
 * 带 60 秒缓存，避免轮询把 auth 服务打满。
 */
import config from './config.js';
import { logger } from './logger.js';

const CACHE_TTL = 60_000;
const CACHE_MAX = 2000;
const cache = new Map();

function prune() {
  if (cache.size <= CACHE_MAX) return;
  const now = Date.now();
  for (const [k, v] of cache) {
    if (v.expires < now) cache.delete(k);
  }
  // 仍然超限就丢掉最早的一半
  if (cache.size > CACHE_MAX) {
    let i = 0;
    for (const k of cache.keys()) {
      cache.delete(k);
      if (++i > CACHE_MAX / 2) break;
    }
  }
}

export function extractToken(req) {
  const header = req.headers.authorization || '';
  const m = header.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

export async function verifyUser(token) {
  if (!token) return null;

  const hit = cache.get(token);
  if (hit && hit.expires > Date.now()) return hit.user;

  let res;
  try {
    res = await fetch(`${config.cloud.endpoint}/auth/v1/user`, {
      headers: {
        'x-wb-webapp-access-key': config.cloud.publishableKey,
        Authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(8000),
    });
  } catch (err) {
    logger.warn('auth_unreachable', { message: err.message });
    return null;
  }

  if (!res.ok) {
    cache.set(token, { user: null, expires: Date.now() + 10_000 });
    return null;
  }

  const data = await res.json().catch(() => null);
  const id = data && (data.id || (data.user && data.user.id));
  if (!id) return null;

  const user = { id, email: data.email || (data.user && data.user.email) || '' };
  cache.set(token, { user, expires: Date.now() + CACHE_TTL });
  prune();
  return user;
}

/** 要求登录，未登录抛 401 */
export async function requireUser(req) {
  const token = extractToken(req);
  const user = await verifyUser(token);
  if (!user) {
    const err = new Error('请先登录');
    err.status = 401;
    err.code = 'login_required';
    throw err;
  }
  return { user, token };
}

export function clearAuthCache() {
  cache.clear();
}
