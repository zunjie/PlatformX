/**
 * 极简 HTTP 层：路由 + CORS + 原始请求体读取。
 * 不引框架，是因为这里只有 6 个路由，且回调必须拿到原始字节做验签，
 * 手写反而比在框架里关掉 body parser 更不容易出错。
 */
import config from './config.js';
import { logger } from './logger.js';

const MAX_BODY = 256 * 1024;

export function createRouter() {
  const routes = [];

  function add(method, path, handler) {
    routes.push({ method, path, handler });
  }

  function applyCors(req, res) {
    const origin = req.headers.origin;
    if (origin && config.allowedOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Internal-Token');
    res.setHeader('Access-Control-Max-Age', '86400');
  }

  async function handle(req, res) {
    applyCors(req, res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }

    const url = new URL(req.url, 'http://internal');
    const route = routes.find((r) => r.method === req.method && r.path === url.pathname);

    if (!route) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }

    const started = Date.now();
    try {
      await route.handler(req, res, url);
    } catch (err) {
      const status = err.status || 500;
      if (status >= 500) {
        logger.error('request_failed', {
          path: url.pathname,
          method: req.method,
          message: err.message,
          stack: config.env === 'production' ? undefined : err.stack,
        });
      } else {
        logger.warn('request_rejected', { path: url.pathname, status, message: err.message });
      }
      if (!res.headersSent) {
        sendJson(res, status, { error: err.code || 'internal_error', message: err.message });
      }
    } finally {
      logger.debug('request_done', {
        method: req.method,
        path: url.pathname,
        ms: Date.now() - started,
        status: res.statusCode,
      });
    }
  }

  return { add, handle };
}

export function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

export function sendText(res, status, text) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

/** 读取原始请求体。回调验签必须基于未解析的原始字节。 */
export function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('请求体过大'), { status: 413, code: 'payload_too_large' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw Object.assign(new Error('请求体不是合法 JSON'), { status: 400, code: 'bad_json' });
  }
}

export function httpError(status, code, message) {
  return Object.assign(new Error(message || code), { status, code });
}
