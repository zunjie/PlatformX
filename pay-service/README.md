# PlatformX pay-service

微信支付（Native 扫码）+ 支付宝（当面付）的收款服务。零运行时依赖，Node 20+。

```
浏览器 ──①下单──> pay-service ──②渠道下单──> 微信 / 支付宝
                      ▲                            │
                      └────────③异步回调───────────┘
                      │
                      └──④px_settle_order──> 云数据库
```

**三条不变式**：

1. 商户密钥只在服务端，前端只拿到一个 `qr_content`；
2. 积分只在渠道回调里发放，`create` / `status` 都不发货；
3. 同一笔订单重复回调只入账一次，由 `transaction_id` 唯一索引兜底。

---

## 一、域名与 HTTPS（已定）

**主体**：云南尊界科技有限公司**备案域**：`zunjiegroup.com`

### 1.1 域名规划

| 域名 | 用途 | 解析 | 证书 |
| --- | --- | --- | --- |
| `platformx.zunjiegroup.com` | 产品主站，**支付申请填这个** | A → 服务器 IP | 同一张 |
| `api.zunjiegroup.com` | 下单、轮询、**两个回调** | A → 服务器 IP | 同一张 |
| `zunjiegroup.com` / `www.zunjiegroup.com` | 公司现有官网，**完全不动** | 保持原解析 | 不签 |

一张证书两个 SAN，`certbot` 一条命令签完，续期自动。

**为什么不占用根域和 www**：这两个大概率已经在给公司官网用。一旦改解析，官网就断了；而且 ACME 验证要求域名指向本机，解析在别处必然签不出证书。所以只签 `platformx.` 和 `api.` 两个真正指向本机的子域。

**为什么主站也搬到这台服务器**：微信/支付宝审核会实际访问你填的网站。GitHub Pages 在国内访问不稳定，审核人员打不开就是驳回。既然 Nginx 已经装了，顺手把静态文件托管在同一台机器上，一份域名两个用途，审核最稳。GitHub Pages 可以继续用 `zunjie.github.io/PlatformX/` 作为预览环境。

> 如果以后想让产品站直接挂在 `www` 上，改三处即可：`nginx.zunjiegroup.conf` 的 `server_name`、`pay.env` 的 `ALLOWED_ORIGIN`、`issue-cert.sh` 的域名列表。

### 1.2 备案

支付申请要求「网站已备案」，且**备案主体 = 商户主体 = 云南尊界科技有限公司**。

1. 在云厂商（阿里云/腾讯云）买轻量应用服务器，服务器在哪家就在哪家备案；
2. 提交：营业执照、法人身份证、网站负责人核验照、域名证书；
3. 周期 7~20 个工作日，期间域名通常不能对外提供访问；
4. 主域备案通过后，`platformx`、`api` 子域自动可用，不用单独备。

**两个容易卡的细节**：

- ~~域名注册商必须在境内~~ **已确认：阿里云（万网），IANA 1599，境内，可直接提交备案**；
- **域名持有者必须与备案主体一致**。whois 因 ICANN 隐私政策不显示持有者，要登录阿里云「域名控制台 → 域名列表 → 管理 → 基本信息」确认，或直接下载域名证书看持有人。

  如果现在登记在法人个人名下，走阿里云「域名持有者信息修改（过户）」：已有实名模板的快速过户**数小时**完成，新上传资料的普通审核 **3~5 个工作日**。**过户不影响解析和访问**，但过户后 60 天内禁止转出注册商（提交时可选关闭该限制）。

  > 注意顺序：**必须先过户，再提交备案**。备案系统会校验持有者与主体是否一致，不一致直接驳回。串行下来 3~5 天 + 7~20 天。这是我上一版说反的地方——过户本身并不慢，慢的是它挡在备案前面。

### 1.3 HTTPS

- 证书：Let's Encrypt，免费，90 天有效，`certbot.timer` 自动续期；
- 协议：只开 TLS 1.2 / 1.3，关掉 1.0 / 1.1（微信支付要求）；
- 终止点：Nginx，应用只监听 `127.0.0.1:8787`，不直接暴露公网；
- HSTS：`max-age=31536000`，确认 HTTPS 稳定后再开 `includeSubDomains`。

签发：

```bash
sudo DOMAIN=zunjiegroup.com ACME_EMAIL=ops@zunjiegroup.com ./ops/issue-cert.sh
```

