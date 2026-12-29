# PlatformX 微信 / 支付宝商户号对接方案

> 版本 v1.1 ｜ 2026-11-25 ｜ 适用范围：PlatformX 智能工作台（套餐订阅 + 积分充值）
> 收款主体：**云南尊界科技有限公司** ｜ 备案域名：`zunjiegroup.com`
> 目标：把当前「点击即到账」的演示账本，替换为真实资金链路（下单 → 扫码 → 渠道回调 → 服务端入账）。

---

## 0. 结论先行

| 事项 | 结论 |
| --- | --- |
| 收款模式 | **直连商户**（自营收款）。不走服务商/聚合，费率最低、资金链路最干净 |
| 收款主体 | **云南尊界科技有限公司**，有限公司，可对公结算、可开票 |
| 首选产品 | 微信 **Native 支付**（PC 扫码）+ 支付宝 **当面付**（扫码）。两者都是二维码，与现有 UI 完全契合 |
| 域名 | `zunjiegroup.com`。产品站 `platformx.zunjiegroup.com`（支付申请填这个），接口 `api.zunjiegroup.com`（两个回调挂这里）。根域与 www 留给公司官网，不动 |
| 定价口径 | **含税价**。订单金额 = 实付金额 = 开票金额，支付时不再加税点 |
| 退款 | **公司财务负责，双人复核**。发起人不能复核自己的单据，服务端强制校验 |
| 新增组件 | 一台公网服务器 + Nginx + 上述两个子域，承载 5 个接口和 2 个回调 |
| 工期 | 备案 7~20 工作日（最长）；商户号审核 1~3 工作日；技术对接已完成骨架 |
| 资金成本 | 费率 0.6%（按流水）；服务器 ≈ ¥800/年 |

**必须先解决的两件事（按顺序）**：

1. 完成 `zunjiegroup.com` 的 ICP 备案（主体：云南尊界科技有限公司）。**注册商已在境内，无需域名转移，可直接提交备案**；
2. 在同一主体下申请微信支付商户号 + 支付宝商家签约。

> ⚠️ 备案是唯一的硬阻塞，通常 7~20 个工作日。注册商在境内省掉了 5~7 天转移期，但仍建议立刻提交，与技术开发并行。

---

## 1. 现状与差距

### 1.1 现有链路

```
用户点击套餐
   └─> rpc('px_create_order', { p_sku, p_method })
         └─> 服务端按 billing_skus 核价，写 orders(status='pending')，返回 order_no + amount_cents
   └─> openPayModal()  →  qrSvg() 生成**伪二维码**（视觉占位，不可扫）
   └─> 用户点击「我已完成支付」
         └─> rpc('px_confirm_pay', { p_order_no })
               └─> 直接置 paid + 加积分
```

### 1.2 三个必须修的问题

| # | 问题 | 影响 | 处置 |
| --- | --- | --- | --- |
| P0 | `px_confirm_pay` 由普通登录用户调用即可入账，**未校验真实收款** | 任何人可自助加积分，等于白送 | 生产环境 `REVOKE EXECUTE ... FROM authenticated`，仅保留 `service_role` 可调用 |
| P1 | 二维码是 `qrMatrix()` 生成的伪图形 | 无法真实支付 | 替换为渠道返回的 `code_url` / `qr_code` 渲染真二维码 |
| P2 | 入账依赖用户主动点击，无超时关单 | 脏数据、重复点、订单永久 pending | 引入 `expire_at` + 定时关单 + 前端轮询 |

### 1.3 现有可复用的部分（不用重写）

- `billing_skus` 服务端核价表（11 条 SKU）—— 价格不信任前端，这一点已经做对了；
- `orders` 表结构与状态机（`pending / paid / ...`）；
- `credit_ledger` 积分流水；
- `px_bootstrap / px_spend_credits / px_check_in` 等既有 RPC 的鉴权范式（`SECURITY DEFINER` + `REVOKE PUBLIC` + `auth.uid()` 非空校验）。

---

## 2. 商户号申请

### 2.1 主体与资质对照

| 项目 | 微信支付 | 支付宝 |
| --- | --- | --- |
| 支持主体 | 企业、个体工商户、政府、事业单位、社会组织 | 企业、个体工商户、个人（个人仅限部分产品，限额低） |
| 必需材料 | 营业执照、法人身份证、对公账户（个体户可用法人个人账户）、客服电话、经营场所 | 营业执照、法人身份证、对公账户 |
| 网站要求 | 已备案域名，页面含商品/服务介绍、价格、联系方式、退款说明 | 同左，审核会实际访问 |
| 审核时长 | 1~3 工作日 | 1~2 工作日 |
| 费用 | 开通免费，无年费 | 开通免费，无年费 |

### 2.2 经营类目选择（直接影响费率与过审率）

