/**
 * 支付路由。
 *
 * 不变式（改代码前先读这三条）：
 *   1. 金额永远来自数据库核价，前端传什么都不信；
 *   2. 发货只发生在渠道回调里，create/status 都不发积分；
 *   3. 同一笔订单重复回调只入账一次（由 px_settle_order 保证）。
 */
import crypto from 'node:crypto';
import config from '../config.js';
import { logger } from '../logger.js';
import { httpError, readBody, readJson, sendJson, sendText } from '../http.js';
import { requireUser, extractToken } from '../auth.js';
import { rpcAsUser, rpcAsService, selectAsUser } from '../db.js';
import { consume } from '../ratelimit.js';
import * as wechat from '../channels/wechat.js';
import * as alipay from '../channels/alipay.js';

const CHANNELS = {
  wechat: { name: '微信支付', ...wechat },
  alipay: { name: '支付宝', ...alipay },
};

const SKU_PATTERN = /^[a-z0-9_]{3,32}$/;

/** 防连点：同一用户同一 SKU 短时间内复用同一笔订单 */
const reuseCache = new Map();
const REUSE_MS = 25_000;

function cleanupReuse() {
  const now = Date.now();
  for (const [k, v] of reuseCache) {
    if (v.at + REUSE_MS < now) reuseCache.delete(k);
  }
}

/** 订单号：PX + 时间戳 + 6 位随机，长度约 22，渠道侧限 32 位以内 */
function makeOrderNo() {
  const ts = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const rand = crypto.randomInt(100000, 999999);
  return `PX${ts}${rand}`;
}

function channelOf(id) {
  const ch = CHANNELS[id];
  if (!ch) throw httpError(400, 'bad_channel', '不支持的支付方式');
  if (!ch.isEnabled()) throw httpError(503, 'channel_disabled', `${ch.name}暂未开通`);
  return ch;
}

/* ------------------------------- 下单 ------------------------------- */

export async function create(req, res) {
  const { user, token } = await requireUser(req);
  consume(`create:${user.id}`, 10, 60_000);

  const body = await readJson(req);
  const sku = String(body.sku || '');
  const channelId = String(body.channel || 'wechat');

  if (!SKU_PATTERN.test(sku)) throw httpError(400, 'bad_sku', 'SKU 格式不正确');
  const ch = channelOf(channelId);

  cleanupReuse();
  const reuseKey = `${user.id}:${sku}:${channelId}`;
  const cached = reuseCache.get(reuseKey);
  if (cached && cached.at + REUSE_MS > Date.now()) {
    logger.info('create_reused', { userId: user.id, orderNo: cached.payload.order_no });
    return sendJson(res, 200, { ...cached.payload, reused: true });
  }

  // 服务端核价：走既有 RPC，权限仍是用户自己的
  const order = await rpcAsUser('px_create_order', { p_sku: sku, p_method: channelId }, token);
  if (!order || !order.order_no) throw httpError(500, 'order_create_failed', '下单失败');

  // 免费档（金额 0）没有支付环节，直接生效
  if (order.amount_cents === 0) {
    const r = await rpcAsUser('px_confirm_pay', { p_order_no: order.order_no }, token);
    return sendJson(res, 200, { free: true, order_no: order.order_no, state: r });
  }

  const expireAt = new Date(Date.now() + config.orderTtlMinutes * 60_000);
  const description = order.title || `PlatformX ${sku}`;

  let qr;
  if (config.mock) {
    qr = { qrContent: `MOCKPAY://${channelId}/${order.order_no}`, prepayId: 'mock' };
  } else {
    const params = {
      outTradeNo: order.order_no,
      description,
      subject: description,
      totalCents: order.amount_cents,
      expireAt,
      expireMinutes: config.orderTtlMinutes,
      attach: `sku=${sku}`,
    };
    qr = ch.createNative ? await ch.createNative(params) : await ch.precreate(params);
  }

  // 二维码回填到订单，刷新页面也能恢复
  try {
    await rpcAsUser(
      'px_attach_prepay',
      {
        p_order_no: order.order_no,
        p_channel: channelId,
        p_prepay_id: qr.prepayId || '',
        p_qr: qr.qrContent,
        p_expire: expireAt.toISOString(),
      },
      token
    );
  } catch (err) {
    // 回填失败不影响用户支付，只影响刷新后恢复；记录但不阻断
    logger.warn('attach_prepay_failed', { orderNo: order.order_no, message: err.message });
  }

  const payload = {
    order_no: order.order_no,
    amount_cents: order.amount_cents,
    credits: order.credits,
    channel: channelId,
    qr_content: qr.qrContent,
    expire_at: expireAt.toISOString(),
    mock: config.mock,
  };

  reuseCache.set(reuseKey, { at: Date.now(), payload });
  logger.info('order_created', {
    userId: user.id,
    orderNo: order.order_no,
    sku,
    channel: channelId,
    amountCents: order.amount_cents,
  });

  sendJson(res, 200, payload);
}

/* ------------------------------ 查状态 ------------------------------ */