首次签发前，两条子域的 A 记录必须已指向本机、80 端口已放行（云厂商安全组 + 本机防火墙两道）。

### 1.4 回调地址（申请商户号时直接填这两个）

```
微信支付  https://api.zunjiegroup.com/api/pay/notify/wechat
支付宝    https://api.zunjiegroup.com/api/pay/notify/alipay
```

要求：HTTPS、公网可达、响应 < 5 秒、不能被 WAF 拦渠道 IP、不能有登录态校验。

---

## 二、目录结构

```
pay-service/
├── src/
│   ├── index.js              入口：路由挂载、健康检查、优雅退出
│   ├── config.js             环境变量加载 + 启动自检（缺配置直接退出）
│   ├── logger.js             单行 JSON 日志，敏感字段自动脱敏
│   ├── http.js               路由 / CORS / 原始请求体
│   ├── db.js                 云数据库 RPC（用户态透传 JWT，回调用 service key）
│   ├── auth.js               用户令牌校验（60s 缓存）
│   ├── ratelimit.js          单机限流
│   ├── tax.js                含税价拆分、红字发票金额（差分法防漂移）
│   ├── channels/
│   │   ├── wechat.js         APIv3 签名、Native 下单、验签、AES-GCM 解密、关单、退款
│   │   └── alipay.js         RSA2 签名、当面付下单、验签、关单、退款
│   ├── routes/pay.js         下单、轮询、两个回调
│   ├── routes/refund.js      退款：申请 / 复核 / 驳回 / 重试 / 列表
│   └── jobs/closeExpired.js  每分钟关掉超时未付的订单
├── migrations/
│   ├── 001_pay_settle.sql    订单扩展、入账 RPC、关单（需逐条执行）
│   ├── 002_refund_approval.sql  退款审批表（需逐条执行）
│   └── 003_invoices.sql      发票台账：蓝票/红票（需逐条执行）
├── ops/
│   ├── nginx.zunjiegroup.conf  Nginx 站点配置
│   ├── pay-service.service   systemd 单元
│   ├── issue-cert.sh         证书签发
│   └── deploy.sh             一键部署（幂等）
└── test/smoke.mjs            38 项自检，不需要真商户号
```

---

## 三、本地跑起来（不需要商户号）

```bash
cd pay-service
cp .env.example .env
# 把 PAY_MOCK 改成 1
npm run smoke     # 先确认代码本身没问题：17 项全过
npm run dev
curl http://127.0.0.1:8787/healthz
```

`PAY_MOCK=1` 时：

- `create` 不调渠道，返回 `qr_content = "MOCKPAY://..."`；
- 回调不验签，方便用 curl 灌假报文；
- 多出一个 `POST /api/pay/mock-pay`，前端点「模拟支付」直接调它完成入账。

**生产环境 `PAY_MOCK` 必须是 `0`**，否则 `mock-pay` 接口存在就是白送积分的后门。

---

## 四、部署

### 4.1 一次性准备

| 项 | 要求 |
| --- | --- |
| 服务器 | 2C2G 起，Ubuntu 22.04 / Debian 12，公网 IP |
| 安全组 | 放行 80、443；**不要**放行 8787 |
| DNS | `platformx`、`api` 两条 A 记录指向服务器 IP（根域和 www 不动） |
| 备案 | `zunjiegroup.com` 已备案，主体：云南尊界科技有限公司 |

### 4.2 部署

```bash
git clone https://github.com/zunjie/PlatformX.git /srv/PlatformX
cd /srv/PlatformX/pay-service
sudo DOMAIN=zunjiegroup.com ACME_EMAIL=ops@zunjiegroup.com bash ops/deploy.sh
```

脚本会：装依赖 → 建 `pay` 用户 → 同步代码到 `/opt/platformx/pay-service` → 生成 `/etc/platformx-pay/pay.env` → 签证书 → 装 Nginx 与 systemd → 自检。

首次执行会在生成 `pay.env` 后停下，等你填密钥。填完再跑一次脚本即可。

### 4.3 放密钥

```bash
sudo mkdir -p /etc/platformx-pay
sudo install -m 600 -o root -g pay apiclient_key.pem      /etc/platformx-pay/
sudo install -m 600 -o root -g pay wx_pub_key.pem         /etc/platformx-pay/
sudo install -m 600 -o root -g pay alipay_private_key.pem /etc/platformx-pay/
sudo install -m 600 -o root -g pay alipay_public_key.pem  /etc/platformx-pay/
sudo chmod 600 /etc/platformx-pay/pay.env
```

