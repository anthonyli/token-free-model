# TF 独立服务计划

2026-12-15 · [能力清单与开发计划](roadmap.md) · [自动切换](routing-plan.md) · [Docker 部署](../deploy/README.md)

**TF Server 让多个应用通过同一个 OpenAI 兼容地址使用免费模型。** 应用后端只需保管各自的网关 Key，服务器统一管理来源和账号。CLI、SDK、独立服务和桌面网关复用同一套路由。PageOn 是首个计划接入验证的应用，TF 不依赖它的编辑器或数据结构。

**当前限制**　不同 Key 的会话和可选分组可以分开，实际使用的上游、预算和并发还不能按产品完全隔离。需要严格限制请求去向时，先为产品单独运行一个只配置获准来源的实例。

```text
产品后端 A ── 产品 Key A ──┐
                         ├─ TF Server ── 已批准的免费 API、本地模型、Magpie 生态插件
产品后端 B ── 产品 Key B ──┘
```

## 部署取舍

- **Server** 用 Node.js 独立运行，也可通过 Docker Compose 部署。当前按单实例设计，集中管理上游授权、额度、模型目录和[自动切换](routing-plan.md)。
- **CLI** 负责安装后的启动、诊断和管理。npm 用来分发 TF，产品通过 HTTP 调用，无需安装 TF 包。希望减少一次网络调用的 Node.js 项目仍可选择内嵌 SDK，随之自行管理进程、密钥和额度状态。
- **Desktop** 继续服务个人本地使用，和 Server 复用网关核心。服务器可独立启动，无需打开桌面客户端。两台机器各自保管配置，桌面授权不会自动同步到服务器。
- **插件** TF 独立安装、授权和运行兼容的供应商插件，服务不依赖 Magpie 进程、网关或账号文件。安装和授权在本机桌面端或 CLI 完成，详见[独立接入](plugins.md#tf-独立运行)。以[完整兼容 Magpie 插件生态](magpie-compatibility.md)为目标，覆盖供应商、网关扩展、工具、Agent 和界面。插件能运行与它的账号能否用于产品分别验收。

## 从源码启动，或安装本地 npm 包

在源码根目录使用 Node.js 22.15+。直接用 `node bin/server.js` 代替下文的 `tfm` 即可运行。要在另一台主机安装，可先在仓库执行 `npm pack`，复制生成的包，在目标主机执行 `npm install -g ./token-free-model-0.0.1.tgz`。主包仍是私有配置，未向 npm 公共仓库发布。

在一个固定的服务目录执行下列命令。

```sh
tfm init
# 在 .tfm/.env 填写已获准使用的上游来源
tfm models
tfm start
```

- `init` 首次创建权限为 0600 的 `.tfm/.env`，生成随机 `GATEWAY_API_KEY`，关闭本机免密。若文件已存在会保持原样。已有服务器配置请确认 `GATEWAY_LOCAL_NO_KEY=0` 并提供有效密钥。
- `models` 查看可用模型和预算，`catalog` 查询候选目录，`plugin` 管理插件。目录只有 `auto` 等别名时，还没有可以推理的具体模型。
- `start` 前台常驻。另开终端在相同目录执行 `tfm status`，只检查本机 `/healthz`，不传密钥、不消耗推理额度。正式部署由进程管理器守护。停止时发送 SIGTERM，等待在途请求结束。
- 同目录中的桌面端和服务共用[统一配置](../README.md#统一配置)。进程环境优先于 `.tfm/.env`，缺少该文件时兼容根目录 `.env`。完整配置按 `--config`、`GATEWAY_CONFIG`、`.tfm/config.json` 的顺序选取。JSON 配置会替换整套来源和路由预设，凭据通过环境变量引用。保留服务目录中的 `.tfm/` 存放预算和插件授权，重启会清空短期会话路由。
- 同机产品后端使用 `http://127.0.0.1:3426/v1`，跨机使用受保护的内网地址或有访问限制的 HTTPS 入口。请求头传 `Authorization: Bearer <网关密钥>`。模型填 `auto`，同一对话附带稳定的 `X-TFM-Session-Id`。详见[路由配置](routing-plan.md)。

## 独立产品 Key

在自定义配置的顶层加入以下 `server` 字段，保留原来的 `providers`。在服务的 `.tfm/.env` 分别设置这两项，每把密钥使用不同的长随机值。

```json
{
  "server": { "apiKeyEnvs": ["PAGEON_GATEWAY_KEY", "SECOND_PRODUCT_KEY"] }
}
```

缺项或密钥重复时启动失败。已设置的 `GATEWAY_API_KEY` 仍然有效。要只允许列表里的产品 Key，清空默认主 Key，保留 `GATEWAY_LOCAL_NO_KEY=0`。可用 `server.apiKeyEnv` 指定另一个必填主密钥变量。更换密钥后重启，旧 Key 的会话绑定不延续。

多把 Key 分开鉴权和会话。预算和并发池仍在各产品之间共享。产品后端负责用户身份、会话 ID 和每用户限额。不要把产品 Key 发给浏览器。

## 分组和产品 Key

在同一个配置文件中加入 `groups` 和 `server.keyGroups`，保留配置好的 `providers`。下面假设渠道 ID 是 `local` 和 `cloud`，请将成员替换成自己的完整模型 ID。

```json
{
  "groups": {
    "pageon": ["local/writer", "cloud/org/writer:free"],
    "design": ["local/illustrator"]
  },
  "server": {
    "apiKeyEnvs": ["PAGEON_GATEWAY_KEY", "SECOND_PRODUCT_KEY"],
    "keyGroups": {
      "PAGEON_GATEWAY_KEY": ["pageon", "design"],
      "SECOND_PRODUCT_KEY": ["pageon"]
    }
  }
}
```

- PageOn 传 `auto` 时优先用第一组 `pageon`，也可以传 `group/design`。第二把 Key 只能选 `auto` 或 `group/pageon`。各自的 `GET /v1/models` 只展示这些入口。直接指定成员、裸模型名、未授权的组或 `auto-local` 会返回 403。
- 已配置但未列入 `keyGroups` 的 Key 保留原有全部权限。请留意默认主 Key。存在分组授权时，网关拒绝启动本机免密模式。组名、成员或授权修改后重启服务。
- 要授权内置用途分组，可在 `keyGroups` 里填入去掉 `group/` 前缀的名称，例如 `["code", "reasoning"]`。已有同名自定义分组时，使用 `builtin/code` 明确授权内置编程组。授权不会自动扩展到其他分组。
- **自定义分组允许组外免费模型接手请求。** 网关先尝试当前组，再找其他自定义组中的兼容模型，最后找未分组模型。Key 授权限制调用方可指定的组。内置用途分组只尝试匹配成员，成员随目录更新。机密信息需要固定去向时，请使用仅配置合规来源的独立网关实例。

## 程序化启动

```js
import { startGatewayServer } from 'token-free-model';

const running = await startGatewayServer();
console.log(running.baseURL);
process.once('SIGTERM', () => running.shutdown());
```

`startGatewayServer(config, { env, fetch, onEvent })` 与 CLI 复用配置、鉴权、监听、路由和优雅关闭逻辑，返回 `gateway`、`server`、`baseURL` 和 `shutdown` 等。程序化入口不注册进程信号。省略配置对象时，`startGatewayServer()` 和进程内的 `createGateway()` 都从同一工作目录加载渠道、分组和额度。显式传入配置对象时保留调用方的配置和环境，不再自动读取目录中的密钥。

## 产品上线条件

1. 仅允许已核实能面向该产品用户、满足数据处理约定、超额会停止而不扣费的来源。未确认、过期、价格变化或仅限内部测试的来源均退出产品候选。产品后端保管网关 Key，上游凭据仅交给 TF。
2. 对严格免费的产品，平台侧需要禁止付费或设置有效的零消费硬限制。当前 `free` 标记、试用名单和本地次数预算都不能保证平台不扣费。没有合格来源时返回明确错误，不转付费。
3. 使用自动切换前，产品要说明同一请求可能送往多个获准的服务商。需要限制数据去向时，缩小产品允许的来源，或固定模型。详见[隐私政策](../PRIVACY.md)。

## PageOn 接入验收

**待验证。** 先按[开发计划 P0](roadmap.md#p0-先管住费用和请求去向)实现免费权益核验、实际来源限制和产品级预算，再按下表验收共享实例。PageOn 负责用户身份、每用户用量、历史消息和文档操作，TF 负责选模型、切换和统计。其他应用可以沿用相同流程。

| 场景 | 操作 | 通过条件 |
| --- | --- | --- |
| 后端接入 | 使用独立产品 Key，指定 `auto`，用非敏感示例生成演示文稿大纲，再要求改写其中一页。 | 两轮使用同一个随机 `X-TFM-Session-Id`，第二轮由后端带上所需历史。浏览器拿不到产品 Key 或上游凭据。 |
| 来源切换 | 在模拟上游中让 A 在首个有效输出前返回额度耗尽，B 正常。随后恢复 A，继续原对话并新建对话。 | B 接手，原对话默认沿用 B，新对话可用 A。一次产品请求和两次上游尝试分别计数。 |
| 全部耗尽 | A、B 都耗尽，另有一个未经该产品批准的免费来源 C。再测试试用过期和价格变化。 | 返回明确的不可用原因，不调用 C 或转付费。已输出一段内容后断流时，不自动重放当前请求。 |
| 两个产品同时使用 | 两把 Key 使用相同的会话名。一个产品达到自己的预算或并发上限，另一个仍有余量。 | 绑定不串用。上游有空余时，第二个产品仍能请求。所有产品合计不突破上游账号上限。 |
| 真实账号复核 | 用经批准的账号和非敏感内容完成小规模调用，对照网关记录与平台用量、账单及超额设置。 | 记录日期、版本、来源、切换结果和费用依据。只保存脱敏结果。没有平台证据时保留待验证状态。 |

故障、额度耗尽和并发边界用模拟上游复现。真实账号验证无需刻意耗尽额度或触发付费。
