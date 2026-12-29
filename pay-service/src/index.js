/**
 * 服务入口。
 * 只监听 127.0.0.1，对外由 Nginx 终止 TLS 后反代进来。
 * 这样证书、限流、封 IP 都在 Nginx 管，应用层不用关心 HTTPS。
 */
import http from 'node:http';
import config, { assertConfig } from './config.js';
import { logger } from './logger.js';
import { createRouter, sendJson } from './http.js';
import * as pay from './routes/pay.js';
import * as refund from './routes/refund.js';
import { ping } from './db.js';
import { startCloseExpiredJob } from './jobs/closeExpired.js';

function boot() {
  const warnings = assertConfig();
  warnings.forEach((w) => logger.warn('config_warning', { message: w }));

  const router = createRouter();

  router.add('GET', '/healthz', async (req, res) => {
    sendJson(res, 200, {
      ok: true,
      env: config.env,
      mock: config.mock,
      uptime: Math.round(process.uptime()),
      channels: {
        wechat: config.wechat.enabled,
        alipay: config.alipay.enabled,
      },
      callbackBase: config.publicBaseUrl,
    });
  });

  router.add('POST', '/api/pay/create', pay.create);
  router.add('GET', '/api/pay/status', pay.status);
  router.add('POST', '/api/pay/notify/wechat', pay.notifyWechat);
  router.add('POST', '/api/pay/notify/alipay', pay.notifyAlipay);

  // 退款：申请 → 复核 → 执行，双人复核
  router.add('POST', '/api/refund/request', refund.requestRefund);
  router.add('POST', '/api/refund/approve', refund.approveRefund);
  router.add('POST', '/api/refund/reject', refund.rejectRefund);
  router.add('POST', '/api/refund/retry', refund.retryRefund);
  router.add('GET', '/api/refund/list', refund.listRefunds);

  if (config.mock) router.add('POST', '/api/pay/mock-pay', pay.mockPay);

  const server = http.createServer((req, res) => {
    router.handle(req, res).catch((err) => {
      logger.error('unhandled', { message: err.message, stack: err.stack });
      if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' });
    });
  });

  // 回调可能带较大报文，但正常都在 1KB 内；超时给足渠道重试窗口
  server.headersTimeout = 15_000;
  server.requestTimeout = 20_000;
  server.keepAliveTimeout = 5_000;

  server.listen(config.port, '127.0.0.1', () => {
    logger.info('listening', {
      port: config.port,
      env: config.env,
      mock: config.mock,
      wechat: config.wechat.enabled,
      alipay: config.alipay.enabled,
      callbackBase: config.publicBaseUrl,
    });
  });

  // 启动自检：数据库不通就大声报出来，但不要退出（Nginx 还在转流量）
  ping()
    .then(() => logger.info('db_ready'))
    .catch((err) => logger.error('db_unreachable', { message: err.message }));

  const stopJob = startCloseExpiredJob();

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutdown_begin', { signal });
    stopJob();
    server.close(() => {
      logger.info('shutdown_done');
      process.exit(0);
    });
    setTimeout(() => {
      logger.warn('shutdown_forced');
      process.exit(1);
    }, 8000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (err) => {
    logger.error('unhandled_rejection', { message: err && err.message });
  });
}

try {
  boot();
} catch (err) {
  logger.error('boot_failed', { message: err.message });
  process.exit(1);
}
