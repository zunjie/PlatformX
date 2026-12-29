/**
 * 结构化日志。单行 JSON 到 stdout，交给 journald / 云日志采集。
 * 敏感字段一律脱敏，日志里不允许出现密钥、完整签名。
 */
import config from './config.js';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = LEVELS[config.logLevel] ?? LEVELS.info;

const SENSITIVE = /(key|secret|token|signature|private|password|apikey|authorization)/i;

export function mask(value) {
  if (typeof value !== 'string') return value;
  if (value.length <= 8) return '***';
  return value.slice(0, 4) + '***' + value.slice(-4);
}

function clean(obj, depth = 0) {
  if (obj === null || typeof obj !== 'object' || depth > 4) return obj;
  if (Array.isArray(obj)) return obj.map((v) => clean(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = SENSITIVE.test(k) ? mask(String(v)) : clean(v, depth + 1);
  }
  return out;
}

function emit(level, msg, fields) {
  if (LEVELS[level] < threshold) return;
  const line = {
    ts: new Date().toISOString(),
    level,
    msg,
    ...(fields ? clean(fields) : {}),
  };
  const text = JSON.stringify(line);
  if (level === 'error') process.stderr.write(text + '\n');
  else process.stdout.write(text + '\n');
}

export const logger = {
  debug: (msg, f) => emit('debug', msg, f),
  info: (msg, f) => emit('info', msg, f),
  warn: (msg, f) => emit('warn', msg, f),
  error: (msg, f) => emit('error', msg, f),
};

export default logger;
