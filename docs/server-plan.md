# TF 应用接入与独立服务

2026-12-15 · [能力清单与开发计划](roadmap.md) · [Next.js 内嵌](pageon-next.md) · [自动切换](routing-plan.md) · [Docker 部署](../deploy/README.md)

**已有 Node.js 后端的应用可以直接嵌入 TF。** [PageOn 接入方案](pageon-next.md)使用 Next.js 服务端 SDK，沿用应用的登录、文档权限和数据库，一次部署即可。多个独立应用需要一个统一的 OpenAI 兼容地址时，可运行 TF Server。两种方式共用模型发现、产品权限、预算和切换逻辑。

## 部署取舍

| 场景 | 身份和凭据 | 额度与状态 |
| --- | --- | --- |
| 进程内 SDK | 宿主保管上游凭据，调用时由后端固定 `productId`，传入可信的 `clientId`、`sessionId` | 显式配置默认在内存计数。单机可设 `quotaFile`，多实例可传 `sharedBudget` |
| 独立 Server | 每个产品后端持有不同的网关 Key，只有 TF 持有上游凭据 | 单实例，工作目录下的 SQLite 持久化次数，进程内限制并发 |
| 个人桌面与 CLI | 本机使用自己的账号，可启用回环免密 | 同一工作目录共用配置和次数记录。桌面授权不会自动同步到服务器 |

插件可由 TF 独立安装和授权，无需运行 Magpie。支持范围见[兼容计划](magpie-compatibility.md)。在应用中只选择已审查的推理插件。建议 Next.js 首先验证直连 API。

## 服务器和 SDK 如何核价

个人和产品共用[渠道价格规则](../config/pricing.json)。TF 启动时同步云端目录，常驻运行时默认每 10 分钟复查。直连渠道从上游 API 同源的目录读取价格，默认请求 `GET /models`（相对于渠道的 API 根地址）。插件从当前账号的供应商目录读取免费标记。价格同步不发送对话，也不扣 TF 推理预算。

- 同步失败立即停用该渠道。官方目录缺少型号、缺少免费证据、出现非零费用或冲突标记时，停用对应型号。没有可自动核价接口的渠道保持停用。核验结果满 15 分钟失效，恢复前需要再次核验成功。
- 即使填写了静态名单、`allowance`、赠额、试用期或请求预算，也要通过核价。历史实测成功无法证明现在免费。指定完整模型 ID、沿用会话、重试和视频查询都受同一限制。
- 产品请求还会在目录距上次刷新满 60 秒时按需复查已授权来源。后台任务被暂停时，这项检查仍会在请求路径执行。产品的账号权限和预算另行核验。

## 账号权益核验

从[完整产品配置模板](../examples/products.config.json)开始。产品的 `models` 写完整的 `渠道ID/模型ID`，渠道的 `entitlements` 按上游原始模型 ID 填写。每个账号分别核实，未确认时保留 `{"type":"unknown"}`。

下面仅演示一条记录的结构。使用时填自己的账号别名、核验时间和脱敏依据，避免放入密钥或个人信息。

```json
{
  "entitlements": {
    "writer": {
      "type": "periodic",
      "account": "account-a",
      "usage": "product",
      "hardStop": true,
      "verifiedAt": "2026-12-14T10:00:00+08:00",
      "evidence": "内部核验记录编号，覆盖产品用途和超额即停"
    }
  }
}
```