PlatformX 属于 **软件/信息技术服务**，建议这样选：

| 渠道 | 一级类目 | 二级类目 | 参考费率 |
| --- | --- | --- | --- |
| 微信支付 | 生活服务 /  IT 服务 | 软件/建站/技术开发、在线工具 | 0.6% |
| 支付宝 | 信息技术服务 | 软件服务、SaaS 服务 | 0.6%（部分 0.38%） |

**避坑**：不要选「虚拟充值」「游戏点卡」「预付卡」类目。这类目监管严格，且容易把「积分充值」认定为**单用途商业预付卡**，触发商务部门备案要求。

### 2.3 微信支付申请流程

1. **入口**：`pay.weixin.qq.com` → 接入微信支付 → 商户号申请（普通商户）
2. **填写**：主体信息（营业执照）、经营信息（类目、客服电话、网站域名）、结算账户
3. **验证**：法人微信扫码 + 对公账户打款验证（金额随机，几分钱）
4. **签约**：在线签署《微信支付服务协议》
5. **开通产品**（商户平台 → 产品中心）：
   - **Native 支付** —— 默认可用，PC 扫码，**首选**
   - **H5 支付** —— 需单独申请，要求网站已备案且内容合规，用于移动端浏览器
   - **JSAPI 支付** —— 需绑定已认证服务号（¥300/年），用于微信内打开
6. **获取凭据**（商户平台 → 账户中心 → API 安全）：
   - 商户号 `mchid`（10 位数字）
   - APIv3 密钥（32 位，自行设置，**只显示一次**）
   - API 证书 `apiclient_key.pem` + 证书序列号 `serial_no`
   - 微信支付公钥（或平台证书，用于回调验签）
7. **绑定 AppID**：商户号需关联一个 AppID（公众号 / 开放平台网站应用），Native 下单时必填

### 2.4 支付宝申请流程

1. **入口**：`open.alipay.com` → 商家中心 → 产品中心 → 自助签约
2. **签约产品**：
   - **当面付**（扫码）—— 首选，`alipay.trade.precreate`
   - **电脑网站支付**（跳转收银台）—— 备选，`alipay.trade.page.pay`
3. **提交资质**：营业执照、法人身份证、网站信息，审核 1~2 天
4. **创建应用**（开放平台 → 控制台 → 网页/移动应用），绑定 APPID
5. **配置密钥**（开发设置 → 接口加签方式）：
   - 生成 RSA2 应用私钥（2048 位），上传应用公钥
   - 下载**支付宝公钥**（用于验签回调）
   - 记录 `APPID` 与 `PID`（2088 开头，即支付宝商户号）
6. **设置授权回调地址 / 应用网关**（HTTPS）

### 2.5 凭据清单（落地时逐项核对）

```
微信支付
  WX_MCHID              商户号
  WX_APPID              绑定的 AppID
  WX_API_V3_KEY         APIv3 密钥（32 位）
  WX_SERIAL_NO          API 证书序列号
  WX_PRIVATE_KEY        apiclient_key.pem 内容（PEM）
  WX_PLATFORM_PUBLIC_KEY 微信支付公钥（PEM，验签用）

支付宝
  ALI_APPID             应用 APPID
  ALI_PID               商户 PID（2088...）
  ALI_PRIVATE_KEY       应用私钥（PEM）
  ALI_PUBLIC_KEY        支付宝公钥（PEM）
```

**存放原则**：全部进服务器环境变量或密钥管理服务（KMS / Secrets Manager），**绝不进 Git、绝不下发前端**。

---

## 3. 目标架构

```
┌──────────────┐   ① 下单     ┌─────────────────────┐
│  PlatformX   │ ───────────> │  pay-service (Node) │
│  前端 (静态) │ <─────────── │  持有商户密钥        │
└──────┬───────┘  ② 二维码内容 └──────┬──────────────┘
       │                              │ ③ 调渠道下单
       │ ④ 渲染二维码                  ▼
       │ ⑤ 轮询订单状态        ┌───────────────┐
       │                    │ 微信 / 支付宝  │
       │                              └───────┬───────┘
       │                                      │ ⑥ 异步回调（公网 HTTPS）
       │                              ┌───────▼──────────────┐
       └──────────────────────────────│ /api/pay/notify/*    │
                                      │ 验签 → 校验金额 → 入账 │
                                      └───────┬──────────────┘
                                              │ ⑦ 调 RPC
                                              ▼
                                      ┌───────────────┐
                                      │ 云数据库       │
                                      │ orders/ledger │
                                      └───────────────┘
```

**四条铁律**：

1. 商户密钥只存在于 `pay-service`，前端永远拿不到；
2. **入账只认渠道异步回调**，前端轮询只读状态，不作为入账依据；
3. 金额以服务端 `billing_skus` 核价为准，回调金额必须与之逐分比对；
4. 入账幂等：以渠道 `transaction_id` 唯一约束兜底，重复回调直接返回成功。

