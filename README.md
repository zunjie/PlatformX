# PlatformX — 开源模型驱动的办公 / 开发 / 设计工作台

纯静态的单页工作台，零构建、零运行时依赖：打开 `index.html` 即可运行。集成开源大模型调度、专家 / 技能 / 连接器能力市场、任务与项目协作、自动化编排与积分套餐体系。

- **在线使用**：<https://platformx.app.workbuddy.host/?sharecode=LGBT6NPMNN>
- **静态预览**：<https://zunjie.github.io/PlatformX/>
- **代码仓库**：<https://github.com/zunjie/PlatformX>

**中文** · [English](./README.en.md)

## 功能特性

| 模块 | 说明 |
| --- | --- |
| 工作台 | 办公 / 开发 / 设计三种模式，任务输入框支持拖拽附件（≤ 100 MB）、模型切换、提示词模板 |
| 任务 | 任务创建、状态流转、交付物附件、关键词搜索与筛选，支持 ⌘K 全局搜索、⌘N 新建 |
| 项目 | 多项目归档，任务按项目聚合统计 |
| 资料库 | 文档 / 表格 / 链接等资料索引，10 份已索引示例 |
| 专家 | 300 个专家角色，8 大领域分类（办公 / 开发 / 设计 / 数据 / 营销 / 运营 / 金融与法务 / 教育与研究） |
| 技能 | 327 个可调用技能，覆盖办公文档、代码开发、设计创作、数据处理等方向 |
| 连接器 | 302 个第三方服务连接器，7 类分组，含钉钉、Slack、Microsoft Teams、Telegram 等 |
| 自动化 | 10 个常用定时任务模板（日报汇总、周报生成、数据巡检、代码评审提醒等） |
| 套餐与积分 | 4 档会员（免费 / 基础 / 标准 / 高级）、每日签到、月度积分当月有效、按任务类型扣积分、闲时折扣、积分单价与充值包、消耗流水 |
| 账号 | 手机号验证码登录、微信扫码登录、账号绑定，登录后云端同步 |