- `zero` 表示零价，`periodic` 表示周期赠额，`trial` 表示试用且必须有 `expiresAt`，`unknown` 暂停产品使用。缺少核验依据、核验时间在未来、已到期、仅限 `personal` 或未确认超额即停的模型不能用于产品。
- 产品名单、账号权益和当前价格必须同时符合要求。插件需按[插件规则](plugins.md#额度与切换)明确声明免费且无计费冲突。任务插件不能接收产品请求。
- 账号标签和核验依据由部署者维护，TF 无法读取真实合同或自动验证密钥对应的账号。授权失效后当前实例会停用该来源。换账号、更新产品配置或重新授权后，复核权益并重建 SDK 实例或重启服务。产品模式禁止在线替换渠道。

## 独立产品 Key

SDK 传 `gateway.chatCompletions(body, { productId: 'PAGEON', clientId, sessionId, signal })`，无需设置入站 Key。配置了产品后，缺少或传入不存在的 `productId` 会被拒绝。不要从请求正文读取产品身份，也不要把宿主的全局目录和诊断接口直接开放给用户。

HTTP 服务使用同一份配置，将 `server.products` 的名称作为环境变量名，每项配置一把独立的随机长密钥。服务只从已验证的 Key 识别产品。缺少或重复的密钥、开启本机免密都会导致启动失败。

**旧配置迁移**　原来用了 `server.apiKeyEnvs` 或分组授权的服务需要先补齐 `server.products` 和各渠道的权益记录。可删除 `apiKeyEnvs`，让服务直接使用产品名称。保留列表时，它和显式声明的 `apiKeyEnv` 合起来必须与产品名称完全一致。未显式列入的 `GATEWAY_API_KEY` 在产品模式下无效。单 Key 个人配置仍可照旧运行。

## 分组和产品 Key

下例可替换模板的 `server` 并增加顶层 `groups`。保留模板中的 `providers`，给两个产品分别设置预算。

```json
{
  "groups": { "writing": ["a/writer"] },
  "server": {
    "products": {
      "PAGEON": { "models": ["a/writer", "b/writer"], "quota": { "dailyRequests": 20 }, "maxConcurrency": 2 },
      "SECOND_PRODUCT_KEY": { "models": ["a/writer"], "quota": { "dailyRequests": 5 }, "maxConcurrency": 1 }
    },
    "keyGroups": { "PAGEON": ["writing"] }
  }
}
```

- `keyGroups` 限制可以指定的入口。示例中 PAGEON 只可选 `auto` 和 `group/writing`。`auto` 先走授权列表第一组，拒绝直接指定具体模型。内置分组用 `code` 等名称，重名时用 `builtin/code`。
- `products.*.models` 限制实际接收推理的渠道和模型，不支持通配符。自定义分组可按「本组 → 其他组 → 未分组」寻找兼容候选，内置用途组只在组内找。切换、沿用会话、视频查询和下载都遵守产品名单。示例中 PAGEON 可从 A 切到 B，第二个产品只能用 A。
- 没有配置 `keyGroups` 的产品可使用符合条件的入口及完整模型 ID。HTTP `GET /v1/models` 按当前产品过滤。目录有 `auto` 不保证已有可用来源。

## 预算与用量

产品和上游都可配置 `quota`，支持 `dailyRequests`、`monthlyRequests`、`totalRequests`、`expiresAt` 和 `timeZone`（默认 UTC）。按最先达到的限制停止。未设置的次数上限不会自动生成。相同账号的多个来源使用同一 `quotaGroup`，共享上游总量。

- 受理一次产品请求扣一次，失败或取消也可能计入。A 额度耗尽、B 成功时，计 1 次产品请求、2 次尝试、1 次切换。上游按尝试预扣，预扣后中断也可能消耗本地次数。视频状态和下载各自计次。目录及用量查询不扣推理预算。
- `GET /v1/usage` 用当前产品 Key 查询自己的累计 `requests`、`attempts`、`switches`、`succeeded`、`failed`、`rejected`、失败分类、当前并发和已配置的预算。拒绝计数覆盖产品预算和并发限制，鉴权和参数校验失败不计入。单机 SQLite 以产品名记账，轮换密钥值后重启保留计数，修改产品名会启用独立计数。
- 返回 429 时区分 `product_busy`、`product_quota_exhausted` 和 `quota_exhausted`。缺少合格自动候选会返回 `no_available_model`。无法确认共享额度返回 503 `product_usage_unavailable`。宿主应保留用户原稿，避免自动重复提交。
- [多实例 SDK](pageon-next.md#3-复用已有数据库) 从共享库扣预算。详细统计只反映当前实例，共享余额需在共享库核对。各实例只保留自己的会话偏好，调用方每轮都要传历史。

## 安装 CLI 或从源码启动

需要 Node.js 22.15+。使用 npm 上的版本时，执行 `npm install -g token-free-model`。要安装本地构建，可先在仓库执行 `npm pack`，复制生成的包，在目标主机执行 `npm install -g ./token-free-model-0.0.2.tgz`。也可以在源码根目录用 `node bin/server.js` 代替下文的 `tfm`。

在一个固定的服务目录执行下列命令。

```sh
tfm init
# 在 .tfm/.env 填写已获准使用的上游来源
tfm models
tfm start
```

- `init` 首次创建权限为 0600 的 `.tfm/.env`，生成随机 `GATEWAY_API_KEY`，关闭本机免密。若文件已存在会保持原样。已有服务器配置请确认 `GATEWAY_LOCAL_NO_KEY=0` 并提供有效密钥。
- `models` 查看可用模型、预算及 `priceStatus` 中的核验时间和停用原因，`catalog` 查询候选目录，`plugin` 管理插件。目录只有 `auto` 等别名时，还没有可以推理的具体模型。
- `start` 前台常驻。另开终端在相同目录执行 `tfm status`，只检查本机 `/healthz`，不传密钥、不消耗推理额度。正式部署由进程管理器守护。停止时发送 SIGTERM，等待在途请求结束。
- 同目录中的桌面端和服务共用[统一配置](configuration.md#统一配置)。进程环境优先于 `.tfm/.env`，缺少该文件时兼容根目录 `.env`。完整配置按 `--config`、`GATEWAY_CONFIG`、`.tfm/config.json` 的顺序选取。JSON 配置会替换整套来源和路由预设，凭据通过环境变量引用。保留服务目录中的 `.tfm/` 存放预算和插件授权，重启会清空短期会话路由。
- 同机产品后端使用 `http://127.0.0.1:3426/v1`，跨机使用受保护的内网地址或有访问限制的 HTTPS 入口。请求头传 `Authorization: Bearer <网关密钥>`。模型填 `auto`，同一对话附带稳定的 `X-TFM-Session-Id`。详见[路由配置](routing-plan.md)。

## 程序化启动

```js
import { startGatewayServer } from 'token-free-model';

const running = await startGatewayServer();
console.log(running.baseURL);
process.once('SIGTERM', () => running.shutdown());
```

`startGatewayServer(config, { env, fetch, onEvent })` 与 CLI 复用配置、鉴权、监听、路由和优雅关闭逻辑，返回 `gateway`、`server`、`baseURL` 和 `shutdown` 等。程序化入口不注册进程信号。省略配置对象时，`startGatewayServer()` 和进程内的 `createGateway()` 都从同一工作目录加载渠道、分组和额度。显式传入配置对象时保留调用方的配置和环境，不再自动读取目录中的密钥。

## 产品上线条件

1. 分别核实账号可用于该产品、数据处理符合约定、平台已禁用付费或设置真正有效的零消费上限。TF 的请求次数、目录标价和人工记录都无法替代平台账单。
2. 只启用获准的渠道和模型。向用户说明同一请求可能发给多个服务商，按需缩小允许名单，详见[隐私政策](../PRIVACY.md)。
3. 由产品后端校验登录、资源权限和每用户限额。检查上游费用和切换记录，验证失败时保留原稿。禁止向浏览器发放上游或网关密钥。

## PageOn 接入验收

2026-12-15 · TF 0.0.1 工作区 · Node.js 22.23.5 · Next.js 15.5.25。验收方式为[进程内 SDK](pageon-next.md)。HTTP 示例仅用于独立服务回归。

| 场景 | 结果 |
| --- | --- |
| 本地构建与转换 | 临时 Next.js 项目使用本地打包的 TF 完成生产构建。禁用额外监听和全局网络后，调用编译出的 POST 生成大纲并改写，交给真实的本地 PageOn 转换器得到 1 页、2 个可编辑节点。上游和共享预算使用模拟实现。 |
| 切换与隔离 | 模拟 A 耗尽后 B 接手，原会话继续用 B，另一用户同名任务可用 A。两个产品分别达到额度或并发上限。未获准的 C 收到 0 次推理。流式开始后不重放。 |
| 共享额度 | 本地 PostgreSQL 18.4 中，16 个并发连接争最后一次产品或上游额度，各只有 1 个成功。并发上限 2 时 2 个成功。另用 PageOn 安装的 Supabase JS 客户端，通过模拟网络连接本地 PGlite。两个 SDK 实例共用产品两次、A 和 B 各一次的预算，第三次正确拒绝，结束后并发占用为零。未连接线上 Supabase。 |
| **待完成** | 将 SDK 接入 PageOn 实际编辑路由，验证用户权限、保存与失败恢复，在测试环境应用额度 SQL。用获准的真实账号和非敏感内容核对两轮任务的调用、平台用量和账单。无需故意耗尽真实额度。 |