---

## 4. 数据库改造

### 4.1 orders 表扩展

```sql
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS pay_channel      text,           -- wechat / alipay
  ADD COLUMN IF NOT EXISTS prepay_id        text,           -- 微信 prepay_id
  ADD COLUMN IF NOT EXISTS qr_content       text,           -- code_url / qr_code
  ADD COLUMN IF NOT EXISTS transaction_id   text,           -- 渠道流水号（幂等键）
  ADD COLUMN IF NOT EXISTS paid_cents       integer,        -- 渠道实收金额
  ADD COLUMN IF NOT EXISTS expire_at        timestamptz,    -- 订单有效期（建议 15 分钟）
  ADD COLUMN IF NOT EXISTS closed_at        timestamptz,    -- 关单时间
  ADD COLUMN IF NOT EXISTS notify_payload   jsonb,          -- 回调原文（脱敏后留痕）
  ADD COLUMN IF NOT EXISTS refund_status    text DEFAULT 'none', -- none/partial/full
  ADD COLUMN IF NOT EXISTS refunded_cents   integer DEFAULT 0;

-- 幂等与查询索引
CREATE UNIQUE INDEX IF NOT EXISTS orders_no_uidx  ON public.orders(order_no);
CREATE UNIQUE INDEX IF NOT EXISTS orders_txn_uidx ON public.orders(transaction_id)
  WHERE transaction_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS orders_owner_created_idx ON public.orders(owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_pending_expire_idx ON public.orders(expire_at)
  WHERE status = 'pending';
```

### 4.2 新增 RPC（仅服务端角色可调用）

```sql
-- ① 附加预支付信息（下单成功后回填二维码）
CREATE OR REPLACE FUNCTION public.px_attach_prepay(
  p_order_no text, p_channel text, p_prepay_id text, p_qr text, p_expire timestamptz
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_uid text := auth.uid()::text;
BEGIN
  IF v_uid IS NULL OR v_uid = 'anon' THEN RAISE EXCEPTION 'login_required'; END IF;
  UPDATE orders SET pay_channel = p_channel, prepay_id = p_prepay_id,
         qr_content = p_qr, expire_at = p_expire, updated_at = now()
   WHERE order_no = p_order_no AND owner_id = v_uid::uuid AND status = 'pending';
  IF NOT FOUND THEN RAISE EXCEPTION 'order_not_found'; END IF;
  RETURN jsonb_build_object('ok', true);
END $$;

-- ② 渠道回调入账（幂等 + 金额校验）
CREATE OR REPLACE FUNCTION public.px_settle_order(
  p_order_no text, p_transaction_id text, p_paid_cents integer,
  p_channel text, p_payload jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_order orders; v_uid uuid;
BEGIN
  SELECT * INTO v_order FROM orders WHERE order_no = p_order_no FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'order_not_found'; END IF;

  -- 幂等：已入账直接返回成功，让渠道停止重试
  IF v_order.status = 'paid' THEN
    RETURN jsonb_build_object('ok', true, 'duplicated', true);
  END IF;
  IF v_order.status <> 'pending' THEN RAISE EXCEPTION 'order_not_pending'; END IF;

  -- 金额必须逐分一致
  IF v_order.amount_cents <> p_paid_cents THEN
    RAISE EXCEPTION 'amount_mismatch: expect %, got %', v_order.amount_cents, p_paid_cents;
  END IF;

  UPDATE orders SET status = 'paid', paid_at = now(), transaction_id = p_transaction_id,
         paid_cents = p_paid_cents, pay_channel = p_channel,
         notify_payload = p_payload, updated_at = now()
   WHERE id = v_order.id;

  v_uid := v_order.owner_id;
  -- 发放权益：套餐切换 / 积分入账（复用既有逻辑）
  PERFORM public.px_grant_benefits(v_uid, v_order.sku, v_order.credits, v_order.plan_id);

  RETURN jsonb_build_object('ok', true);
END $$;

-- ③ 生产环境锁定：只允许 service_role 调用
REVOKE EXECUTE ON FUNCTION public.px_attach_prepay(text,text,text,text,timestamptz) FROM PUBLIC, authenticated, anon;
REVOKE EXECUTE ON FUNCTION public.px_settle_order(text,text,integer,text,jsonb) FROM PUBLIC, authenticated, anon;

-- ④ 废弃演示入账口（关键安全修复）
REVOKE EXECUTE ON FUNCTION public.px_confirm_pay(text) FROM authenticated, anon;
```

> `px_grant_benefits` 是把现有 `px_confirm_pay` 里的发权益逻辑抽出来的内部函数，供入账复用。若暂不重构，也可在 `px_settle_order` 内直接内联原逻辑。

