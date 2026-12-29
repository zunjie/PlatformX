/**
 * 退款：申请 → 复核 → 执行，双人复核。
 *
 * 规则（财务合规要求，不要放宽）：
 *   1. 发起人不能复核自己提交的退款，服务端强制校验；
 *   2. 每次退款必须有原因，且金额不超过订单可退余额；
 *   3. 复核通过才调渠道，渠道失败留 failed 状态可重试，不会静默丢单；
 *   4. 全部流转写入 refund_requests，谁申请、谁复核、什么时候，都可追溯。
 *
 * 身份：X-Operator-Token 对应 FINANCE_OPERATORS 里的某个人。
 * 不接入 PlatformX 用户体系，是因为财务通常不用产品账号；后续接 SSO 只换这一层。
 */
import crypto from 'node:crypto';
import config from '../config.js';
import { logger } from '../logger.js';
import { httpError, readJson, sendJson } from '../http.js';
import { rpcAsService, selectAsService, insertAsService, updateAsService } from '../db.js';
import { redInvoiceFor, splitTax, yuan } from '../tax.js';
import * as wechat from '../channels/wechat.js';
import * as alipay from '../channels/alipay.js';

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/** 解析并校验操作人 */
export function requireOperator(req) {
  const token = String(req.headers['x-operator-token'] || '');
  if (!token) {
    throw httpError(401, 'operator_required', '缺少 X-Operator-Token');
  }
  for (const [name, expected] of config.finance.operators) {
    if (safeEqual(expected, token)) return name;
  }
  throw httpError(401, 'operator_invalid', '操作人口令无效');
}

function newRequestNo() {
  const ts = Date.now().toString(36).toUpperCase();
  return `RR${ts}${crypto.randomInt(1000, 9999)}`;
}

function channelOf(order) {
  const id = order.pay_channel || order.method;
  return id === 'alipay' ? { id, mod: alipay } : { id: 'wechat', mod: wechat };
}

async function loadOrder(orderNo) {
  const rows = await selectAsService(
    'orders',
    `order_no=eq.${encodeURIComponent(orderNo)}&select=*`
  );
  if (!rows.length) throw httpError(404, 'order_not_found', '订单不存在');
  return rows[0];
}

async function loadRequest(requestNo) {
  const rows = await selectAsService(
    'refund_requests',
    `request_no=eq.${encodeURIComponent(requestNo)}&select=*`
  );
  if (!rows.length) throw httpError(404, 'request_not_found', '退款申请不存在');
  return rows[0];
}

/* --------------------------- 1. 发起申请 --------------------------- */

export async function requestRefund(req, res) {
  const operator = requireOperator(req);
  const body = await readJson(req);

  const orderNo = String(body.order_no || '');
  const refundCents = Number(body.refund_cents);
  const reason = String(body.reason || '').trim().slice(0, 200);

  if (!orderNo) throw httpError(400, 'bad_request', '缺少 order_no');
  if (!Number.isInteger(refundCents) || refundCents <= 0) {
    throw httpError(400, 'bad_amount', '退款金额必须是正整数（分）');
  }
  if (reason.length < 4) {
    throw httpError(400, 'reason_required', '请填写退款原因（至少 4 个字）');
  }

  const order = await loadOrder(orderNo);
  if (order.status !== 'paid') {
    throw httpError(409, 'not_paid', `订单当前状态为 ${order.status}，不能退款`);
  }

  const refunded = order.refunded_cents || 0;
  if (refunded + refundCents > order.amount_cents) {
    throw httpError(
      400,
      'over_refund',
      `超出可退余额：订单 ${order.amount_cents} 分，已退 ${refunded} 分`
    );
  }

  // 同一订单同时只允许一笔在途申请，避免重复退款
  const inflight = await selectAsService(
    'refund_requests',
    `order_no=eq.${encodeURIComponent(orderNo)}&status=in.(pending,approved)&select=request_no,status`
  );
  if (inflight.length) {
    throw httpError(409, 'duplicate_request', `该订单已有在途申请 ${inflight[0].request_no}`);
  }

  const requestNo = newRequestNo();
  await insertAsService('refund_requests', {
    request_no: requestNo,
    order_no: orderNo,
    refund_cents: refundCents,
    reason,
    status: 'pending',
    requested_by: operator,
    channel: channelOf(order).id,
  });

  logger.warn('refund_requested', {
    requestNo,
    orderNo,
    refundCents,
    operator,
    orderAmount: order.amount_cents,
  });

  sendJson(res, 200, {
    ok: true,
    request_no: requestNo,
    status: 'pending',
    requested_by: operator,
    refund_cents: refundCents,
    next: '需另一名财务复核后才会真正退款',
  });
}

