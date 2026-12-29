/**
 * 云数据库访问层。
 *
 * 权限模型（很重要，别改乱）：
 *   - 用户态操作（下单、回填二维码、查状态）→ 透传用户 JWT，
 *     沿用数据库里的 RLS 与 auth.uid()，服务端不放大任何权限。
 *   - 渠道回调入账 → 用 service key，因为此时没有用户身份。
 *     只有 px_settle_order 这一个 RPC 允许服务端角色调用。
 */
import config from './config.js';
import { httpError } from './http.js';

const TIMEOUT = 10_000;

function apiBase() {
  if (!config.cloud.endpoint) throw new Error('CLOUD_ENDPOINT 未配置');
  return `${config.cloud.endpoint}/database/rest`;
}

async function request(path, { method = 'GET', jwt, body, headers = {} } = {}) {
  const token = jwt || config.cloud.publishableKey;
  const url = apiBase() + path;

  let res;
  try {
    res = await fetch(url, {
      method,
      headers: {
        'x-wb-webapp-access-key': config.cloud.publishableKey,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT),
    });
  } catch (err) {
    throw httpError(502, 'db_unreachable', `数据库连接失败: ${err.message}`);
  }

  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }

  if (!res.ok) {
    const message = (data && (data.message || data.error)) || `HTTP ${res.status}`;
    const err = httpError(502, 'db_error', message);
    err.dbCode = data && data.code;
    err.dbStatus = res.status;
    throw err;
  }
  return data;
}

/** 以用户身份调用 RPC */
export function rpcAsUser(fn, args, jwt) {
  if (!jwt) throw httpError(401, 'unauthorized', '缺少用户令牌');
  return request(`/rpc/${fn}`, { method: 'POST', jwt, body: args });
}

/** 以服务端身份调用 RPC —— 仅限回调入账等无用户上下文的场景 */
export function rpcAsService(fn, args) {
  if (!config.cloud.serviceKey) {
    throw httpError(503, 'service_key_missing', 'DB_SERVICE_KEY 未配置，无法入账');
  }
  return request(`/rpc/${fn}`, { method: 'POST', jwt: config.cloud.serviceKey, body: args });
}

/** 以用户身份查询表（受 RLS 约束） */
export async function selectAsUser(table, query, jwt) {
  if (!jwt) throw httpError(401, 'unauthorized', '缺少用户令牌');
  const rows = await request(`/${table}?${query}`, { jwt });
  return Array.isArray(rows) ? rows : [];
}

/** 以服务端身份查询表（service_role 绕过 RLS，仅供退款等后台流程） */
export async function selectAsService(table, query) {
  if (!config.cloud.serviceKey) {
    throw httpError(503, 'service_key_missing', 'DB_SERVICE_KEY 未配置');
  }
  const rows = await request(`/${table}?${query}`, { jwt: config.cloud.serviceKey });
  return Array.isArray(rows) ? rows : [];
}

/** 以服务端身份插入一行，返回插入结果 */
export async function insertAsService(table, row) {
  if (!config.cloud.serviceKey) {
    throw httpError(503, 'service_key_missing', 'DB_SERVICE_KEY 未配置');
  }
  return request(`/${table}`, {
    method: 'POST',
    jwt: config.cloud.serviceKey,
    body: Array.isArray(row) ? row : [row],
    headers: { Prefer: 'return=representation' },
  });
}

/**
 * 以服务端身份更新，返回被更新的行。
 * 返回空数组说明条件不成立（比如状态已被别人改掉），调用方据此做并发控制。
 */
export async function updateAsService(table, query, patch) {
  if (!config.cloud.serviceKey) {
    throw httpError(503, 'service_key_missing', 'DB_SERVICE_KEY 未配置');
  }
  return request(`/${table}?${query}`, {
    method: 'PATCH',
    jwt: config.cloud.serviceKey,
    body: patch,
    headers: { Prefer: 'return=representation' },
  });
}

/** 启动自检：确认云数据库可达 */
export async function ping() {
  await request('/billing_skus?select=sku&limit=1', {
    jwt: config.cloud.serviceKey || config.cloud.publishableKey,
  });
  return true;
}