### 4.3 订单状态机

```
created ──下单成功──> pending ──回调成功──> paid ──退款──> refunded
                        │
                        ├──超时未付──> closed
                        └──渠道关闭──> closed
```

只允许 `pending → paid / closed`，`paid → refunded`。其余转移一律拒绝。

---

## 5. 服务端接口设计

`pay-service` 只需 5 个路由，无状态，可水平扩展。

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| POST | `/api/pay/create` | 用户 JWT | 入参 `{ sku, channel }`；服务端核价 → 调渠道下单 → 回填 `qr_content` → 返回 `{ order_no, qr_content, amount_cents, expire_at }` |
| GET | `/api/pay/status` | 用户 JWT | 入参 `?order_no=`；返回 `{ status, credits }`；仅查询，不入账 |
| POST | `/api/pay/notify/wechat` | 验签 | 微信回调，AES-GCM 解密后入账 |
| POST | `/api/pay/notify/alipay` | 验签 | 支付宝回调，RSA2 验签后入账 |
| POST | `/api/refund/request` | 财务口令 | 发起退款申请，落 `pending` |
| POST | `/api/refund/approve` | 另一名财务口令 | 复核通过 → 调渠道退款 → `done` |
| POST | `/api/refund/reject` | 财务口令 | 驳回或发起人撤回 |
| POST | `/api/refund/retry` | 财务口令 | `failed` 单据退回 `pending` 重新复核 |
| GET | `/api/refund/list` | 财务口令 | 按状态查审批单 |

**退款的硬规则**：发起人与复核人必须是两个不同的人，服务端比对 `requested_by` / `approved_by`，相同直接 403。这条不靠流程约束，靠代码。

**下单接口要点**：

- 价格**只从 `billing_skus` 读**，前端传的价格一律忽略；
- 同一用户同一 SKU 在 30 秒内重复下单，返回已有 pending 订单（防连点产生垃圾单）；
- 每用户下单限流 10 次/分钟；
- `time_expire` 设 15 分钟，与 `expire_at` 一致；
- `description` 用固定文案（如「PlatformX 标准版月付」），过长会被渠道截断。

---

## 6. 代码骨架

### 6.1 微信支付（APIv3 / Native）

```js
// pay-service/wechat.js
import crypto from 'node:crypto';

const {
  WX_MCHID, WX_APPID, WX_API_V3_KEY, WX_SERIAL_NO,
  WX_PRIVATE_KEY, WX_PLATFORM_PUBLIC_KEY, NOTIFY_BASE,
} = process.env;

const API = 'https://api.mch.weixin.qq.com';

function buildAuth(method, path, body = '') {
  const ts = Math.floor(Date.now() / 1000).toString();
  const nonce = crypto.randomBytes(16).toString('hex');
  const message = `${method}\n${path}\n${ts}\n${nonce}\n${body}\n`;
  const signature = crypto.createSign('RSA-SHA256')
    .update(message).sign(WX_PRIVATE_KEY, 'base64');
  return `WECHATPAY2-SHA256-RSA2048 mchid="${WX_MCHID}",nonce_str="${nonce}",` +
         `signature="${signature}",timestamp="${ts}",serial_no="${WX_SERIAL_NO}"`;
}

// Native 下单：返回 code_url，前端把它渲染成二维码
export async function createNative({ outTradeNo, description, totalCents, expireAt }) {
  const path = '/v3/pay/transactions/native';
  const body = JSON.stringify({
    appid: WX_APPID,
    mchid: WX_MCHID,
    description,
    out_trade_no: outTradeNo,
    time_expire: expireAt,            // RFC3339，如 2026-11-25T19:45:00+08:00
    notify_url: `${NOTIFY_BASE}/api/pay/notify/wechat`,
    amount: { total: totalCents, currency: 'CNY' },
  });
  const res = await fetch(API + path, {
    method: 'POST',
    headers: {
      Authorization: buildAuth('POST', path, body),
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`wx native failed: ${res.status} ${JSON.stringify(data)}`);
  return { codeUrl: data.code_url };
}

// 回调验签：timestamp\nnonce\nbody\n
export function verifyNotify(headers, rawBody) {
  const ts = headers['wechatpay-timestamp'];
  const nonce = headers['wechatpay-nonce'];
  const sig = headers['wechatpay-signature'];
  if (!ts || !nonce || !sig) return false;
  // 防重放：时间戳偏差超过 5 分钟视为无效
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const message = `${ts}\n${nonce}\n${rawBody}\n`;
  return crypto.createVerify('RSA-SHA256')
    .update(message).verify(WX_PLATFORM_PUBLIC_KEY, sig, 'base64');
}

// 解密 resource（AES-256-GCM）
export function decryptResource(resource) {
  const buf = Buffer.from(resource.ciphertext, 'base64');
  const tag = buf.subarray(buf.length - 16);
  const data = buf.subarray(0, buf.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', WX_API_V3_KEY, resource.nonce);
  decipher.setAAD(Buffer.from(resource.associated_data || ''));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}
```

