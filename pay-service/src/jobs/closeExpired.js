/**
 * 超时关单任务。
 *
 * 每分钟挑一批「pending 且已过期」的订单，调渠道关单，再把本地状态置为 closed。
 * 先调渠道、后改本地：渠道关单失败时宁可下轮重试，也不能本地先关掉导致用户付了钱却无单可查。
 */
import config from '../config.js';
import { logger } from '../logger.js';
import * as wechat from '../channels/wechat.js';
import * as alipay from '../channels/alipay.js';
import { rpcAsService } from '../db.js';

const INTERVAL = 60_000;
let disabled = false;

async function closeOne(order) {
  const channel = order.pay_channel || order.method;
  const ch = channel === 'alipay' ? alipay : wechat;

  if (ch.isEnabled() && !config.mock) {
    await ch.closeOrder(order.order_no);
  }
  await rpcAsService('px_mark_closed', {
    p_order_no: order.order_no,
    p_reason: 'expired',
  });
}

async function run() {
  if (disabled) return;

  let list;
  try {
    list = await rpcAsService('px_list_expired_orders', { p_limit: 50 });
  } catch (err) {
    // RPC 还没建好就先停掉，别每分钟刷一条错误日志
    if (err.dbCode === '42883' || /does not exist/i.test(err.message || '')) {
      disabled = true;
      logger.warn('close_job_disabled', { reason: 'px_list_expired_orders 不存在，先跳过关单任务' });
      return;
    }
    logger.error('close_job_query_failed', { message: err.message });
    return;
  }

  if (!Array.isArray(list) || !list.length) return;

  let closed = 0;
  for (const order of list) {
    try {
      await closeOne(order);
      closed += 1;
    } catch (err) {
      logger.error('close_one_failed', { orderNo: order.order_no, message: err.message });
    }
  }
  if (closed) logger.info('orders_closed', { count: closed });
}

export function startCloseExpiredJob() {
  const timer = setInterval(() => {
    run().catch((err) => logger.error('close_job_crashed', { message: err.message }));
  }, INTERVAL);
  timer.unref();

  // 启动 30 秒后跑第一次，避开启动高峰
  const first = setTimeout(() => {
    run().catch((err) => logger.error('close_job_crashed', { message: err.message }));
  }, 30_000);
  first.unref();

  logger.info('close_job_started', { intervalMs: INTERVAL });
  return () => {
    clearInterval(timer);
    clearTimeout(first);
  };
}
