/**
 * 配置加载与启动前校验。
 * 原则：缺关键配置就立刻退出，不要让服务带着半套密钥跑起来。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 极简 .env 解析：KEY=VALUE，# 开头为注释，支持引号包裹 */
function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    // 已存在的环境变量优先（systemd / docker 注入的值不被文件覆盖）
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
loadDotEnv(path.join(root, '.env'));

const env = process.env;

function readSecret(value, filePath) {
  if (filePath) {
    try {
      return fs.readFileSync(filePath, 'utf8').trim();
    } catch (e) {
      throw new Error(`无法读取密钥文件 ${filePath}: ${e.code || e.message}`);
    }
  }
  return value ? value.replace(/\\n/g, '\n').trim() : '';
}

function bool(v, def = false) {
  if (v === undefined || v === '') return def;
  return v === '1' || v.toLowerCase() === 'true';
}

function int(v, def) {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

/**
 * 解析财务操作人：`姓名:口令,姓名:口令`
 * 口令短于 16 位直接丢弃（弱口令等于没有审批）。
 */
function parseOperators(raw) {
  const map = new Map();
  for (const part of String(raw || '').split(',')) {
    const idx = part.indexOf(':');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const token = part.slice(idx + 1).trim();
    if (name && token.length >= 16) map.set(name, token);
  }
  return map;
}

const config = {
  env: env.NODE_ENV || 'development',
  port: int(env.PORT, 8787),
  logLevel: env.LOG_LEVEL || 'info',
  mock: bool(env.PAY_MOCK, false),

  publicBaseUrl: (env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
  allowedOrigins: (env.ALLOWED_ORIGIN || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),

  cloud: {
    endpoint: (env.CLOUD_ENDPOINT || '').replace(/\/+$/, ''),
    publishableKey: env.PUBLISHABLE_KEY || '',
    serviceKey: env.DB_SERVICE_KEY || '',
  },

  orderTtlMinutes: int(env.ORDER_TTL_MINUTES, 15),

  /**
   * 税务口径。定价含税，订单金额即价税合计。
   * 一般纳税人信息技术服务 6%；小规模纳税人 3%（2027 年前减按 1% 征收率，
   * 但开票税率仍按 3% 显示）。切换身份只改这个值，代码不动。
   */
  tax: {
    rate: Number(env.TAX_RATE || 0.06),
    taxpayer: env.TAXPAYER_TYPE || 'general',
  },

  // 退款双人复核的操作人名单（姓名 -> 口令）
  finance: {
    operators: parseOperators(env.FINANCE_OPERATORS),
  },

  wechat: {
    mchid: env.WX_MCHID || '',
    appid: env.WX_APPID || '',
    apiV3Key: env.WX_API_V3_KEY || '',
    serialNo: env.WX_SERIAL_NO || '',
    privateKey: readSecret(env.WX_PRIVATE_KEY, env.WX_PRIVATE_KEY_PATH),
    platformPublicKey: readSecret(env.WX_PLATFORM_PUBLIC_KEY, env.WX_PLATFORM_PUBLIC_KEY_PATH),
    publicKeyId: env.WX_PUBLIC_KEY_ID || '',
    enabled: false,
  },

  alipay: {
    appid: env.ALI_APPID || '',
    privateKey: readSecret(env.ALI_PRIVATE_KEY, env.ALI_PRIVATE_KEY_PATH),
    publicKey: readSecret(env.ALI_PUBLIC_KEY, env.ALI_PUBLIC_KEY_PATH),
    gateway: env.ALI_GATEWAY || 'https://openapi.alipay.com/gateway.do',
    enabled: false,
  },
};

config.wechat.enabled = Boolean(
  config.wechat.mchid && config.wechat.appid && config.wechat.apiV3Key &&
  config.wechat.serialNo && config.wechat.privateKey && config.wechat.platformPublicKey
);

config.alipay.enabled = Boolean(
  config.alipay.appid && config.alipay.privateKey && config.alipay.publicKey
);

/** 启动自检：致命问题直接抛，服务不该带着残缺配置对外提供支付 */
export function assertConfig() {
  const fatal = [];
  const warn = [];

  if (!config.cloud.endpoint) fatal.push('CLOUD_ENDPOINT 未配置');
  if (!config.cloud.publishableKey) fatal.push('PUBLISHABLE_KEY 未配置');
  if (!config.publicBaseUrl) fatal.push('PUBLIC_BASE_URL 未配置');
  if (!/^https:\/\//.test(config.publicBaseUrl) && !config.mock) {
    fatal.push('PUBLIC_BASE_URL 必须是 https://，支付渠道不接受 http 回调');
  }
  if (!config.mock && !config.cloud.serviceKey) {
    fatal.push('DB_SERVICE_KEY 未配置，回调无法入账（本地联调可设 PAY_MOCK=1）');
  }
  if (!config.mock && config.finance.operators.size < 2) {
    fatal.push(
      `FINANCE_OPERATORS 至少需要两人才能满足双人复核，当前 ${config.finance.operators.size} 人`
    );
  }
  if (!config.wechat.enabled && !config.alipay.enabled && !config.mock) {
    fatal.push('微信支付与支付宝都未配置完整，至少配通一家');
  }
  if (config.wechat.enabled && config.wechat.apiV3Key.length !== 32) {
    fatal.push('WX_API_V3_KEY 必须是 32 位');
  }
  if (!(config.tax.rate > 0 && config.tax.rate < 1)) {
    fatal.push(`TAX_RATE 不合法：${config.tax.rate}，一般纳税人应为 0.06`);
  }
  if (!['general', 'small'].includes(config.tax.taxpayer)) {
    fatal.push(`TAXPAYER_TYPE 只能是 general 或 small，当前 ${config.tax.taxpayer}`);
  }

  if (fatal.length) {
    throw new Error('配置校验失败:\n  - ' + fatal.join('\n  - '));
  }
  return warn;
}

export default config;