品牌图标采用 [Simple Icons](https://simpleicons.org/)（CC0）还原真实品牌 Logo，共 190 个矢量 Logo + 110 个中文品牌色徽标。

## 技术栈

- **前端**：原生 HTML / CSS / JavaScript（ES2020+），无框架、无打包器
- **路由**：Hash 路由（`#/home`、`#/tasks`、`#/experts` …）
- **持久化**：`localStorage` 本地存储 + WorkBuddy Cloud 云端双写
- **云服务**：WorkBuddy Cloud SDK（Auth / Database / LLM / Storage），已本地化到 `js/workbuddy-cloud-sdk.js`，**不依赖任何 CDN**
- **测试**：Puppeteer + Chrome Headless 端到端用例

## 目录结构

```
platformx/
├── index.html                  # 单页入口
├── css/
│   └── styles.css              # 全站样式（设计令牌 + 组件）
├── js/
│   ├── app.js                  # 应用主逻辑：路由、渲染、事件、云同步
│   ├── data.js                 # 静态数据层：模型/技能/专家/连接器/自动化/套餐
│   ├── brand-icons.js          # 品牌图标映射（Simple Icons path + 中文品牌徽标）
│   ├── cloud.js                # 云服务客户端初始化
│   └── workbuddy-cloud-sdk.js  # 本地化云 SDK（离线可用）
├── assets/                     # Logo、favicon
└── qa/                         # 端到端测试脚本与报告
```

## 本地运行

任选一种方式（推荐静态服务器，避免 `file://` 下的跨域限制）：

```bash
# Python
python -m http.server 8080

# 或 Node
npx serve .
```

然后访问 <http://localhost:8080>。直接双击 `index.html` 也能运行，仅云服务能力降级为本地模式。

## 测试

`qa/` 下为 Puppeteer 端到端脚本，需本机安装 Chrome：

```bash
cd qa
npm install
node px-test.mjs          # 全量回归（63 项）
node cloud-test.mjs       # 云服务加载与登录入口
node top300-test.mjs      # 技能/专家/连接器数据完整性
```

Chrome 按平台自动探测，也可用 `CHROME_PATH=/path/to/chrome` 指定。脚本以 `file://` 加载页面，因此带 `--allow-file-access-from-files --disable-web-security` 参数。

CI 由 `.github/workflows/qa.yml` 驱动：每次 push 与 PR 自动跑全量回归，并把 `qa-result.json` 与截图作为构建产物上传。

## 部署

项目为纯静态站点，任意静态托管均可。

**GitHub Pages**（已启用，推送 `main` 自动重建）：

```bash
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY   # 沙箱代理会阻断 github.com 的 git 隧道
git add -A && git commit -m "更新说明" && git push
```

Pages 配置：source = `main` / 根目录，仓库根部的 `.nojekyll` 用于跳过 Jekyll 处理。

**WorkBuddy 应用托管**：正式环境 `https://platformx.app.workbuddy.host/`，保留云服务 Origin 白名单，云端登录与跨设备同步仅在该域名下可用。

## 云服务与计费

云服务客户端在 `js/cloud.js` 中初始化。计费是**服务端权威**的：套餐、余额、订单与流水全部落在云端数据库，前端只读，不能直接改。

数据表：

| 表 | 说明 |
| --- | --- |
| `user_state` | 每用户一行：`plan` / `credits` / `credit_period` / `last_check_in` / `streak` / `settings` |
| `tasks` | 每用户多行：`task_uid` + `payload`（JSONB） |
| `orders` | 预付费订单：服务端核价金额、SKU、状态（pending / paid）、支付方式、订单号 |
| `credit_ledger` | 积分流水：`delta` / `balance_after` / `reason` / `order_no`，写入后不可改 |
| `billing_plans` / `billing_skus` / `billing_task_costs` | 价格与计费规则目录，公开只读，仅服务端可改 |

计费 RPC（`SECURITY DEFINER`，只授权给 `authenticated`）：

| 函数 | 作用 |
| --- | --- |
| `px_bootstrap()` | 跨月发放会员积分，返回权威账户状态 |
| `px_create_order(sku, method)` | 按 SKU 服务端核价并生成订单（前端不传金额） |
| `px_confirm_pay(order_no)` | 订单置为 paid、入账、写流水，重复确认幂等返回 `status` |
| `px_spend_credits(mode)` | 按任务类型 + 闲时系数计价扣减，含任务数上限校验 |
| `px_check_in()` | 每日签到判定与发放（同日重复调用返回 `already_checked_in`） |
| `px_update_settings(settings)` | 只更新设置，不碰余额 |

权限边界：`authenticated` 对 `user_state` 只有 `SELECT`，对 `orders` / `credit_ledger` / 价格表只有 `SELECT`，且已收回 `TRUNCATE`；余额只能由上面这些函数修改。匿名访问（`auth.uid() = 'anon'`）会被全部计费函数拒绝，返回 `login_required`。

未登录时前端不调用任何计费 RPC，页面使用 `localStorage` 本地演示账本（会显示黄色提示条），充值与开通会员引导先登录。

> **Origin 白名单限制**：服务端强制校验来源域名。在 `zunjie.github.io` 等自定义域名下访问时，云端登录与计费不可用，其余功能正常。正式使用请走 `platformx.app.workbuddy.host`。

> **支付通道现状**：本仓库未接入真实支付网关（需要商户号、APIv3 密钥与独立后端服务）。当前模型是「服务端下单 + 核价 + 用户确认到账」：金额、订单、入账、流水都真实落库可审计，唯独扣款环节由用户在付款后点击确认。接入真实支付时，只需把 `px_confirm_pay` 的调用方从「前端确认」换成「支付平台异步回调 + 主动查单」，其余表与前端流程无需改动。

## 版本

当前版本 **v2.15**。近期变更：

- 专家 / 技能 / 连接器对齐真实 WorkBuddy 生态：真实存在的条目标记「官方」徽标并置顶，演示条目保留作为市场可探索项；技能扩容至 327、连接器 302（新增 cloud-service、library、mini-program-development、buddy-image-processing、buddy-multimodal-generation、workbuddy-html、workbuddy-sheetagent、workbuddy-xmind、workbuddy-finance-skill 等 27 个真实官方技能，及智能体邮箱等官方连接器）

- 充值与会员接入服务端真钱账本：订单、余额、流水落库可审计，前端无写权限；新增 6 个计费 RPC 与 5 张表

- 套餐与积分重构为积分会员制（参考即梦 AI）：4 档会员、每日签到、月度积分当月有效、按任务类型扣积分、闲时折扣
- 移动端三平台下载入口（iOS / Android / 鸿蒙，含二维码）暂时下线，相关实现保留在提交历史中，可按需恢复
- 微信支付 / 支付宝 Logo 与支付方式图标还原
- 云 SDK 本地化，彻底移除 jsdelivr CDN 依赖（消除网络抖动导致的白屏/降级）
- 品牌图标系统：190 个真实品牌矢量 Logo + 110 个中文品牌徽标
- 技能 / 专家 / 连接器扩容至各 300 条，8 大领域分类

## 声明

界面与数据为演示用途，模型能力、连接器状态、积分流水等均为前端模拟数据；真实接入时可将 `js/data.js` 替换为后端接口返回。

## 许可

[MIT](./LICENSE)