回调处理：

```js
app.post('/api/pay/notify/wechat',
  express.raw({ type: '*/*' }),   // 必须拿原始 body，不能先 JSON.parse
  async (req, res) => {
    const raw = req.body.toString('utf8');
    if (!verifyNotify(req.headers, raw)) return res.status(401).send('bad signature');

    const notify = JSON.parse(raw);
    if (notify.event_type !== 'TRANSACTION.SUCCESS') {
      return res.json({ code: 'SUCCESS', message: 'ignored' });
    }
    const tx = JSON.parse(decryptResource(notify.resource));

    // 校验商户号与 AppID，防止串单
    if (tx.mchid !== process.env.WX_MCHID || tx.appid !== process.env.WX_APPID) {
      return res.status(400).send('mchid/appid mismatch');
    }

    await callRpc('px_settle_order', {
      p_order_no: tx.out_trade_no,
      p_transaction_id: tx.transaction_id,
      p_paid_cents: tx.amount.total,
      p_channel: 'wechat',
      p_payload: { trade_state: tx.trade_state, success_time: tx.success_time },
    });

    res.json({ code: 'SUCCESS', message: '成功' });   // 必须这样应答，否则渠道持续重试
  });
```

### 6.2 支付宝（当面付）

```js
// pay-service/alipay.js
import crypto from 'node:crypto';

const { ALI_APPID, ALI_PRIVATE_KEY, ALI_PUBLIC_KEY, NOTIFY_BASE } = process.env;

function signParams(params) {
  const content = Object.keys(params)
    .filter(k => k !== 'sign' && k !== 'sign_type' && params[k] !== '' && params[k] != null)
    .sort()
    .map(k => `${k}=${params[k]}`)
    .join('&');
  return crypto.createSign('RSA-SHA256').update(content, 'utf8')
    .sign(ALI_PRIVATE_KEY, 'base64');
}

export async function precreate({ outTradeNo, subject, totalAmount }) {
  const params = {
    app_id: ALI_APPID,
    method: 'alipay.trade.precreate',
    format: 'JSON',
    charset: 'utf-8',
    sign_type: 'RSA2',
    timestamp: new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }),
    version: '1.0',
    notify_url: `${NOTIFY_BASE}/api/pay/notify/alipay`,
    biz_content: JSON.stringify({
      out_trade_no: outTradeNo,
      total_amount: totalAmount,          // 字符串，单位元，两位小数
      subject,
      timeout_express: '15m',
    }),
  };
  params.sign = signParams(params);

  const res = await fetch('https://openapi.alipay.com/gateway.do', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
    body: new URLSearchParams(params),
  });
  const json = await res.json();
  const r = json.alipay_trade_precreate_response;
  if (r.code !== '10000') throw new Error(`alipay precreate failed: ${r.sub_msg || r.msg}`);
  return { qrCode: r.qr_code };
}

// 回调验签（支付宝为 form 表单 POST）
export function verifyNotify(body) {
  const sign = body.sign;
  if (!sign) return false;
  const content = Object.keys(body)
    .filter(k => k !== 'sign' && k !== 'sign_type' && body[k] !== '')
    .sort()
    .map(k => `${k}=${body[k]}`)
    .join('&');
  return crypto.createVerify('RSA-SHA256').update(content, 'utf8')
    .verify(ALI_PUBLIC_KEY, sign, 'base64');
}
```

回调处理：

```js
app.post('/api/pay/notify/alipay', express.urlencoded({ extended: false }), async (req, res) => {
  const b = req.body;
  if (!verifyNotify(b)) return res.status(401).send('fail');
  if (b.app_id !== process.env.ALI_APPID) return res.status(400).send('fail');
  if (!['TRADE_SUCCESS', 'TRADE_FINISHED'].includes(b.trade_status)) return res.send('success');

  await callRpc('px_settle_order', {
    p_order_no: b.out_trade_no,
    p_transaction_id: b.trade_no,
    p_paid_cents: Math.round(Number(b.total_amount) * 100),
    p_channel: 'alipay',
    p_payload: { trade_status: b.trade_status, gmt_payment: b.gmt_payment },
  });

  res.type('text/plain').send('success');   // 必须是小写 success 纯文本
});
```

### 6.3 前端改造点（`js/app.js`）

