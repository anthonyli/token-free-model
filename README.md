<img align="right" src="assets/brand/icon.png" width="80" height="80" alt="TF">

# token-free-model · Token 自由

**简体中文** · [English](README_EN.md)

**一个 API，统一调用本地模型和云端免费模型。**

把常用的 AI 应用接入 TF，模型名设为 `auto`。当一个渠道额度用完、被限流或暂时不可用时，TF 会尝试下一个已启用且能处理这次请求的免费模型。你可以留在原来的应用里继续聊，无需改地址或模型名。

[下载桌面版](https://github.com/anthonyli/token-free-model/releases) · [桌面端入门](#桌面端入门) · [命令行](#命令行快速开始) · [Node.js SDK](#nodejs-sdk) · [模型选择](#选择模型) · [常见问题](#常见问题) · [使用指南](#使用指南)

![TF 桌面端的免费渠道页面，按平台列出已启用的文本、图片、视频和音频模型](assets/screenshots/desktop.png)

*macOS 桌面端实景，渠道和模型使用演示数据。*

桌面端支持 Windows x64 和 macOS。命令行、SDK 和 HTTP 服务均可独立使用，无需安装桌面端。CLI 和 SDK 在同一个 npm 包里，需要 **Node.js 22.15+**。

npm 上的 `latest` 可能落后于 GitHub。请从 [最新正式版](https://github.com/anthonyli/token-free-model/releases/latest) 下载 `token-free-model-版本号.tgz`。下面以已验证的 v0.0.6 为例，请按实际文件名替换版本号。

| 你想做什么 | 安装方式 | 怎么调用 |
| --- | --- | --- |
| 用图形界面管理模型 | [安装桌面端](#桌面端入门) | 在「应用接入」复制地址，或将 TF 导入 Magpie 或 CC Switch |
| 从命令行启动本机网关 | `npm install -g ./token-free-model-0.0.6.tgz` | 运行 `tfm start`，让已有 AI 客户端连接本机 API |
| 给 Node.js 或 Next.js 后端加上模型切换 | `npm install ./token-free-model-0.0.6.tgz` | 在服务端调用 `createGateway()`，无需另开端口 |
| 让多个应用共用 HTTP 服务 | [独立部署](docs/server-plan.md) 或 [Docker](deploy/README.md) | 按产品分配密钥、模型权限和用量上限 |

## 桌面端入门

1. 在 [GitHub Releases](https://github.com/anthonyli/token-free-model/releases) 选择系统对应的文件。Windows 包从 v0.0.7 开始提供。若暂无匹配的附件，可按[桌面端指南](docs/desktop.md)从源码构建。
2. 按系统安装并打开 TF。
   - **Windows 10 / 11 x64** 运行 `windows-amd64-setup.exe` 结尾的安装包，或完整解压 `windows-amd64.zip` 并打开 `TF.exe`。两者都内置 Node.js，需要 Microsoft Edge WebView2 Runtime。
   - **macOS 13.0+** 先安装 Node.js 22.15+ 或 Bun 1.4.5+。Apple 芯片选 `arm64.dmg`，Intel 芯片选 `amd64.dmg`，打开后把 TF 拖入「应用程序」。
3. 在「免费渠道」选择服务商。以 OpenRouter 为例，点「填入 Key」，粘贴密钥后选「保存并启用」，再到「模型目录」查看可用模型。使用 `auto` 时，一个符合免费层条件的 Google AI Studio Key 就能在同项目下切换型号。某个型号限流或额度用完时，TF 可在输出开始前尝试另一个有可用额度、能处理同类任务的型号。要跨服务商切换，再启用一个有独立额度、能处理同类任务的渠道。
4. 保持 TF 运行，在「应用接入」复制本机 API 地址，粘贴到兼容 OpenAI 的客户端，把模型名设为 `auto`。也可以[将 TF 导入 Magpie](docs/desktop.md#添加到-magpie) 或[通过 CC Switch 接入 WorkBuddy 等应用](docs/desktop.md#接入-cc-switch)。

桌面端不会自动探测本地推理服务。使用 Ollama 或 LM Studio 时，请按[配置指南](docs/configuration.md)设置服务地址。

## 命令行快速开始

### 1. 安装并查看免费渠道

在下载 TGZ 的目录执行以下命令。

```sh
npm install -g ./token-free-model-0.0.6.tgz
tfm offers
```

`tfm offers` 离线列出内置的免费渠道、试用条件和接入方式。想看当前配置下能调用哪些模型，用 `tfm models`。

### 2. 接入一个来源并启动网关

在自己的电脑上打开一个空目录。以下两种方式任选一种，命令适用于 macOS 和 Linux。

**已经在本机运行 Ollama 或 LM Studio**，直接启动 TF。命令行默认探测 Ollama 的 `11434` 端口和 LM Studio 的 `1234` 端口。

```sh
tfm start
```

**没有本地模型**，可以临时启用 Kilo 的匿名免费模型。

```sh
KILO_FREE=1 tfm start
```

Kilo 的可用模型取决于当时的免费目录。服务商可能记录输入和输出，请只用非敏感内容测试。已有 OpenRouter 等平台的密钥时，可按[配置指南](docs/configuration.md)启用自己的账号。

### 3. 发送第一条消息

保持网关运行，另开一个终端。下面的例子适用于默认的本机免密模式。

```sh
curl -i http://127.0.0.1:3426/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"用一句话解释什么是潮汐。"}]}'
```

回答在 `choices[0].message.content` 里。响应头 `X-Gateway-Provider` 和 `X-Gateway-Model` 告诉你这次实际用了哪个渠道、哪个模型。

在兼容 OpenAI 的客户端里，按下表填写连接信息。

| 客户端设置 | 填什么 |
| --- | --- |
| Base URL | `http://127.0.0.1:3426/v1` |
| Model | `auto` |
| API Key | 本机免密时留空，必填时用 `local` 占位。已启用鉴权时填网关密钥 |

**本机免密会允许同一台电脑上的其他进程使用你的额度。** 在共享电脑或服务器上，请先运行 `tfm init`，确认配置中已有网关密钥且 `GATEWAY_LOCAL_NO_KEY=0`，再启动网关。把服务商密钥留在 TF 端。

## Node.js SDK

把下载的 TGZ 放到应用目录，在该目录执行 `npm install ./token-free-model-0.0.6.tgz` 或 `pnpm add ./token-free-model-0.0.6.tgz`。把下面的代码保存为 `chat.mjs`。

```js
import { createGateway } from 'token-free-model';

const gateway = await createGateway();
try {
  const result = await gateway.chatCompletions({
    model: 'auto',
    messages: [{ role: 'user', content: '用一句话解释什么是潮汐。' }],
  });
  console.log(result.choices[0].message.content);
} finally {
  gateway.close();
}
```

在配置好来源的目录运行 `node chat.mjs`。要临时用 Kilo 测试，运行 `KILO_FREE=1 node chat.mjs`。SDK 在当前进程内完成模型选择和切换，不需要启动 CLI。

CLI 和 SDK 默认读取当前工作目录的 `.tfm/`。要复用其他目录的配置，请将环境变量 `TOKEN_FREE_MODEL_HOME` 指向包含 `.tfm/` 的目录。

在常驻服务中复用同一个网关实例，进程退出时再关闭。Next.js 应用请在服务端加载 SDK 和密钥，参见 [Next.js 接入示例](docs/pageon-next.md)。

## 选择模型

| `model` | 适合的情况 |
| --- | --- |
| `auto` | 在已启用、满足任务要求且有可用额度的模型间切换 |
| `auto-local` | 只选本地来源。请另行确认本地服务没有向云端转发 |
| `group/chat`、`group/vision`、`group/image` | 分别用于日常对话、识图和[生成图片](docs/api.md#接口列表)，只在同用途模型中选择 |
| `group/code`、`group/reasoning` | 只在编程或推理模型中选择 |
| `服务商/模型ID` | 固定使用指定模型，失败时不换模型 |

例如，你用模型 A 写大纲，下一轮改写时 A 的额度用完，TF 可以换到 B。给同一段对话的请求带上相同的 `X-TFM-Session-Id`，后续请求会优先沿用 B。每轮仍需带上所需的对话历史。

自动切换可能把同一请求发给多个已启用的服务商。流式回答已经开始后，TF 不会把中断的请求重新发给另一个模型。[了解切换规则](docs/routing-plan.md) · [隐私政策](PRIVACY.md)

## 常见问题

**为什么能看到渠道，却没有可用模型？**

`tfm status` 只检查网关是否运行。请在同一目录、同一环境下运行 `tfm models`。如果上面用了临时开关，在新终端也要带上它，执行 `KILO_FREE=1 tfm models`。检查来源是否启用、套餐是否需要确认，以及 `priceStatus` 是否显示核价失败。

**运行 `tfm init` 后，为什么客户端报 401？**

新建的 `.tfm/.env` 中有一把随机生成的 `GATEWAY_API_KEY`。把它填入客户端的 API Key 栏。已有 `.tfm/.env` 或根目录 `.env` 时，`tfm init` 会保留原文件，请检查实际生效的配置。

**免费额度用完会自动扣费吗？**

TF 会跳过不符合免费条件的模型。赠额、试用期限和超额计费由服务商控制，TF 的请求计数无法反映实时账单。请在服务商后台关闭自动充值和付费回退，确认用完即停。[查看核价规则](docs/pricing.md)

## 使用指南

| 场景 | 文档 |
| --- | --- |
| 管理模型和密钥 | [免费渠道](docs/free-directory.md) · [配置、预算与环境变量](docs/configuration.md) |
| 接入已有应用 | [Windows、macOS、Magpie 和 CC Switch](docs/desktop.md) · [插件安装与授权](docs/plugins.md) |
| 开发应用 | [HTTP 接口与路由分组](docs/api.md) · [Next.js 与共享额度](docs/pageon-next.md) |
| 让多个产品共用网关 | [产品密钥与模型权限](docs/server-plan.md) · [Docker 部署](deploy/README.md) |

[从源码运行与构建](docs/roadmap.md#从源码运行) · [发布指南](docs/releasing.md) · [项目仓库](https://github.com/anthonyli/token-free-model)

项目代码采用 [Apache-2.0](LICENSE) 许可。模型、账号和免费额度的使用范围以各服务商的条款为准。[第三方声明](THIRD_PARTY_NOTICES)
