/**
 * 微信支付 APIv3（Native 扫码）
 *
 * 签名：SHA256-RSA2048，用商户 API 私钥。
 * 验签：用「微信支付公钥」验证回调，公钥模式是新商户的默认方式。
 * 解密：回调 resource 用 APIv3 密钥做 AES-256-GCM 解密。
 */
import crypto from 'node:crypto';
import config from '../config.js';
import { logger } from '../logger.js';

const BASE = 'https://api.mch.weixin.qq.com';
const { mchid, appid, apiV3Key, serialNo, privateKey, platformPublicKey, publicKeyId } = config.wechat;

export const isEnabled = () => config.wechat.enabled;

function notifyUrl() {
  return `${config.publicBaseUrl}/api/pay/notify/wechat`;
}

/** RFC3339，微信要求带时区偏移 */
export function rfc3339(date) {
  const pad = (n) => String(n).padStart(2, '0');
  const off = -date.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function buildAuthorization(method, urlPath, body = '') {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const nonce = crypto.randomBytes(16).toString('hex');
  const message = `${method}\n${urlPath}\n${timestamp}\n${nonce}\n${body}\n`;
  const signature = crypto.createSign('RSA-SHA256')
    .update(message, 'utf8')
    .sign(privateKey, 'base64');

  return `WECHATPAY2-SHA256-RSA2048 mchid="${mchid}",nonce_str="${nonce}",` +
    `signature="${signature}",timestamp="${timestamp}",serial_no="${serialNo}"`;
}

async function call(method, urlPath, payload) {
  const body = payload === undefined ? '' : JSON.stringify(payload);

  let res;
  try {
    res = await fetch(BASE + urlPath, {
      method,
      headers: {
        Authorization: buildAuthorization(method, urlPath, body),
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'platformx-pay-service/0.1',
      },
      body: method === 'GET' ? undefined : body,
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    logger.error('wx_request_failed', { urlPath, message: err.message });
    const e = new Error(`微信支付请求失败: ${err.message}`);
    e.status = 502;
    e.code = 'channel_unreachable';
    throw e;
  }

  const text = await res.text();
  const data = text ? safeParse(text) : {};

  if (!res.ok) {
    logger.error('wx_api_error', { urlPath, status: res.status, code: data.code, message: data.message });
    const e = new Error(`微信支付返回错误: ${data.code || res.status} ${data.message || ''}`);
    e.status = 502;
    e.code = 'channel_error';
    e.channelCode = data.code;
    throw e;
  }
  return data;
}

function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

/**
 * Native 下单，返回 code_url（把它渲染成二维码即可）。
 * @param {{outTradeNo:string, description:string, totalCents:number, expireAt:Date, attach?:string}} p
 */
export async function createNative(p) {
  if (!config.wechat.enabled) {
    const e = new Error('微信支付未配置');
    e.status = 503;
    e.code = 'channel_disabled';
    throw e;
  }
  const data = await call('POST', '/v3/pay/transactions/native', {
    appid,
    mchid,
    description: String(p.description).slice(0, 120),
    out_trade_no: p.outTradeNo,
    time_expire: rfc3339(p.expireAt),
    notify_url: notifyUrl(),
    amount: { total: p.totalCents, currency: 'CNY' },
    ...(p.attach ? { attach: String(p.attach).slice(0, 128) } : {}),
  });

  return { qrContent: data.code_url, prepayId: '' };
}

/** 查询订单（轮询兜底、对账都用得上） */
export async function queryOrder(outTradeNo) {
  return call('GET', `/v3/pay/transactions/out-trade-no/${encodeURIComponent(outTradeNo)}?mchid=${encodeURIComponent(mchid)}`);
}

/** 关闭订单（超时未支付时调用，避免渠道侧挂着无效单） */
export async function closeOrder(outTradeNo) {
  try {
    await call('POST', `/v3/pay/transactions/out-trade-no/${encodeURIComponent(outTradeNo)}/close`, { mchid });
    return true;
  } catch (err) {
    // 已支付或已关闭都会报错，不算失败
    logger.warn('wx_close_ignored', { outTradeNo, code: err.channelCode });
    return false;
  }
}

/**
 * 申请退款
 * @param {{outTradeNo:string, outRefundNo:string, totalCents:number, refundCents:number, reason?:string}} p
 */
export async function refund(p) {
  const data = await call('POST', '/v3/refund/domestic/refunds', {
    out_trade_no: p.outTradeNo,
    out_refund_no: p.outRefundNo,
    reason: (p.reason || '用户申请退款').slice(0, 80),
    notify_url: `${config.publicBaseUrl}/api/pay/notify/wechat-refund`,
    amount: {
      refund: p.refundCents,
      total: p.totalCents,
      currency: 'CNY',
    },
  });
  return { refundId: data.refund_id, status: data.status };
}

/**
 * 回调验签。
 * 签名串：timestamp\nnonce\nbody\n
 * @returns {boolean}
 */
export function verifyNotify(headers, rawBody) {
  const timestamp = headers['wechatpay-timestamp'];
  const nonce = headers['wechatpay-nonce'];
  const signature = headers['wechatpay-signature'];
  const serial = headers['wechatpay-serial'];

  if (!timestamp || !nonce || !signature) return false;

  // 防重放：时间戳偏差超过 5 分钟直接拒绝
  const skew = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (!Number.isFinite(skew) || skew > 300) {
    logger.warn('wx_notify_stale', { skew });
    return false;
  }

  // 公钥模式校验：确认签名用的是我们预期的公钥
  if (publicKeyId && serial !== publicKeyId) {
    logger.warn('wx_notify_serial_mismatch', { serial, expected: publicKeyId });
    return false;
  }

  const message = `${timestamp}\n${nonce}\n${rawBody}\n`;
  try {
    return crypto.createVerify('RSA-SHA256')
      .update(message, 'utf8')
      .verify(platformPublicKey, signature, 'base64');
  } catch (err) {
    logger.warn('wx_verify_error', { message: err.message });
    return false;
  }
}

/** AES-256-GCM 解密回调 resource */
export function decryptResource(resource) {
  const buf = Buffer.from(resource.ciphertext, 'base64');
  if (buf.length <= 16) throw new Error('回调密文长度异常');

  const authTag = buf.subarray(buf.length - 16);
  const payload = buf.subarray(0, buf.length - 16);

  const decipher = crypto.createDecipheriv('aes-256-gcm', apiV3Key, resource.nonce);
  decipher.setAAD(Buffer.from(resource.associated_data || ''));
  decipher.setAuthTag(authTag);

  const plain = Buffer.concat([decipher.update(payload), decipher.final()]).toString('utf8');
  return JSON.parse(plain);
}