/* --------------------------- 2. 复核通过 --------------------------- */

export async function approveRefund(req, res) {
  const operator = requireOperator(req);
  const body = await readJson(req);
  const requestNo = String(body.request_no || '');
  const note = String(body.note || '').trim().slice(0, 200);

  if (!requestNo) throw httpError(400, 'bad_request', '缺少 request_no');

  const claim = await loadRequest(requestNo);
  if (claim.status !== 'pending') {
    throw httpError(409, 'not_pending', `申请当前状态为 ${claim.status}，不能复核`);
  }
  if (claim.requested_by === operator) {
    logger.warn('refund_self_approval_blocked', { requestNo, operator });
    throw httpError(403, 'self_approval_forbidden', '发起人不能复核自己提交的退款，请找另一位财务');
  }

  // 乐观锁：只有仍是 pending 才置 approved，防止两人同时点
  const claimed = await updateAsService(
    'refund_requests',
    `request_no=eq.${encodeURIComponent(requestNo)}&status=eq.pending`,
    {
      status: 'approved',
      approved_by: operator,
      approved_at: new Date().toISOString(),
      note,
      updated_at: new Date().toISOString(),
    }
  );
  if (!claimed.length) {
    throw httpError(409, 'already_handled', '该申请已被处理');
  }

  const order = await loadOrder(claim.order_no);
  const ch = channelOf(order);

  /**
   * 红字发票金额必须在调渠道之前算好：退款一旦成功，财务就要按这个金额开红票。
   * 最后一笔全额退款由 redInvoiceFor 吃掉历史舍入误差，保证红票税额合计 = 蓝票税额。
   */
  const redInvoice = redInvoiceFor(
    order.amount_cents,
    order.refunded_cents || 0,
    claim.refund_cents
  );

  if (!ch.mod.isEnabled() && !config.mock) {
    await updateAsService('refund_requests', `request_no=eq.${encodeURIComponent(requestNo)}`, {
      status: 'failed',
      note: `${note} | 渠道 ${ch.id} 未启用`.trim(),
      updated_at: new Date().toISOString(),
    });
    throw httpError(503, 'channel_disabled', '对应支付渠道未启用，无法退款');
  }

  let result;
  try {
    result = config.mock
      ? { refundId: `MOCK-${requestNo}`, status: 'SUCCESS' }
      : await ch.mod.refund({
          // 用申请单号作渠道退款单号，天然幂等：重复提交渠道返回同一笔
          outRefundNo: requestNo,
          outTradeNo: claim.order_no,
          totalCents: order.amount_cents,
          refundCents: claim.refund_cents,
          reason: claim.reason,
        });
  } catch (err) {
    await updateAsService('refund_requests', `request_no=eq.${encodeURIComponent(requestNo)}`, {
      status: 'failed',
      note: `${note} | 渠道失败: ${err.message}`.slice(0, 500),
      updated_at: new Date().toISOString(),
    });
    logger.error('refund_channel_failed', {
      requestNo,
      orderNo: claim.order_no,
      message: err.message,
    });
    throw httpError(502, 'channel_refund_failed', '渠道退款失败，已记为 failed，排查后可重试');
  }

  try {
    await rpcAsService('px_mark_refund', {
      p_order_no: claim.order_no,
      p_refund_cents: claim.refund_cents,
      p_refund_no: requestNo,
      p_channel_refund_id: result.refundId || '',
      p_reason: claim.reason,
    });
  } catch (err) {
    // 渠道已退，账本没记上：这是最危险的状态，必须人工介入
    await updateAsService('refund_requests', `request_no=eq.${encodeURIComponent(requestNo)}`, {
      status: 'failed',
      note: `${note} | 渠道已退款但账本更新失败，需人工对账`.slice(0, 500),
      channel_refund_id: result.refundId || '',
      updated_at: new Date().toISOString(),
    });
    logger.error('refund_ledger_failed', {
      requestNo,
      orderNo: claim.order_no,
      channelRefundId: result.refundId,
      message: err.message,
    });
    throw httpError(500, 'ledger_update_failed', '渠道已退款但积分未扣回，请立即人工核对');
  }

  await updateAsService('refund_requests', `request_no=eq.${encodeURIComponent(requestNo)}`, {
    status: 'done',
    channel_refund_id: result.refundId || '',
    red_net_cents: redInvoice.net,
    red_tax_cents: redInvoice.tax,
    updated_at: new Date().toISOString(),
  });

  logger.warn('refund_done', {
    requestNo,
    orderNo: claim.order_no,
    refundCents: claim.refund_cents,
    redInvoice: { net: yuan(redInvoice.net), tax: yuan(redInvoice.tax), closes: redInvoice.closesInvoice },
    requestedBy: claim.requested_by,
    approvedBy: operator,
    channel: ch.id,
  });

  sendJson(res, 200, {
    ok: true,
    request_no: requestNo,
    status: 'done',
    refund_cents: claim.refund_cents,
    approved_by: operator,
    channel_refund_id: result.refundId || '',
    // 财务按这个金额开红字发票，不要再自己算
    red_invoice: {
      gross_cents: redInvoice.gross,
      net_cents: redInvoice.net,
      tax_cents: redInvoice.tax,
      tax_rate: redInvoice.rate,
      closes_invoice: redInvoice.closesInvoice,
      gross: yuan(redInvoice.gross),
      net: yuan(redInvoice.net),
      tax: yuan(redInvoice.tax),
    },
  });
}

