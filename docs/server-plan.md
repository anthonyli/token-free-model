# TFM 独立服务计划

2026-12-13 · CLI、程序化服务、桌面网关共用启动入口和会话路由。

**在一台服务器上常驻一个 TFM 进程，多个产品后端通过同一个 OpenAI 兼容地址调用。** 每个产品可以使用独立的网关 Key，用户不用订阅模型服务。首个接入方是 PageOn，网关不依赖它的编辑器或数据结构。

```text
产品后端 A ── 产品 Key A ──┐
                         ├─ TFM Server ── 已批准的免费 API、本地模型、Magpie 生态插件
产品后端 B ── 产品 Key B ──┘
```

## 部署取舍

- **Server** 用 Node.js 独立运行，集中管理上游授权、额度、模型目录和[自动切换](routing-plan.md)。本阶段按单实例设计，不增加容器部署工作。现有容器脚本仍可使用。
- **CLI** 负责安装后的启动、诊断和管理。npm 用来分发 TFM，产品通过 HTTP 调用，无需安装 TFM 包。希望减少一次网络调用的 Node.js 项目仍可选择内嵌 SDK，随之自行管理进程、密钥和额度状态。
- **Desktop** 继续服务个人本地使用，和 Server 复用网关核心。服务器可独立启动，无需打开桌面客户端。两台机器各自保管配置，桌面授权不会自动同步到服务器。
- **插件** 以[完整兼容 Magpie 插件生态](magpie-compatibility.md)为目标，覆盖供应商、网关扩展、工具、Agent 和界面。插件能运行与它的账号能否用于产品分别验收。

## 从源码启动，或安装本地 npm 包

在源码根目录使用 Node.js 22.15+。直接用 `node bin/server.js` 代替下文的 `tfm` 即可运行。要在另一台主机安装，可先在仓库执行 `npm pack`，复制生成的包，在目标主机执行 `npm install -g ./token-free-model-0.0.1.tgz`。主包仍是私有配置，未向 npm 公共仓库发布。

在一个固定的服务目录执行下列命令。

```sh
tfm init
# 在 .env 填写已获准使用的上游来源
tfm models
tfm start
```

- `init` 首次创建权限为 0600 的 `.env`，生成随机 `GATEWAY_API_KEY`，关闭本机免密。若文件已存在会保持原样。已有服务器配置请确认 `GATEWAY_LOCAL_NO_KEY=0` 并提供有效密钥。
- `models` 查看可用模型和预算，`catalog` 查询候选目录，`plugin` 管理插件。目录只有 `auto` 等别名时，还没有可以推理的具体模型。
- `start` 前台常驻。另开终端在相同目录执行 `tfm status`，只检查本机 `/healthz`，不传密钥、不消耗推理额度。正式部署由进程管理器守护。停止时发送 SIGTERM，等待在途请求结束。
- 进程环境优先于当前目录的 `.env`。`--config` 指定的文件优先于 `GATEWAY_CONFIG`。JSON 配置会替换整套来源和路由预设，凭据通过环境变量引用。保留服务目录中的 `.tfm/` 存放预算和插件授权，重启会清空短期会话路由。
- 同机产品后端使用 `http://127.0.0.1:3426/v1`，跨机使用受保护的内网地址或有访问限制的 HTTPS 入口。请求头传 `Authorization: Bearer <网关密钥>`。模型填 `auto`，同一对话附带稳定的 `X-TFM-Session-Id`。详见[路由配置](routing-plan.md)。

## 独立产品 Key

在自定义配置的顶层加入以下 `server` 字段，保留原来的 `providers`。在服务的 `.env` 分别设置这两项，每把密钥使用不同的长随机值。

```json
{
  "server": { "apiKeyEnvs": ["PAGEON_GATEWAY_KEY", "SECOND_PRODUCT_KEY"] }
}
```

缺项或密钥重复时启动失败。已设置的 `GATEWAY_API_KEY` 仍然有效。要只允许列表里的产品 Key，清空默认主 Key，保留 `GATEWAY_LOCAL_NO_KEY=0`。可用 `server.apiKeyEnv` 指定另一个必填主密钥变量。更换密钥后重启，旧 Key 的会话绑定不延续。

多把 Key 分开鉴权和会话。当前模型目录、预算和并发池仍在各产品之间共享。产品后端负责用户身份、会话 ID 和每用户限额。不要把产品 Key 发给浏览器。

## 程序化启动

```js
import { startGatewayServer } from 'token-free-model';

const running = await startGatewayServer();
console.log(running.baseURL);
process.once('SIGTERM', () => running.shutdown());
```

`startGatewayServer(config, { env, fetch, onEvent })` 与 CLI 复用配置、鉴权、监听、路由和优雅关闭逻辑，返回 `gateway`、`server`、`baseURL` 和 `shutdown` 等。程序化入口不自动读取 `.env`，不注册进程信号。省略配置时读取环境中的 `GATEWAY_CONFIG` 或使用预设。可用 `node --env-file=.env` 启动自己的脚本。只需要进程内 SDK 时继续用 `createGateway`。

## 后续阶段

- 进一步按产品分配模型权限、请求预算、并发和用量，支持在线轮换密钥。把一次产品操作和多次上游尝试分开统计。
- 按[插件兼容矩阵](magpie-compatibility.md)逐项验证原始插件。纯推理和有外部副作用的任务始终分开。
- 完善产品级的费用和数据约束。当前实际部署必须先在平台和服务器配置上落实以下条件。

## 产品上线条件

1. 仅允许已核实能面向该产品用户、满足数据处理约定、超额会停止而不扣费的来源。未确认、过期、价格变化或仅限内部测试的来源均退出产品候选。产品后端保管网关 Key，上游凭据仅交给 TFM。
2. 对严格免费的产品，平台侧需要禁止付费或设置有效的零消费硬限制。当前 `free` 标记、试用名单和本地次数预算都不能保证平台不扣费。没有合格来源时返回明确错误，不转付费。
3. 使用自动切换前，产品要说明同一请求可能送往多个获准的服务商。需要限制数据去向时，缩小产品允许的来源，或固定模型。详见[隐私政策](../PRIVACY.md)。