密钥用文件、不用环境变量：PEM 是多行文本，塞进 `EnvironmentFile` 会被截断。

### 4.4 数据库

三个迁移文件都需要**逐条**执行（云数据库控制台不支持多语句）。

| 文件 | 内容 | 顺序 |
| --- | --- | --- |
| `001_pay_settle.sql` | orders 加 11 字段、4 索引、入账/关单 RPC、orders 开 RLS | 1→7 |
| `002_refund_approval.sql` | `refund_requests` 表、在途唯一索引、权限收紧 | 1→3 |
| `003_invoices.sql` | 发票台账、退款补税额字段、金额自洽约束 | 1→4 |

`001` 的第 8 步（`REVOKE px_confirm_pay`）会打断现有前端的「我已完成支付」，**必须等前端发版后再执行**。前两个文件与 `003` 都可以先跑，不影响线上。

`003` 第 4 段是自检 `DO` 块，会用 `RAISE EXCEPTION` 报出金额不自洽的记录数，执行后看控制台输出确认「invoices 表校验通过」。

### 4.5 日常运维

```bash
journalctl -u pay-service -f               # 实时日志
systemctl restart pay-service              # 重启
curl -s http://127.0.0.1:8787/healthz      # 健康检查（Nginx 只放行本机访问 /healthz）
certbot renew --dry-run                    # 验证续期
```

---

## 五、接口契约

前端 `js/app.js` 需要按这个改。

### 5.1 下单

```http
POST /api/pay/create
Authorization: Bearer <用户 access token>
Content-Type: application/json

{ "sku": "plan_standard_m", "channel": "wechat" }
```

```json
{
  "order_no": "PX20261125193800123456",
  "amount_cents": 12900,
  "credits": 2000,
  "channel": "wechat",
  "qr_content": "weixin://wxpay/bizpayurl?pr=xxxx",
  "expire_at": "2026-11-25T19:53:00.000Z",
  "mock": false
}
```

- 金额由服务端按 `billing_skus` 核价，**请求里不要传价格**；
- `amount_cents === 0` 的免费档会直接返回 `{ "free": true, "state": {...} }`，没有二维码；
- 同一用户同一 SKU 25 秒内重复请求会返回同一笔订单（`reused: true`），防连点。

前端要做的：用 `qrcode` 库把 `qr_content` 渲染成二维码，替换掉现在的 `qrSvg()` 伪图形。

### 5.2 轮询状态

```http
GET /api/pay/status?order_no=PX20261125193800123456
Authorization: Bearer <token>
```

```json
{ "order_no": "...", "status": "paid", "credits": 2000, "paid_at": "2026-11-25T11:53:20Z" }
```

`status`：`pending` / `paid` / `closed`。到 `paid` 就关弹窗、刷新余额。轮询间隔 2 秒，弹窗关闭即停止。

**这个接口不发货**，只读状态。发货在回调里完成了。

### 5.3 回调

由渠道调用，不需要前端参与。响应格式两家不同，已在代码里处理：

| 渠道 | 成功响应 | 失败响应 |
| --- | --- | --- |
| 微信 | `200 {"code":"SUCCESS","message":"成功"}` | 非 200，渠道会重试 |
| 支付宝 | `200` 纯文本 `success` | 非 200 或非 `success` |

### 5.4 退款：双人复核

财务侧的操作，分三步。**发起人和复核人必须是两个人**，服务端强制校验，绕不过去。

所有接口都带各自的口令：

```http
X-Operator-Token: <本人口令>
```

**第一步：发起申请**

```http
POST /api/refund/request
{ "order_no": "PX...", "refund_cents": 12900, "reason": "用户申请，积分未使用" }
```

```json
{ "ok": true, "request_no": "RRM3K8X2A1463", "status": "pending", "requested_by": "zhang" }
```

校验：订单必须是 `paid`、金额不超可退余额、同一订单不能有在途申请（应用层 + 数据库唯一索引双保险）。

**第二步：另一名财务复核**

```http
POST /api/refund/approve
{ "request_no": "RRM3K8X2A1463", "note": "已核对聊天记录，同意" }
```