/* --------------------------- 3. 驳回 / 撤回 --------------------------- */

export async function rejectRefund(req, res) {
  const operator = requireOperator(req);
  const body = await readJson(req);
  const requestNo = String(body.request_no || '');
  const reason = String(body.reason || '').trim().slice(0, 200);

  if (!requestNo) throw httpError(400, 'bad_request', '缺少 request_no');
  if (reason.length < 4) throw httpError(400, 'reason_required', '请填写驳回原因');

  const claim = await loadRequest(requestNo);
  if (claim.status !== 'pending') {
    throw httpError(409, 'not_pending', `申请当前状态为 ${claim.status}，不能驳回`);
  }

  const isSelf = claim.requested_by === operator;
  const updated = await updateAsService(
    'refund_requests',
    `request_no=eq.${encodeURIComponent(requestNo)}&status=eq.pending`,
    {
      status: 'rejected',
      approved_by: operator,
      approved_at: new Date().toISOString(),
      reject_reason: reason,
      note: isSelf ? '发起人自行撤回' : '',
      updated_at: new Date().toISOString(),
    }
  );
  if (!updated.length) throw httpError(409, 'already_handled', '该申请已被处理');

  logger.warn('refund_rejected', { requestNo, operator, isSelf, reason });
  sendJson(res, 200, { ok: true, request_no: requestNo, status: 'rejected', by: operator, self_withdrawn: isSelf });
}

/* --------------------------- 4. 失败重试 --------------------------- */

export async function retryRefund(req, res) {
  const operator = requireOperator(req);
  const body = await readJson(req);
  const requestNo = String(body.request_no || '');
  if (!requestNo) throw httpError(400, 'bad_request', '缺少 request_no');

  const claim = await loadRequest(requestNo);
  if (claim.status !== 'failed') {
    throw httpError(409, 'not_failed', `只有 failed 状态可重试，当前 ${claim.status}`);
  }
  if (claim.requested_by === operator && !claim.approved_by) {
    throw httpError(403, 'self_approval_forbidden', '需要另一位财务复核');
  }

  // 回到 pending 重新走复核，避免"重试"绕开审批
  const back = await updateAsService(
    'refund_requests',
    `request_no=eq.${encodeURIComponent(requestNo)}&status=eq.failed`,
    {
      status: 'pending',
      approved_by: null,
      approved_at: null,
      note: `由 ${operator} 重新提交复核`,
      updated_at: new Date().toISOString(),
    }
  );
  if (!back.length) throw httpError(409, 'already_handled', '该申请已被处理');

  logger.warn('refund_retried', { requestNo, operator });
  sendJson(res, 200, {
    ok: true,
    request_no: requestNo,
    status: 'pending',
    next: '需另一位财务复核后执行',
  });
}

/* --------------------------- 5. 查询列表 --------------------------- */

export async function listRefunds(req, res, url) {
  requireOperator(req);
  const status = String(url.searchParams.get('status') || '').trim();
  const limit = Math.min(Number(url.searchParams.get('limit')) || 50, 200);

  const filters = [`select=*`, `order=requested_at.desc`, `limit=${limit}`];
  if (/^[a-z]+$/.test(status)) filters.push(`status=eq.${status}`);

  const rows = await selectAsService('refund_requests', filters.join('&'));
  sendJson(res, 200, { total: rows.length, items: rows });
}