| 位置 | 现状 | 改为 |
| --- | --- | --- |
| `switchPlan()` | `rpc('px_create_order')` | `POST /api/pay/create`，拿 `qr_content` |
| `openPayModal()` | `qrSvg(seed)` 伪二维码 | 用 `qrcode` 库把 `qr_content` 渲染为真二维码 |
| `renderPayModal()` | 静态提示 | 增加 15 分钟倒计时 + 2 秒轮询 `/api/pay/status` |
| 「我已完成支付」按钮 | 触发 `px_confirm_pay` | **删除**，改为「支付遇到问题？」客服入口；到账由轮询/回调驱动 |
| `PAY_METHODS` | 两个按钮不生效 | 切换 `channel` 后重新下单并刷新二维码 |

前端二维码渲染建议用轻量库（`qrcode` 或 `qrcode-generator`，约 20KB），本地化引入，延续当前「不依赖 CDN」的策略。

---

## 7. 安全与运维

### 7.1 资金安全清单

- [ ] `px_confirm_pay` 已对前端角色 `REVOKE`，仅 `service_role` 可调
- [ ] 回调必须验签，且校验 `mchid` / `appid` / `seller_id` 与自家一致
- [ ] 回调金额与 `orders.amount_cents` 逐分比对，不一致拒绝并告警
- [ ] `transaction_id` 唯一索引，重复回调返回成功但不重复发货
- [ ] 回调处理在数据库事务内完成（`FOR UPDATE` 锁行）
- [ ] 订单 15 分钟过期，定时任务每小时关单并调渠道关单接口
- [ ] 退款走独立接口 + 二级审批，写 `refund_*` 并同步扣回积分
- [ ] 服务器时间同步（NTP），回调验签依赖时间戳
- [ ] 商户私钥文件权限 600，仅服务进程可读

### 7.2 回调地址要求

- 必须是 **HTTPS + 备案域名**，不支持 IP、不支持 80 端口；
- 必须公网可达，响应时间 < 5 秒；
- 不能有反爬/WAF 拦截渠道 IP；
- 微信重试策略：15s / 15s / 30s / 3m / 10m / 20m / 30m / 30m / 30m / 60m / 3h×6，共 15 次 / 24 小时；
- 支付宝重试：4m 内 8 次（按 4m, 10m, 10m, 1h, 2h, 6h, 15h 的间隔）。

> 因此回调处理**必须幂等且快速返回**。重活（发积分、发通知）建议先落库再异步处理。

### 7.3 监控告警

| 指标 | 阈值 | 动作 |
| --- | --- | --- |
| 回调验签失败率 | > 1% | 立即告警（可能是密钥错配或伪造攻击） |
| pending 订单数 | > 50 且持续 10 分钟 | 告警（可能回调未通） |
| 支付成功率 | < 80% | 告警（渠道故障） |
| 对账差异笔数 | > 0 | 告警 + 人工核查 |

### 7.4 每日对账

1. 微信：`GET /v3/bill/tradebill?bill_date=YYYY-MM-DD&bill_type=ALL` → 下载 gzip CSV；
2. 支付宝：`alipay.data.dataservice.bill.downloadurl.query` → 下载 zip CSV；
3. 与 `orders WHERE status='paid' AND paid_at::date = 昨日` 比对三要素：订单号、金额、渠道流水号；
4. 差异分类：
   - 渠道有、本地无 → 回调丢失，**补单**（手工触发 `px_settle_order`）；
   - 本地有、渠道无 → 数据异常，核查是否被篡改；
   - 金额不符 → 立即冻结该用户权益并人工介入。

---

## 8. 退款策略（虚拟商品）

积分/订阅属于虚拟商品，退款规则需在用户协议中前置约定：

| 场景 | 处理 |
| --- | --- |
| 支付成功但积分未到账 | 全额退，或补发 |
| 积分未消耗，7 天内申请 | 全额退（扣回积分） |
| 积分已部分消耗 | 按剩余比例退，已消耗部分不退 |
| 订阅已生效且已使用 | 不支持退款，可申请转到下期 |
| 重复支付 | 全额退多余订单 |

技术上：退款调 `POST /v3/refund/domestic/refunds`（微信）或 `alipay.trade.refund`（支付宝），成功后写 `refund_status`、`refunded_cents`，并在 `credit_ledger` 记一笔负向流水。**不要直接改 `orders.status`**，保留 `paid` 状态 + `refund_status` 字段，便于对账追溯。

**审批落地（已实现）**：财务 A 发起 → 落 `refund_requests(status=pending)` → 财务 B 复核 → 置 `approved` → 调渠道 → 置 `done`。发起人 = 复核人直接 403；同一订单同时只允许一笔在途申请（数据库部分唯一索引兜底）；渠道单号用申请单号，天然幂等，不会退两次。渠道失败置 `failed` 可重试，重试必须重新走复核，不能绕过审批。

---

## 9. 实施计划