- 复核人 = 发起人 → `403 self_approval_forbidden`
- 复核通过后**同步调渠道退款**，成功则 `done`，失败则 `failed`（可重试）
- 用 `request_no` 作渠道退款单号，天然幂等，重复提交不会退两次

成功响应会直接给出红字发票金额，财务照这个开票，**不要再自己算**：

```json
{
  "ok": true,
  "status": "done",
  "refund_cents": 4300,
  "approved_by": "li",
  "red_invoice": {
    "gross_cents": 4300, "net_cents": 4057, "tax_cents": 243,
    "tax_rate": 0.06, "closes_invoice": false,
    "gross": "43.00", "net": "40.57", "tax": "2.43"
  }
}
```

`closes_invoice: true` 表示这笔退完等于订单全额，会冲平原蓝票，之后不能再退。

**第三步：驳回 / 撤回 / 重试**

```http
POST /api/refund/reject   { "request_no": "...", "reason": "不符合退款条件" }
POST /api/refund/retry    { "request_no": "..." }     # 仅 failed 状态
```

`retry` 会把单据退回 `pending` 重新走复核，**不允许直接重试绕过审批**。

**查询**

```http
GET /api/refund/list?status=pending&limit=50
```

**状态机**

```
pending ──复核通过──> approved ──渠道成功──> done
   │                     │
   │                     └──渠道失败──> failed ──重试──> pending
   └──驳回/撤回──> rejected
```

积分扣回按退款比例计算：全额退扣全部积分，部分退按比例扣，均写负向流水。

**已知的两个危险中间态**，代码里都做了显式处理并打错误日志：

| 状态 | 含义 | 处理 |
| --- | --- | --- |
| `failed` + note 含「渠道失败」 | 渠道没退成功 | 排查后 `retry`，重新走复核 |
| `failed` + note 含「账本更新失败」 | 钱退了但积分没扣回 | **必须人工对账**，不能自动重试（否则会退两次） |

### 5.5 含税与开票

**已确认口径**：云南尊界科技有限公司，**一般纳税人**，信息技术服务 **6%**，定价含税。

订单 `amount_cents` 就是用户实付金额，也就是价税合计、开票金额。支付时不再加税点。

| 商品 | 价税合计 | 不含税 | 税额 |
| --- | --- | --- | --- |
| 基础版月付 | 39.00 | 36.79 | 2.21 |
| 标准版月付 | 129.00 | 121.70 | 7.30 |
| 专业版月付 | 399.00 | 376.42 | 22.58 |
| 积分包 500 | 15.00 | 14.15 | 0.85 |

拆分由 `src/tax.js` 统一处理，不用手算：

```js
import { splitTax, redInvoiceFor } from './tax.js';
splitTax(12900);              // { gross: 12900, net: 12170, tax: 730, rate: 0.06 }
redInvoiceFor(12900, 8600, 4300); // 部分退款的红票金额
```

**三个必须遵守的点**：

1. **`net + tax` 严格等于 `gross`**，税额用减法得出，不做两次四舍五入。测试里遍历了 5 万笔金额验证无一分钱漂移。
2. **部分退款的红票用差分法算**：本笔税额 = `splitTax(已退+本笔).tax - splitTax(已退).tax`。若每笔独立四舍五入，¥129 分三次退会出现红票税额合计 729、比蓝票 730 少 1 分，冲不平。
3. **退款成功即锁定红票金额**，写入 `refund_requests.red_net_cents / red_tax_cents`，接口响应也返回 `red_invoice`。财务照抄，不再自己算。

`invoices` 表（迁移 `003`）是发票台账：蓝票红票同表，`kind` 区分，红票用 `origin_invoice_id` 指向蓝票。约束 `CHECK (net_cents + tax_cents = gross_cents)` 在库层面兜底，写错金额直接插不进去。

同一订单只能有一张有效蓝票、同一退款只能有一张红票，由部分唯一索引保证。

**开票动作仍在服务商后台完成**，本表只做台账。服务商（百望云 / 航天信息 / 全电直连）确定后，回填 `provider` / `provider_ref` 即可，结构不用改。

> 税会差异：收款当期产生增值税纳税义务，但积分属于未履约义务，会计上计入合同负债，待消耗或过期再确认收入。这部分由财务处理，系统只需保证 `orders` / `credit_ledger` / `invoices` 三张表可追溯。

