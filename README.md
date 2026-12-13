<img align="right" src="assets/brand/icon.png" width="88" height="88" alt="Token 自由的 TF 羽翼标志">

# token-free-model · Token 自由

**你只管提问，模型交给我。**

第一次用 AI，你可能只想把一封邮件写得更清楚，却先得从一长串模型名里挑一个。我们做「Token 自由」，希望你不用先研究模型，就能从手头这件事开始。

token-free-model（简称 TFM）是一款**主要供个人自用**的开源模型网关。你可以在自己的设备或服务器上，用一个 API 管理本地模型和自己获授权的云端账号。

[从源码运行](#本机直接使用) · [Magpie 插件](https://github.com/anthonyli/token-free-model-plugin) · [服务器安装](deploy/README.md) · [隐私政策](PRIVACY.md)

## 我们说的「自由」

**你可以自己选模型，也可以不选。**

- **交给 TFM**　接入至少一个可用来源后，在应用里把模型名填成 `auto` 就能开始提问。当前渠道额度用完时，TFM 会[自动尝试下一个可用渠道](#自动切换和预算)。
- **自己选**　有喜欢的模型，就把 `auto` 换成 `服务商/模型ID`，固定使用它。

这份自由也画进了 Logo。T 和 F 取自 Token 和 Free。橙色的 F 像舒展的羽翼，两个字母之间留出一条向上延伸的路，寓意初学者也能轻松起步。

**隐私提示**　使用 `auto` 时，额度不足或请求失败可能让同一段对话传给多个已启用的服务商。需要限制在本机时使用 `auto-local`，并检查本地推理服务是否向外转发。首次使用请阅读[隐私政策](PRIVACY.md)。

项目原创部分采用 [Apache License 2.0](LICENSE)。个人自用是产品定位，许可允许依照条款使用、修改和分发代码，包括商业用途。第三方代码保留[原有许可](THIRD_PARTY_NOTICES)。软件许可不授予任何模型、平台账号或免费额度的使用权或转售权。

## 本机直接使用

安装 Node.js 22.15+ 后，在终端执行以下命令。无需安装 npm 依赖。

```sh
git clone https://github.com/anthonyli/token-free-model.git
cd token-free-model
npm start
```

需要命令行快捷方式时，可在项目根目录执行 `npm link`。此后 `tfm` 和 `token-free-model` 指向同一条命令，例如 `tfm --help` 或 `tfm plugin list`。CLI 读取当前目录的 `.env`，已设置的进程环境变量优先。

网关默认监听 `http://127.0.0.1:3426/v1`。新安装只需配置上游来源，不用再创建一把网关密钥。本机应用模型填 `auto`，API Key 可留空，必填时填 `local` 占位。先启用至少一个来源，详见[选择来源](#选择来源)。

已有 `GATEWAY_API_KEY` 时保留原鉴权。桌面可开启「本机免 Key（仅本次）」，或在 `.env` 中设置 `GATEWAY_LOCAL_NO_KEY=1` 后重启。设置为 `0` 则必须提供网关密钥。SDK 的 HTTP 入口保持默认鉴权，显式传 `localNoKey: true` 并绑定回环地址才允许免密。

**访问范围**　免密仅适用于回环监听的本机应用，所有同机进程都可消耗已启用的额度。网页跨域请求、带转发标头的请求不享受免密。请勿代理或转发免密端口。共享电脑和服务器应启用鉴权。模型是否走云端由路由决定，免密和本地推理是两项独立设置。

## 添加到 Magpie

1. 启动 TFM，确认至少有一个可用来源，本机允许免 Key 访问。
2. 打开 Magpie 的 **插件 → 发现**，搜索 **token-free-model**，在 GitHub 非官方插件中找到 [anthonyli/token-free-model-plugin](https://github.com/anthonyli/token-free-model-plugin) 并安装。
3. 在 **已安装 → token-free-model** 选择「连接本机 · 免 Key」。用 `token-free-model/auto` 自动切换，或从目录中选择具体模型。

若发现页暂未刷新，在「添加插件」粘贴 `github:anthonyli/token-free-model-plugin`。也可以使用 Magpie CLI。

```sh
magpie plugin add github:anthonyli/token-free-model-plugin
magpie plugin login token-free-model 1
```

[插件](plugins/token-free-model-plugin/README.md)只连接回环地址。也可直接点 TFM 桌面端「添加到 Magpie」导入自定义供应商，导入链接不会包含真实密钥。两种方式任选其一。远程部署请选择自定义供应商并使用 HTTPS 和网关密钥。

## 模型目录

桌面按**输出**筛选文本、图片、视频、音频、向量、重排和未分类。输入能力另行显示，例如「可识图」。根据服务商的输入输出字段、任务类型和明确的模型标识分类，信息不足时保留未分类。不同来源可能提供相同模型，计数按来源分别统计。

`npm run catalog` 和 `npm run models` 中的 `modelTypes` 包含每个目录条目的 `id`、`inputs` 和 `outputs`。仅目录条目可能收费或尚未接入，不加入自动路由。`GET /v1/models` 只列路由和可选的聊天模型，附带 `input_modalities` 与 `output_modalities`。当前未提供单独的图片、视频或音频生成 API。

## 直接部署到服务器

### 独立 Node.js 服务

在源码根目录用 Node.js 22.15+ 执行以下命令。安装本地 npm 包或运行过 `npm link` 后，可把 `node bin/server.js` 换成 `tfm`。

```sh
node bin/server.js init      # 首次生成 .env 和独立网关密钥，不覆盖已有文件
# 在 .env 配置获准使用的模型来源
node bin/server.js models
node bin/server.js start     # 前台常驻，另一个终端在同目录运行 tfm status
```

产品后端使用 `http://127.0.0.1:3426/v1`、`.env` 里的 `GATEWAY_API_KEY` 和模型 `auto`。多轮对话在每次请求上带相同的 `X-TFM-Session-Id`，下一段对话换一个随机 ID。共享部署关闭免密，详见[多产品 Key 和程序化启动](docs/server-plan.md)、[会话路由](docs/routing-plan.md)和 [Magpie 兼容范围](docs/magpie-compatibility.md)。

### 已有 Docker Compose 脚本

网关独立运行，无需安装 Magpie 或打开桌面窗口。在有 Docker Compose 的服务器上克隆仓库，进入源码根目录执行以下命令。

```sh
sh deploy/up.sh
```

首次启动会生成网关密钥。把已获授权的来源填入 `.env` 后再次运行同一命令。同机产品后端使用 `http://127.0.0.1:3426/v1`、`.env` 中的 `GATEWAY_API_KEY` 和模型名 `auto`。不要把网关密钥放在网页前端或分发给终端用户。

空白安装默认不向云端发送请求。只想用非敏感数据试通时，可显式运行 `KILO_FREE=1 sh deploy/up.sh`，实际可用性取决于平台。部署脚本会检查网关鉴权并报告模型数量。详见[服务器安装与维护](deploy/README.md)。

## 使用社区供应商插件

支持部分 [OpenCode 供应商接口](https://usemagpie.ai/docs/plugins)。可从 npm 查找、指定版本安装、查看登录方式、独立授权和查看用量。插件与本地模型和普通 API Key 来源共用额度切换逻辑。无需复制 Magpie 的配置或登录信息。

```sh
node bin/server.js plugin search workbuddy
node bin/server.js plugin list
```

[WorkBuddy、Cline 和自定义插件接入说明](docs/plugins.md)包含 Docker 命令、兼容范围、账号预算与安全限制。插件需单独安装，平台的个人权益、试用额度和商业 API 授权可能不同。

## 在 Mac 上运行

在 macOS 上安装 Go 1.27.3+ 后，在源码根目录执行 `npm run desktop:build`，再打开 `dist/token-free-model.app`。MyGo 负责桌面窗口，网关复用电脑上的 Node.js 22.15+ 或 Bun 1.4.5+。应用采用临时签名，没有经过 Apple 公证。应用在项目的 dist 目录中使用项目根目录下的 `.env`，移到其他位置则使用 `~/Library/Application Support/token-free-model/.env`。也可以用 `TOKEN_FREE_MODEL_HOME` 指定配置目录。应用不会打包密钥或模型文件。

启动时窗口最大化到当前屏幕的可用区域。侧栏左下角可切换「浅色」「深色」和「跟随系统」。首次打开时默认跟随 macOS，应用会记住上次的选择。窄窗口下，三个选项会移到右上角，依次显示为太阳、月亮和显示器图标。

### 更新桌面端

启动时和之后每 30 分钟检查 GitHub 正式版，每 4 秒检查本机打包结果。两者都有新版时使用构建号较高的版本，同号优先本机包。默认后台下载在线更新，准备好后右上角出现「↑ 更新」。点击后校验、安装并重启，正在处理模型请求时需等请求结束。首次从没有更新按钮的旧版升级，请退出旧版并打开新应用。

在「应用接入」关闭「自动下载更新」后，发现新版本就会显示按钮，点击才下载。启动桌面应用时可通过进程环境变量 `TFM_UPDATES_OFFLINE=1` 仅检查本机构建。此开关独立于模型目录同步。

再次运行 `npm run desktop:build` 会生成本机更新。支持更新的 `dist/token-free-model.app` 正在运行时，构建脚本会保留它，点击「更新」才替换。发布维护者可用 `npm run desktop:release` 在 `dist/releases/<版本>/` 生成当前架构的 ZIP 和 Ed25519 签名清单。私钥文件由 `TFM_RELEASE_KEY` 指定，默认位于 `~/.config/token-free-model/release.pem`，须与 `desktop/release.pub` 匹配。构建不会自动发布。发布时将两份文件原样附到 `v<版本>` 正式 Release，客户端会跳过草稿、预发布和缺少匹配附件的版本。

### 在桌面端添加免费渠道

1. 在「免费渠道」找到 OpenRouter，点「申请 Key」前往[官方密钥页](https://openrouter.ai/settings/keys)。已有密钥可跳过这一步。
2. 回到同一行，点「填入 Key」，粘贴密钥并选择「保存并启用」。网关会短暂重启，自动同步标为免费且价格为零的聊天模型。点模型数量可以查看清单。
3. 在「应用接入」复制接口地址，应用里的模型名填 `auto`。再接入其他渠道后，遇到额度不足会尝试下一个可用来源。

Kilo 可免 Key 点击「本次启用」，部分模型可能记录输入输出。NVIDIA Build 仅供内部测试评估，Agnes 的可用模型和免费权益取决于账号。Gemini、Groq、硅基流动、魔搭和火山方舟还需填写平台模型 ID 和每日请求上限。请先核实模型价格及账号权益，网关限制请求次数，无法保证平台不收费。

「已启用」表示已加入路由，保存时不会发起测试对话。密钥保存在桌面工作目录下的 `.tfm/providers.local.json`，详见[隐私政策](PRIVACY.md)。要更换或移除桌面保存的密钥，点渠道右侧的「管理」。已有 `.env` 或环境变量管理的渠道显示「外部配置」，需修改原配置并重启。设置 `GATEWAY_CONFIG` 后使用该文件，桌面保存的渠道不参与路由。CLI 和服务器仍使用各自的环境变量或配置文件。

桌面端仅监听回环地址。点击「同步模型」会更新全部模型列表，默认每 10 分钟同步一次。某个渠道显示「同步失败」或「未连接」时，可以直接点这一行的「重试」，只同步该渠道，无需重新填写 Key。退出应用会关闭它启动的网关。

**旧版升级**　先退出旧网关。若新目录尚不存在，桌面端沿用原来的 `TFM` 或 `Open Free LLM` 配置目录，网关沿用 `.open-free-llm` 数据目录，不复制密钥。原 `TFM_HOME` 和 `OPEN_FREE_LLM_HOME` 也可继续使用，`TOKEN_FREE_MODEL_HOME` 优先。在 Magpie 中添加新版插件后，请将原来使用 `tfm/auto` 的路由改为 `token-free-model/auto`。Docker 用户请先查看[升级说明](deploy/README.md)。

## 选择来源

下表列出 CLI 和服务器使用的配置项，可参考 [`.env.example`](.env.example)。已有 `.env` 时请保留原文件，只补需要的项。

| 来源 | 如何开启 | 同步和限制 |
| --- | --- | --- |
| [Ollama](https://docs.ollama.com/api/openai-compatibility) | 默认探测本机 11434 端口 | 读取 tags 和 show，只选支持生成且无云端标记的模型 |
| [LM Studio](https://lmstudio.ai/docs/developer/rest/list) | 默认探测本机 1234 端口 | 读取原生目录中类型为 llm 的条目 |
| 其他本地推理服务 | 配置 LOCAL_BASE_URL，例如 http://127.0.0.1:8000/v1 | 需兼容 /models 和 /chat/completions，可配 LOCAL_API_KEY |
| [Agnes](https://agnes-ai.com/) | AGNES_API_KEY | 目录未标价，使用项目原有四个模型名单与在线目录的交集。请自行确认账号权益 |
| [OpenRouter](https://openrouter.ai/docs/guides/routing/model-variants/free) | OPENROUTER_API_KEY | 只接受价格全零的 :free 变体和 openrouter/free |
| [Kilo](https://kilo.ai/docs/gateway/models-and-providers) | 桌面点 Kilo 后允许本次备用，或设置 KILO_FREE=1 | 匿名调用，只接受明确的免费标志、免费 ID 和全零价格。部分模型会记录请求或用于训练，限非敏感测试 |
| [NVIDIA Build](https://build.nvidia.com/explore/discover?modal=api-key) | NVIDIA_API_KEY 与 NVIDIA_TRIAL=1 | 只为测试环境开启。内置五个 Nemotron 试用模型，可通过 NVIDIA_MODELS 指定经核实的模型。每次与官方目录取交集 |
| [豆包模型 · 火山方舟](https://docs.volcengine.com/docs/ark/compatible-with-openai-sdk?lang=zh) | ARK_TRIAL=1、ARK_API_KEY、ARK_MODELS 和 ARK_DAILY 等请求预算 | 先在平台确认所选模型已启用[安心体验模式](https://docs.volcengine.com/docs/ark/free-tokens-only-mode?lang=zh)。开关只启用网关来源，无法改变平台计费。收到 429 SetLimitExceeded 时切换到下一组 |
| [Groq](https://console.groq.com/docs/rate-limits)、[Gemini](https://ai.google.dev/gemini-api/docs/pricing)、[硅基流动](https://docs.siliconflow.cn/)、[魔搭](https://modelscope.cn/) | 参考 .env.example，分别填入 API_KEY、MODELS 和请求预算 | 由账号决定权益，按手工名单调用，不会自动启用平台的全部模型 |
| 自定义试用 | TRIAL_BASE_URL、TRIAL_API_KEY、TRIAL_MODELS 和至少一项预算 | 使用 OpenAI 兼容 Chat Completions 地址 |

桌面端默认查询 OpenRouter、Kilo 和 NVIDIA 的公开目录。未启用的来源仅供查看，不能被应用指定或自动调用。设置 `PUBLIC_CATALOG=0` 可关闭未配置来源的查询。只使用本地模型时还需留空各云端密钥和开关。要停止探测某个本地服务，将 `OLLAMA_BASE_URL` 或 `LMSTUDIO_BASE_URL` 设为 `off`。

**隐私和使用范围**　`auto` 可能将同一请求发给多个已启用的服务商。只在可信的本地服务上使用 `auto-local`，核查本地代理，关闭 [Ollama 云功能](https://docs.ollama.com/cloud) 和 [LM Link](https://lmstudio.ai/docs/developer/core/lmlink) 等远程转发。网关无法从回环地址证明模型一定在本地运行。

[NVIDIA 试用条款](https://assets.ngc.nvidia.com/products/api-catalog/legal/NVIDIA%20API%20Trial%20Terms%20of%20Service.pdf) 限制试用 API 和生成内容用于内部测试和评估。生产环境请关闭试用来源，单独确认其他来源的使用范围。不要向试用服务发送个人或机密数据。NVIDIA 预设采用 [Lightning](https://build.nvidia.com/nvidia/nemotron-3.5-lightning-30b-a3b)、[Super VL](https://build.nvidia.com/nvidia/nemotron-3.5-super-vl-120b-a12b)、[Ultra](https://build.nvidia.com/nvidia/nemotron-3-ultra-550b-a55b)、[Nano Omni](https://build.nvidia.com/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning) 和 [Bolt](https://build.nvidia.com/nvidia/nemotron-3.5-bolt-e4b) 的免费入口名单。官方 /models 缺少价格字段，上架不等于当前账号可用。

## 自动切换和预算

- **会话保持**　HTTP 使用 `X-TFM-Session-Id`，SDK 使用第二参数 `{ sessionId, clientId }`。调用方仍需传历史。默认优先沿用该会话上次成功的模型和账号，切换到 B 后不会因 A 恢复立即回切。各网关 Key 独立，绑定在内存中空闲 60 分钟后失效。省略标识时按原顺序选路。
- **重发上限**　带会话的请求默认最多发往上游两次，含额度拒绝。绑定来源短暂繁忙或明确短时限流时，最多等 1.2 秒。配置 `TFM_MAX_TOTAL_ATTEMPTS` 可为所有请求设置上限。响应头 `X-Gateway-Attempts` 给出网关尝试次数。详见[配置与行为](docs/routing-plan.md)。
- 默认依次尝试本机、Agnes、OpenRouter、Kilo、已开启的社区聊天插件、已配预算的其他来源和 NVIDIA。指定 `服务商/模型ID` 时固定使用该模型。`auto-local` 不会切到网关的云端来源。
- 额度用尽或限流时按 `quotaGroup` 冷却，优先参考 `Retry-After`。连续收到没有重置时间的额度耗尽错误会延长冷却。普通失败另受 `maxAttempts` 限制。总超时或发送上限先到即停。流式输出开始后若中断，仅让下一请求换源，已发出的内容保持原样。
- 同账号下的多个来源在 JSON 配置中设为同一 `quotaGroup`，共用次数和冷却。每次实际尝试发往上游前预扣一次，失败也计入，查目录不扣。每日及每月按设置时区的日历边界恢复。不同平台的准确周期以账号设置为准。
- 预算变量后缀支持 `_DAILY`、`_MONTHLY`、`_TOTAL`、`_EXPIRES_AT` 和 `_TIME_ZONE`。例如 `GROQ_DAILY=30` 表示本地每天至多向该账号发起 30 次尝试。额度用完、过期或计数存储异常都会跳过。命令行和桌面端默认共用工作目录中的 `.tfm/quotas.sqlite`。SDK 需配置 quotaFile 才能跨进程和重启保留。
- **本地计数不等于平台余额。** 无法覆盖站外调用、按 token 或金额计费、平台调整价格，或者超额自动付费。请选择没有自动扣费的账号，或在平台设置消费上限。未标价的名单和试用权益由使用者确认，网关无法承诺零扣费。

## 不开桌面窗口

在项目目录执行，网关无第三方 npm 运行时依赖。避免和桌面应用同时占用同一端口。

```sh
npm run catalog      # 查看公开候选和已配置来源
npm run models       # 查看网关当前会暴露的模型和额度
npm start            # 或 bun bin/server.js
```

如需系统代理，桌面端在 macOS 上会尝试使用已启用的 HTTPS 代理。命令行可以在支持环境代理的 Node 版本设置 HTTPS_PROXY、NODE_USE_ENV_PROXY=1 和 NO_PROXY=127.0.0.1,localhost,::1。Docker 中请持久挂载 /home/node/.tfm 以保留预算。容器内的回环地址指向容器自身。

```sh
# 本机免 Key 模式
curl http://127.0.0.1:3426/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","messages":[{"role":"user","content":"你好"}]}'
```

支持 GET /v1/models、POST /v1/chat/completions、/v1/responses、/v1/messages 以及流式响应。上游统一使用 Chat Completions，部分其他协议特有的功能无法转换。HTTP 响应头 X-Gateway-Provider 和 X-Gateway-Model 可查看实际来源。

```js
import { createGateway, defaultConfig } from 'token-free-model';

const gateway = await createGateway({ ...defaultConfig(), quotaFile: '.tfm/quotas.sqlite' });
try {
  const response = await gateway.chatCompletions({
    model: 'auto', messages: [{ role: 'user', content: '你好' }],
  });
  console.log(response.choices[0].message.content);
} finally {
  gateway.close();
}
```

`GATEWAY_CONFIG` 或 `--config` 提供的 JSON 会完全替换预设。多账号示例见 [examples/mixed.config.json](examples/mixed.config.json)。原 [Agnes 示例](examples/agnes.config.json) 使用旧端口 3425，且 auto 仅限 Agnes。若希望自动使用所有符合条件的来源，在配置中省略 auto 名单。

## 验证和构建

```sh
npm run check
npm test
npm run test:bun
# macOS，Go 1.27.3+，MyGo 版本见 desktop/go.mod
(cd desktop && go test ./... && go vet ./...)
npm run desktop:build
```

测试使用模拟上游。`npm run smoke` 会向真实 Agnes 账号发起推理请求，请确认额度后使用。