| 阶段 | 内容 | 人日 | 依赖 |
| --- | --- | --- | --- |
| **P0 资质** | 主体注册、域名购买、ICP 备案、服务器与 HTTPS | 1~3 周（等待为主） | 无，**立即启动** |
| **P1 商户号** | 微信支付申请 + 产品开通 + 密钥配置；支付宝签约 + 应用创建 | 1~2 周（等待为主） | P0 |
| **P2 后端骨架** | `pay-service` 脚手架、配置管理、RPC 调用封装、日志 | 1 | P0 |
| **P3 微信 Native** | 下单、二维码返回、回调验签解密、入账、关单 | 2 | P1、P2 |
| **P4 支付宝当面付** | 下单、回调验签、入账 | 1 | P1、P2 |
| **P5 数据库** | orders 扩展、`px_settle_order`、权限收紧、`px_confirm_pay` 下线 | 1 | P2 |
| **P6 前端** | 真二维码、倒计时、轮询、按钮改造、异常态 | 1 | P3 |
| **P7 联调验收** | 1 分钱真实支付全链路、重复回调、金额篡改、超时关单 | 1 | P3~P6 |
| **P8 上线** | 对账脚本、监控告警、退款流程、灰度放量 | 1 | P7 |

**关键路径**：P0 备案 → P1 商户号 → P3 微信对接。代码部分可以并行开发，用沙箱/模拟回调先行验证。

### 联调验收用例（必须全过）

1. 正常支付 → 回调入账 → 积分到账 → 流水可查；
2. 同一回调重放 3 次 → 只入账一次；
3. 回调金额少 1 分 → 拒绝入账并告警；
4. 伪造签名回调 → 401，无副作用；
5. 下单后不支付 15 分钟 → 自动关单，渠道侧订单同步关闭；
6. 支付中途关闭弹窗再打开 → 轮询到已支付状态并正确展示；
7. 两个浏览器同时打开同一订单 → 只有一次发货；
8. 退款 → 积分扣回 → `credit_ledger` 出现负向流水 → 对账平衡。

---

## 10. 成本估算

| 项目 | 费用 | 说明 |
| --- | --- | --- |
| 域名 | **¥0** | `zunjiegroup.com` 已有 |
| ICP 备案 | 免费 | 7~20 工作日 |
| 云服务器 2C2G | ¥600~1200/年 | 轻量应用服务器足够 |
| SSL 证书 | 免费 | Let's Encrypt，自动续期 |
| 微信认证服务号 | ¥300/年 | 仅 JSAPI 支付需要，Native 不需要 |
| 支付费率 | 0.6% | 按实际流水，无月费 |
| **首年固定成本** | **≈ ¥600~1200** | 不含费率 |

以月流水 ¥10 万计，手续费约 ¥600/月。

---

## 11. 风险清单

| 风险 | 等级 | 应对 |
| --- | --- | --- |
| 二级域名无法申请支付 | **高** | 必须买独立域名并备案，主体与商户一致 |
| 「积分充值」被认定为单用途预付卡 | **高** | 产品命名为「算力资源包/服务额度」；协议明确不可提现、不可转让、有有效期；避免「充值」「余额」字样 |
| 类目选错导致费率上浮或驳回 | 中 | 选「软件服务/信息技术服务」，提交时附产品说明截图 |
| 自动续费需「周期扣款」资质 | 中 | 一期不做自动续费，改为到期前 3 天站内/邮件提醒 + 手动续费 |
| 个人主体无法接入 | 中 | 注册个体工商户（成本低，可对私结算） |
| 回调丢失导致用户已付未到账 | 中 | 每日对账 + 补单工具 + 用户侧「支付问题」入口 |
| 恶意刷单/薅羊毛 | 中 | 下单限流、同 SKU 冷却、异常订单人工审核 |
| 退款纠纷 | 低 | 明确退款规则，保留 180 天订单与聊天记录 |

---

## 12. 备选方案对比

| 方案 | 费率 | 对接工作量 | 资质 | 适用 |
| --- | --- | --- | --- | --- |
| **直连微信 + 支付宝**（推荐） | 0.6% | 中（两套 API） | 企业/个体户 | 自营收款，长期最优 |
| 聚合支付（Ping++ / 连连等） | 0.7%~0.9% | 低（一套 API） | 部分可协助 | 快速上线，多通道自动切换 |
| 微信「电商收付通」/ 支付宝「直付通」 | 0.6% + 分账费 | 高 | 平台类资质 | 未来做多商户分账时再考虑 |
| 第三方个人收款码 + 人工核销 | — | 极低 | 无 | **不合规，不建议**（二清风险、无法对账、易被封） |

> 若追求最快上线且能接受 0.1~0.3% 的额外成本，可先用聚合支付跑通，后续再切直连。但**资金必须由持牌机构直接结算到你方账户**，否则涉嫌二清。

---

## 13. 已确认 / 仍待确认

### 已确认（2026-11-25）

