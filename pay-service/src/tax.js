/**
 * 含税价拆分与红字发票金额计算。
 *
 * 定价是含税价，订单金额 = 价税合计。这里只解决一个问题：
 * 给定价税合计，算出不含税金额与税额，且 **net + tax 必须严格等于 gross**。
 *
 * 为什么不用 `gross * rate / (1 + rate)` 直接算税额：
 * 两次四舍五入会让 net + tax 差 1 分，财务对账时对不上，且发票系统会校验失败。
 * 正确做法是「算一个、减出另一个」。
 *
 * 另一个坑：部分退款多次时，逐笔独立四舍五入会累计漂移，
 * 全部退完后红票税额之和 ≠ 原蓝票税额。所以退款必须用
 * redInvoiceFor()，让最后一笔吃差额。
 */
import config from './config.js';

/** 金额一律用「分」的整数，避免浮点误差 */
function assertCents(v, name) {
  if (!Number.isInteger(v) || v < 0) {
    throw new Error(`${name} 必须是非负整数（分），收到 ${v}`);
  }
}

/**
 * 拆分一笔价税合计。
 * @param {number} grossCents 价税合计（分）
 * @param {number} [rate] 税率，默认取配置
 * @returns {{gross:number, net:number, tax:number, rate:number}}
 */
export function splitTax(grossCents, rate = config.tax.rate) {
  assertCents(grossCents, 'grossCents');
  if (!Number.isFinite(rate) || rate < 0 || rate >= 1) {
    throw new Error(`税率不合法: ${rate}`);
  }
  if (grossCents === 0) return { gross: 0, net: 0, tax: 0, rate };

  // 先算不含税，税额用减法得出，保证两者相加精确等于总额
  const net = Math.round(grossCents / (1 + rate));
  return { gross: grossCents, net, tax: grossCents - net, rate };
}

/**
 * 一笔部分退款应开的红字发票金额。
 *
 * @param {number} orderGrossCents   原蓝票价税合计
 * @param {number} refundedBeforeCents 本次之前已退金额（已开红票的合计）
 * @param {number} refundNowCents    本次退款金额
 * @returns {{gross:number, net:number, tax:number, rate:number, closesInvoice:boolean}}
 *
 * 用差分法，不用「本笔独立四舍五入」：
 *   本笔税额 = splitTax(已退 + 本笔).tax - splitTax(已退).tax
 *
 * 独立四舍五入的累计误差示例（¥129 分三笔各退 ¥43）：
 *   243 + 243 + 243 = 729，比原票 730 少 1 分，红票合计冲不平蓝票。
 * 差分法得到 243 + 244 + 243 = 730，最后一笔自动收口，无需特判。
 */
export function redInvoiceFor(orderGrossCents, refundedBeforeCents, refundNowCents) {
  assertCents(orderGrossCents, 'orderGrossCents');
  assertCents(refundedBeforeCents, 'refundedBeforeCents');
  assertCents(refundNowCents, 'refundNowCents');
  if (refundNowCents === 0) throw new Error('退款金额不能为 0');

  const original = splitTax(orderGrossCents);
  const total = refundedBeforeCents + refundNowCents;

  if (total > orderGrossCents) {
    throw new Error('退款累计金额超过订单金额，拒绝开票');
  }

  const beforeTax = splitTax(refundedBeforeCents).tax;
  const afterTax = splitTax(total).tax;
  const tax = afterTax - beforeTax;

  return {
    gross: refundNowCents,
    net: refundNowCents - tax,
    tax,
    rate: original.rate,
    // 全部退完时标记，提示财务这张红票把原蓝票冲平，后续不能再退
    closesInvoice: total === orderGrossCents,
  };
}

/** 元表示的金额，供日志与响应展示 */
export function yuan(cents) {
  return (cents / 100).toFixed(2);
}
