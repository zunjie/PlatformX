/**
 * 支付宝当面付（alipay.trade.precreate）
 *
 * 签名：RSA2（SHA256withRSA），用应用私钥。
 * 验签：用「支付宝公钥」（不是应用公钥）。
 * 回调：form-urlencoded，成功必须返回纯文本 success。
 */
import crypto from 'node:crypto';
import config from '../config.js';
import { logger } from '../logger.js';

const { appid, privateKey, publicKey, gateway } = config.alipay;

export const isEnabled = () => config.alipay.enabled;

function notifyUrl() {
  return `${config.publicBaseUrl}/api/pay/notify/alipay`;
}

/** 支付宝要求北京时间 yyyy-MM-dd HH:mm:ss，不带时区 */
export function beijingTimestamp(date = new Date()) {
  const d = new Date(date.getTime() + 8 * 3600_000);
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

/** 待签名串：去掉 sign / sign_type，空值剔除，按 key 字典序拼接 */
export function canonical(params) {
  return Object.keys(params)
    .filter((k) => k !== 'sign' && k !== 'sign_type' && params[k] !== '' && params[k] != null)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
}

function sign(params) {
  return crypto.createSign('RSA-SHA256')
    .update(canonical(params), 'utf8')
    .sign(privateKey, 'base64');
}

async function post(method, bizContent, extra = {}) {
  if (!config.alipay.enabled) {
    const e = new Error('支付宝未配置');
    e.status = 503;
    e.code = 'channel_disabled';
    throw e;
  }

  const params = {
    app_id: appid,
    method,
    format: 'JSON',
    charset: 'utf-8',
    sign_type: 'RSA2',
    timestamp: beijingTimestamp(),
    version: '1.0',
    ...extra,
    biz_content: JSON.stringify(bizContent),
  };
  params.sign = sign(params);

  let res;
  try {
    res = await fetch(gateway, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
        'User-Agent': 'platformx-pay-service/0.1',
      },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    logger.error('ali_request_failed', { method, message: err.message });
    const e = new Error(`支付宝请求失败: ${err.message}`);
    e.status = 502;
    e.code = 'channel_unreachable';
    throw e;
  }

  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    logger.error('ali_bad_response', { method, snippet: text.slice(0, 200) });
    const e = new Error('支付宝返回内容无法解析');
    e.status = 502;
    e.code = 'channel_bad_response';
    throw e;
  }

  // 响应节点的 key 由 method 转换而来：alipay.trade.precreate → alipay_trade_precreate_response
  const nodeKey = method.replace(/\./g, '_') + '_response';
  const node = json[nodeKey];
  if (!node) {
    logger.error('ali_missing_node', { method, keys: Object.keys(json) });
    const e = new Error('支付宝返回结构异常');
    e.status = 502;
    e.code = 'channel_bad_response';
    throw e;
  }
  if (node.code !== '10000') {
    logger.error('ali_api_error', { method, code: node.code, subCode: node.sub_code, msg: node.sub_msg || node.msg });
    const e = new Error(`支付宝返回错误: ${node.sub_code || node.code} ${node.sub_msg || node.msg || ''}`);
    e.status = 502;
    e.code = 'channel_error';
    e.channelCode = node.sub_code || node.code;
    throw e;
  }
  return node;
}

/**
 * 当面付下单，返回 qr_code。
 * @param {{outTradeNo:string, subject:string, totalCents:number, expireMinutes:number}} p
 */
export async function precreate(p) {
  const node = await post(
    'alipay.trade.precreate',
    {
      out_trade_no: p.outTradeNo,
      total_amount: (p.totalCents / 100).toFixed(2),
      subject: String(p.subject).slice(0, 250),
      timeout_express: `${p.expireMinutes || config.orderTtlMinutes}m`,
      // 关单后不可重复支付，避免一单多付
      product_code: 'FACE_TO_FACE_PAYMENT',
    },
    { notify_url: notifyUrl() }
  );
  return { qrContent: node.qr_code, prepayId: '' };
}

/** 查询订单 */
export async function queryOrder(outTradeNo) {
  return post('alipay.trade.query', { out_trade_no: outTradeNo });
}

/** 关闭订单 */
export async function closeOrder(outTradeNo) {
  try {
    await post('alipay.trade.close', { out_trade_no: outTradeNo });
    return true;
  } catch (err) {
    logger.warn('ali_close_ignored', { outTradeNo, code: err.channelCode });
    return false;
  }
}

/**
 * 退款
 * @param {{outTradeNo:string, outRefundNo:string, refundCents:number, reason?:string}} p
 */
export async function refund(p) {
  const node = await post('alipay.trade.refund', {
    out_trade_no: p.outTradeNo,
    refund_amount: (p.refundCents / 100).toFixed(2),
    out_request_no: p.outRefundNo,
    refund_reason: (p.reason || '用户申请退款').slice(0, 256),
  });
  return { refundId: node.trade_no, status: node.fund_change === 'Y' ? 'SUCCESS' : 'PROCESSING' };
}

/**
 * 回调验签。
 * 注意：必须基于「已 URL 解码」的参数值拼串，所以这里接收的是解析后的对象。
 */
export function verifyNotify(params) {
  const signature = params.sign;
  if (!signature) return false;

  if (params.app_id && params.app_id !== appid) {
    logger.warn('ali_notify_appid_mismatch', { got: params.app_id, expected: appid });
    return false;
  }

  const message = canonical(params);
  try {
    return crypto.createVerify('RSA-SHA256')
      .update(message, 'utf8')
      .verify(publicKey, signature, 'base64');
  } catch (err) {
    logger.warn('ali_verify_error', { message: err.message });
    return false;
  }
}