| 项 | 结论 |
| --- | --- |
| 收款主体 | **云南尊界科技有限公司**（有限公司，对公结算） |
| 备案域名 | `zunjiegroup.com`，产品站 `platformx.zunjiegroup.com`，接口 `api.zunjiegroup.com` |
| 定价口径 | **含税价**，订单金额即实付金额、即开票金额 |
| 退款审批 | **公司财务负责，双人复核**：发起人不能复核自己的单据 |
| 域名注册商 | **境内**，无需转入，可直接提交 ICP 备案 |
| 纳税人身份 | **一般纳税人**，增值税率 **6%**（信息技术服务），可开增值税专用发票 |

### 仍待确认

1. 积分有效期设定（建议 12 个月滚动过期，需在协议中写明）。
2. 是否支持对公转账/线下打款（B 端客户常见需求，可与扫码并行）。
3. 开票走哪家服务商（百望云 / 航天信息 / 税局全电发票直连），决定 `invoices` 表的对接字段。

---

## 13.1 税务口径（一般纳税人，6%）

定价含税，因此订单金额 = 实付金额 = 价税合计。拆税公式固定：

```
不含税金额 = 价税合计 / (1 + 6%)
税额       = 价税合计 - 不含税金额
```

按现行价目表测算（单位：元，四舍五入到分）：

| 商品 | 价税合计 | 不含税 | 税额 |
| --- | --- | --- | --- |
| 基础版月付 | 39.00 | 36.79 | 2.21 |
| 标准版月付 | 129.00 | 121.70 | 7.30 |
| 专业版月付 | 399.00 | 376.42 | 22.58 |
| 积分包 500 | 15.00 | 14.15 | 0.85 |

**三条财务规则**：

1. **税额按订单逐笔计算，不能按月度汇总倒算**。逐笔算与汇总算会差几分钱，对账时对不上；
2. **退款开红字发票**，金额严格等于 `refund_cents`，不做四舍五入调整；
3. **部分退款不重开发票**，只开红字冲减对应金额，原蓝票保持有效。

**税会差异提示**：收款当天产生增值税纳税义务（预收货款性质按开票时点确认），但会计上积分属于未履约义务，应计入合同负债，待消耗或过期时确认收入。这部分由财务处理，系统只需保证 `orders` / `credit_ledger` / `invoices` 三张表可追溯。

**发票独立建表**，不写 `orders`。支付流水必须不可变才能对账，发票状态会反复流转（待开 / 已开 / 已红冲），混在一起会污染流水。

---

## 附录 A：微信支付 Native 下单报文示例

```json
{
  "appid": "wx1234567890abcdef",
  "mchid": "1900000109",
  "description": "PlatformX 标准版月付",
  "out_trade_no": "PX20261125193000123456",
  "time_expire": "2026-11-25T19:45:00+08:00",
  "notify_url": "https://api.zunjiegroup.com/api/pay/notify/wechat",
  "amount": { "total": 12900, "currency": "CNY" },
  "attach": "sku=plan_standard_m"
}
```

响应：

```json
{ "code_url": "weixin://wxpay/bizpayurl?pr=xxxxxxxx" }
```

前端用 `qrcode` 库把 `code_url` 渲染成二维码即可，用户微信扫码完成支付。

## 附录 B：支付宝当面付请求示例

```
POST https://openapi.alipay.com/gateway.do
Content-Type: application/x-www-form-urlencoded;charset=utf-8

app_id=2021000000000000
&method=alipay.trade.precreate
&format=JSON
&charset=utf-8
&sign_type=RSA2
&timestamp=2026-11-25 19:30:00
&version=1.0
&notify_url=https://api.zunjiegroup.com/api/pay/notify/alipay
&biz_content={"out_trade_no":"PX20261125193000123456","total_amount":"129.00","subject":"PlatformX 标准版月付","timeout_express":"15m"}
&sign=xxxxx
```

响应中 `alipay_trade_precreate_response.qr_code` 即为二维码内容。

---

## 附录 C：代码骨架在哪

方案对应的可运行骨架已落地在 [`../pay-service/`](../pay-service/README.md)：

| 内容 | 路径 |
| --- | --- |
| 服务说明、域名与 HTTPS 方案、接口契约 | `pay-service/README.md` |
| 微信 APIv3 / 支付宝 RSA2 实现 | `pay-service/src/channels/` |
| 接口业务逻辑 | `pay-service/src/routes/pay.js` |
| 数据库迁移（含 RLS 收口） | `pay-service/migrations/001_pay_settle.sql` |
| Nginx / systemd / 证书 / 部署 | `pay-service/ops/` |
| 自检（17 项，不需要商户号） | `npm run smoke` |

---

*本文档为对接方案，具体密钥、商户号、域名等信息在申请完成后填入环境变量，不写入代码仓库。*