---

## 六、前端改造清单

| 位置 | 现在 | 改成 |
| --- | --- | --- |
| `switchPlan()` | `rpc('px_create_order')` | `POST /api/pay/create` |
| `renderPayModal()` | `qrSvg(seed)` 伪二维码 | 用 `qr_content` 渲染真二维码 |
| 弹窗底部 | 「我已完成支付」按钮 | 删除，换成「支付遇到问题？」客服入口 |
| 弹窗 | 无倒计时 | 加 15 分钟倒计时 + 2 秒轮询 |
| `PAY_METHODS` | 点击只改样式 | 切换后重新下单，换二维码 |
| 充值包 | 同上 | 同上 |

「我已完成支付」这个按钮必须删干净——它现在是整个系统最大的资金漏洞。

---

## 七、上线检查清单

**配置**
- [ ] `PAY_MOCK=0`
- [ ] `DB_SERVICE_KEY` 已配（否则回调无法入账，启动会直接报错）
- [ ] `FINANCE_OPERATORS` 至少两人，口令各自由 `openssl rand -hex 24` 生成，**分别交给不同的人**
- [ ] 四个 PEM 文件权限 600，属主 `root:pay`
- [ ] `PUBLIC_BASE_URL` 与实际回调域名完全一致（`https://api.zunjiegroup.com`）
- [ ] `TAX_RATE=0.06`，`TAXPAYER_TYPE=general`（一般纳税人）

**数据库**
- [ ] `orders` 新增 11 个字段，4 个索引已建
- [ ] `orders` 已开 RLS，`authenticated` 只能读自己的订单（此前只收了写权限，没开 RLS）
- [ ] `refund_requests` 已建，`anon` / `authenticated` 均已 `REVOKE ALL`
- [ ] `px_settle_order` / `px_mark_refund` 只授给 `service_role`
- [ ] `px_attach_prepay` 只授给 `authenticated`
- [ ] `px_confirm_pay` 已对前端角色 REVOKE（前端发版后）
- [ ] `invoices` 表已建，`anon` 无权限，`authenticated` 只能 `SELECT` 自己的

**税务**
- [ ] 价目表含税金额与财务口径一致，未额外加税点
- [ ] 退款接口返回的 `red_invoice` 金额与财务开票金额一致
- [ ] 部分退款累计退完时，红票税额合计 = 蓝票税额（用 `tax.js` 的差分法，别手算）

**链路**
- [ ] 1 分钱真实支付，从下单到积分到账全通
- [ ] 同一回调重放 3 次，只入账一次
- [ ] 回调金额改小 1 分，被拒 + 告警
- [ ] 伪造签名回调，401 且无副作用
- [ ] 下单不付，15 分钟后自动关单，渠道侧也关闭
- [ ] 支付中途关弹窗再打开，轮询能恢复到已支付

**退款**
- [ ] 财务 A 发起，财务 B 复核，渠道退款成功，积分按比例扣回
- [ ] 财务 A 自己复核 → 403 拒绝
- [ ] 同一订单重复发起申请 → 409 拒绝
- [ ] 退款金额超过可退余额 → 400 拒绝
- [ ] 驳回后单据状态为 `rejected`，不可再复核
- [ ] `failed` 单据 `retry` 后回到 `pending`，需重新复核

**运维**
- [ ] `certbot renew --dry-run` 通过
- [ ] 日志里搜不到密钥明文
- [ ] 服务器时区 `Asia/Shanghai`，NTP 正常（验签依赖时间戳）

---

## 八、还没做的

| 项 | 说明 |
| --- | --- |
| 每日对账 | 需要接微信 `tradebill` 与支付宝账单下载，比对 `orders` |
| 退款异步通知 | 目前按渠道同步返回记状态；微信退款结果回调独立，尚未接入 |
| 财务后台页面 | 现在退款靠接口调用（curl / 内部工具），没有网页界面 |
| 多实例 | 限流是单机内存，扩到多台要换 Redis |
| 发票自动开具 | `invoices` 表已就绪，但还没接服务商（百望云 / 航天信息 / 全电直连），目前由财务手工开、系统记台账 |
| 自动续费 | 需要「周期扣款」资质，一期不做 |

方案背景、商户号申请流程、费率、合规风险见 [`../docs/payment-merchant-integration.md`](../docs/payment-merchant-integration.md)。