export async function status(req, res, url) {
  const { user, token } = await requireUser(req);
  consume(`status:${user.id}`, 120, 60_000);

  const orderNo = String(url.searchParams.get('order_no') || '');
  if (!orderNo) throw httpError(400, 'bad_request', '缺少 order_no');

  const rows = await selectAsUser(
    'orders',
    `order_no=eq.${encodeURIComponent(orderNo)}&select=order_no,status,credits,amount_cents,paid_at,expire_at,refund_status`,
    token
  );
  if (!rows.length) throw httpError(404, 'order_not_found', '订单不存在');

  const o = rows[0];
  sendJson(res, 200, {
    order_no: o.order_no,
    status: o.status,
    credits: o.credits,
    amount_cents: o.amount_cents,
    paid_at: o.paid_at,
    expire_at: o.expire_at,
    refund_status: o.refund_status,
  });
}

/* --------------------------- 微信回调入账 --------------------------- */

export async function notifyWechat(req, res) {
  const raw = await readBody(req);
  const rawText = raw.toString('utf8');

  if (!config.mock && !wechat.verifyNotify(req.headers, rawText)) {
    logger.warn('wx_notify_bad_signature', { ip: req.socket.remoteAddress });
    return sendJson(res, 401, { code: 'FAIL', message: '验签失败' });
  }

  let notify;
  try {
    notify = JSON.parse(rawText);
  } catch {
    return sendJson(res, 400, { code: 'FAIL', message: '报文格式错误' });
  }

  if (notify.event_type !== 'TRANSACTION.SUCCESS') {
    // 其他事件（如退款通知）不在这里处理，直接确认收到
    return sendJson(res, 200, { code: 'SUCCESS', message: '已忽略' });
  }

  let tx;
  try {
    tx = config.mock ? notify.resource.plaintext : wechat.decryptResource(notify.resource);
    if (typeof tx === 'string') tx = JSON.parse(tx);
  } catch (err) {
    logger.error('wx_decrypt_failed', { message: err.message });
    return sendJson(res, 400, { code: 'FAIL', message: '解密失败' });
  }

  // 防串单：确认是发给我们这个商户的
  if (tx.mchid !== config.wechat.mchid || tx.appid !== config.wechat.appid) {
    logger.error('wx_notify_identity_mismatch', { mchid: tx.mchid, appid: tx.appid });
    return sendJson(res, 400, { code: 'FAIL', message: '商户号不匹配' });
  }

  try {
    await rpcAsService('px_settle_order', {
      p_order_no: tx.out_trade_no,
      p_transaction_id: tx.transaction_id,
      p_paid_cents: tx.amount && tx.amount.total,
      p_channel: 'wechat',
      p_payload: {
        trade_state: tx.trade_state,
        success_time: tx.success_time,
        payer_openid: tx.payer && tx.payer.openid ? 'present' : 'absent',
      },
    });
  } catch (err) {
    // 返回非 200 让微信重试；金额不符会一直重试，靠告警兜底人工处理
    logger.error('wx_settle_failed', {
      orderNo: tx.out_trade_no,
      transactionId: tx.transaction_id,
      message: err.message,
      dbCode: err.dbCode,
    });
    return sendJson(res, 500, { code: 'FAIL', message: '入账失败' });
  }

  logger.info('wx_settled', { orderNo: tx.out_trade_no, transactionId: tx.transaction_id });
  sendJson(res, 200, { code: 'SUCCESS', message: '成功' });
}

/* --------------------------- 支付宝回调入账 --------------------------- */

export async function notifyAlipay(req, res) {
  const raw = await readBody(req);
  const params = Object.fromEntries(new URLSearchParams(raw.toString('utf8')));

  if (!config.mock && !alipay.verifyNotify(params)) {
    logger.warn('ali_notify_bad_signature', { ip: req.socket.remoteAddress });
    return sendText(res, 401, 'fail');
  }

  const tradeStatus = params.trade_status;
  if (tradeStatus !== 'TRADE_SUCCESS' && tradeStatus !== 'TRADE_FINISHED') {
    // 非成功状态也确认收到，避免无意义重试
    return sendText(res, 200, 'success');
  }

  const paidCents = Math.round(Number(params.total_amount) * 100);
  if (!Number.isFinite(paidCents)) {
    logger.error('ali_notify_bad_amount', { raw: params.total_amount });
    return sendText(res, 400, 'fail');
  }

  try {
    await rpcAsService('px_settle_order', {
      p_order_no: params.out_trade_no,
      p_transaction_id: params.trade_no,
      p_paid_cents: paidCents,
      p_channel: 'alipay',
      p_payload: {
        trade_status: tradeStatus,
        gmt_payment: params.gmt_payment,
        buyer_id: params.buyer_id ? 'present' : 'absent',
      },
    });
  } catch (err) {
    logger.error('ali_settle_failed', {
      orderNo: params.out_trade_no,
      tradeNo: params.trade_no,
      message: err.message,
      dbCode: err.dbCode,
    });
    return sendText(res, 500, 'fail');
  }

  logger.info('ali_settled', { orderNo: params.out_trade_no, tradeNo: params.trade_no });
  sendText(res, 200, 'success');
}

/* --------------------------- 本地联调模拟支付 --------------------------- */

export async function mockPay(req, res) {
  if (!config.mock) throw httpError(404, 'not_found', '接口不存在');

  const token = extractToken(req);
  if (!token) throw httpError(401, 'login_required', '需要用户令牌');

  const body = await readJson(req);
  const orderNo = String(body.order_no || '');
  if (!orderNo) throw httpError(400, 'bad_request', '缺少 order_no');

  const r = await rpcAsUser('px_confirm_pay', { p_order_no: orderNo }, token);
  logger.warn('mock_paid', { orderNo });
  sendJson(res, 200, { ok: true, state: r });
}
