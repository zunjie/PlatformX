/**
 * 冒烟测试：不依赖真实商户号，验证签名 / 验签 / 解密 / HTTP 层是否自洽。
 * 用法：npm run smoke
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const serviceRoot = path.resolve(here, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'px-pay-smoke-'));

let pass = 0;
let fail = 0;

function check(name, cond, detail) {
  if (cond) {
    pass += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    fail += 1;
    console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? `  → ${detail}` : ''}`);
  }
}

function genKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKey, privateKey };
}

function write(name, content) {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, content);
  return p;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const wx = genKeyPair();
  const ali = genKeyPair();

  const wxPriv = write('wx_priv.pem', wx.privateKey);
  const wxPub = write('wx_pub.pem', wx.publicKey);
  const aliPriv = write('ali_priv.pem', ali.privateKey);
  const aliPub = write('ali_pub.pem', ali.publicKey);

  const API_V3_KEY = 'a'.repeat(32);

  // 必须在 import 任何 src 模块之前设好，config.js 在加载时读取
  Object.assign(process.env, {
    NODE_ENV: 'test',
    LOG_LEVEL: 'error',
    PORT: '18788',
    PAY_MOCK: '1',
    PUBLIC_BASE_URL: 'https://api.example.com',
    ALLOWED_ORIGIN: 'https://www.example.com',
    CLOUD_ENDPOINT: 'https://example.invalid',
    PUBLISHABLE_KEY: 'wbpk_test',
    DB_SERVICE_KEY: 'test-service-key',
    INTERNAL_TOKEN: 'test-internal-token',
    FINANCE_OPERATORS: `alice:${'a'.repeat(32)},bob:${'b'.repeat(32)},weak:short`,
    WX_MCHID: '1900000109',
    WX_APPID: 'wx_test_appid',
    WX_API_V3_KEY: API_V3_KEY,
    WX_SERIAL_NO: 'TESTSERIAL0001',
    WX_PRIVATE_KEY_PATH: wxPriv,
    WX_PLATFORM_PUBLIC_KEY_PATH: wxPub,
    WX_PUBLIC_KEY_ID: '',
    ALI_APPID: '2021000000000000',
    ALI_PRIVATE_KEY_PATH: aliPriv,
    ALI_PUBLIC_KEY_PATH: aliPub,
  });

  const wechat = await import('../src/channels/wechat.js');
  const alipay = await import('../src/channels/alipay.js');
  const refundRoutes = await import('../src/routes/refund.js');
  const { default: cfg } = await import('../src/config.js');

  console.log('\n微信支付');
  const body = JSON.stringify({ id: 'evt_1', event_type: 'TRANSACTION.SUCCESS' });
  const ts = Math.floor(Date.now() / 1000).toString();
  const nonce = 'nonce1234567890';
  const message = `${ts}\n${nonce}\n${body}\n`;
  const signature = crypto.createSign('RSA-SHA256').update(message).sign(wx.privateKey, 'base64');

  const headers = {
    'wechatpay-timestamp': ts,
    'wechatpay-nonce': nonce,
    'wechatpay-signature': signature,
  };

  check('合法回调通过验签', wechat.verifyNotify(headers, body) === true);
  check('报文被篡改则验签失败', wechat.verifyNotify(headers, body.replace('SUCCESS', 'FAIL')) === false);
  check('缺少签名头则验签失败', wechat.verifyNotify({}, body) === false);

  const staleTs = (Math.floor(Date.now() / 1000) - 600).toString();
  const staleMsg = `${staleTs}\n${nonce}\n${body}\n`;
  const staleSig = crypto.createSign('RSA-SHA256').update(staleMsg).sign(wx.privateKey, 'base64');
  check(
    '过期时间戳被拒绝（防重放）',
    wechat.verifyNotify({ 'wechatpay-timestamp': staleTs, 'wechatpay-nonce': nonce, 'wechatpay-signature': staleSig }, body) === false
  );

  // AES-256-GCM 往返，模拟回调 resource 解密
  // 微信的 resource.nonce 是明文的 12 位字符串，不是 base64
  const plaintext = JSON.stringify({ out_trade_no: 'PX20260101', amount: { total: 12900 } });
  const ivStr = 'nonce1234567';
  const iv = Buffer.from(ivStr, 'utf8');
  const aad = 'transaction';
  const cipher = crypto.createCipheriv('aes-256-gcm', API_V3_KEY, iv);
  cipher.setAAD(Buffer.from(aad));
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()]);

  const decrypted = wechat.decryptResource({
    ciphertext: enc.toString('base64'),
    nonce: ivStr,
    associated_data: aad,
  });
  check('回调密文解密正确', decrypted.out_trade_no === 'PX20260101');
  check('rfc3339 带时区偏移', /T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/.test(wechat.rfc3339(new Date())));

  console.log('\n支付宝');
  const params = {
    app_id: '2021000000000000',
    out_trade_no: 'PX20260101',
    trade_no: '2026010122001',
    trade_status: 'TRADE_SUCCESS',
    total_amount: '129.00',
    charset: 'utf-8',
    version: '1.0',
    sign_type: 'RSA2',
  };
  const content = alipay.canonical(params);
  const aliSign = crypto.createSign('RSA-SHA256').update(content, 'utf8').sign(ali.privateKey, 'base64');

  check('待签名串按字典序且剔除 sign_type', content.startsWith('app_id=2021') && !content.includes('sign_type'));
  check('合法回调通过验签', alipay.verifyNotify({ ...params, sign: aliSign }) === true);
  check(
    '金额被篡改则验签失败',
    alipay.verifyNotify({ ...params, total_amount: '1.00', sign: aliSign }) === false
  );
  check(
    'app_id 不匹配直接拒绝',
    alipay.verifyNotify({ ...params, app_id: '2021999999999999', sign: aliSign }) === false
  );
  check('北京时间格式正确', /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(alipay.beijingTimestamp()));

  console.log('\n税务拆分（含税价 / 一般纳税人 6%）');
  const tax = await import('../src/tax.js');
  const catchErr = (fn) => {
    try {
      fn();
      return null;
    } catch (e) {
      return e;
    }
  };

  const t129 = tax.splitTax(12900);
  check('¥129 拆为不含税 121.70 + 税 7.30',
    t129.net === 12170 && t129.tax === 730 && t129.gross === 12900);
  check('¥39 拆分正确', tax.splitTax(3900).net === 3679 && tax.splitTax(3900).tax === 221);
  check('¥399 拆分正确', tax.splitTax(39900).net === 37642 && tax.splitTax(39900).tax === 2258);
  check('¥15 拆分正确', tax.splitTax(1500).net === 1415 && tax.splitTax(1500).tax === 85);
  check('0 元不产生税额', tax.splitTax(0).tax === 0);

  // 逐分遍历：net + tax 必须永远等于 gross
  let drift = 0;
  for (let c = 0; c <= 50000; c++) {
    const s = tax.splitTax(c);
    if (s.net + s.tax !== s.gross) drift++;
  }
  check('5 万笔金额拆分无一分钱漂移', drift === 0, `漂移 ${drift} 笔`);

  const negative = catchErr(() => tax.splitTax(-1));
  const decimal = catchErr(() => tax.splitTax(12.5));
  check('负数金额被拒', Boolean(negative));
  check('非整数分被拒', Boolean(decimal));

  // 部分退款三次退完 ¥129：红票税额合计必须等于原蓝票税额
  const r1 = tax.redInvoiceFor(12900, 0, 4300);
  const r2 = tax.redInvoiceFor(12900, 4300, 4300);
  const r3 = tax.redInvoiceFor(12900, 8600, 4300);
  check('部分退款逐笔计算', r1.tax === 243 && r1.net === 4057);
  check('差分法把舍入差吸收在本笔', r2.tax === 244 && r3.tax === 243);
  check('最后一笔红票标记冲平', r3.closesInvoice === true && r2.closesInvoice === false);
  check('三次红票税额合计等于蓝票税额',
    r1.tax + r2.tax + r3.tax === tax.splitTax(12900).tax);
  check('三次红票不含税合计 + 税额合计 = 订单金额',
    (r1.net + r2.net + r3.net) + (r1.tax + r2.tax + r3.tax) === 12900);

  const over = catchErr(() => tax.redInvoiceFor(12900, 12900, 100));
  check('超退拒绝开票', Boolean(over));

  console.log('\n退款双人复核');

  check('操作人名单只收够长口令', cfg.finance.operators.size === 2 && !cfg.finance.operators.has('weak'));

  const asAlice = refundRoutes.requireOperator({ headers: { 'x-operator-token': 'a'.repeat(32) } });
  const asBob = refundRoutes.requireOperator({ headers: { 'x-operator-token': 'b'.repeat(32) } });
  check('正确口令识别到具体的人', asAlice === 'alice' && asBob === 'bob');

  const badToken = catchErr(() => refundRoutes.requireOperator({ headers: { 'x-operator-token': 'x'.repeat(32) } }));
  check('错误口令被拒绝', badToken && badToken.status === 401);

  const noToken = catchErr(() => refundRoutes.requireOperator({ headers: {} }));
  check('缺少口令被拒绝', noToken && noToken.status === 401);

  check('两人口令不同（可互相复核）', asAlice !== asBob);

  console.log('\nHTTP 层');
  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: serviceRoot,
    env: { ...process.env },
    stdio: 'ignore',
  });

  try {
    await wait(1600);

    const health = await fetch('http://127.0.0.1:18788/healthz');
    const healthBody = await health.json();
    check('healthz 可访问', health.ok && healthBody.ok === true);
    check('healthz 报告 mock 模式', healthBody.mock === true);

    const notFound = await fetch('http://127.0.0.1:18788/api/pay/nope');
    check('未知路由返回 404', notFound.status === 404);

    const preflight = await fetch('http://127.0.0.1:18788/api/pay/create', {
      method: 'OPTIONS',
      headers: { Origin: 'https://www.example.com' },
    });
    check('白名单来源返回 CORS 头',
      preflight.headers.get('access-control-allow-origin') === 'https://www.example.com');

    const blocked = await fetch('http://127.0.0.1:18788/api/pay/create', {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example.com' },
    });
    check('非白名单来源不返回 CORS 头',
      blocked.headers.get('access-control-allow-origin') === null);

    const noAuth = await fetch('http://127.0.0.1:18788/api/pay/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sku: 'plan_basic_m' }),
    });
    check('未登录下单返回 401', noAuth.status === 401);

    const refundNoAuth = await fetch('http://127.0.0.1:18788/api/refund/request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_no: 'PX1', refund_cents: 100, reason: '测试测试' }),
    });
    check('退款申请无口令返回 401', refundNoAuth.status === 401);

    const refundListNoAuth = await fetch('http://127.0.0.1:18788/api/refund/list');
    check('退款列表无口令返回 401', refundListNoAuth.status === 401);
  } finally {
    child.kill();
    await wait(300);
  }

  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
}

main().catch((err) => {
  console.error('冒烟测试异常:', err);
  process.exit(1);
});
