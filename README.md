<img align="right" src="assets/brand/icon.png" width="88" height="88" alt="Token 自由的 TF 羽翼标志">

# token-free-model · Token 自由

**你只管提问，模型交给我。**

聚合免费 AI 模型，额度用完自动切换。

token-free-model（TF）是一个**独立开源的免费 AI 模型聚合与自动调度网关**。把本地模型和你有权使用的云端免费额度接到同一个 API，在应用里把模型名填成 `auto`。当前账号额度耗尽时，TF 会在重试上限内尝试其他已启用、能处理这次任务的来源。没有可用来源时返回错误。

[本机运行](#本机直接使用) · [Mac 桌面端](#在-mac-上运行) · [Next.js 内嵌](#嵌入-nextjs-应用) · [服务器部署](#直接部署到服务器) · [能力清单与开发计划](docs/roadmap.md) · [隐私政策](PRIVACY.md)

## 怎样用 TF

| 使用场景 | 从这里开始 |
| --- | --- |
| 个人使用 | 在桌面端[添加免费渠道](#在桌面端添加免费渠道)，查看[模型目录](#模型目录)，把网关地址填进支持 OpenAI 接口的应用。 |
| Next.js 或 Node.js 应用 | [在现有后端引入 TF SDK](docs/pageon-next.md)，随应用构建和部署。 |
| 多个应用共用 API | [独立运行 TF Server](docs/server-plan.md)，按产品 Key 分配模型、预算和并发。 |
| 已有 Magpie 插件 | TF 可以[独立安装和运行部分供应商插件](docs/plugins.md)，无需启动 Magpie。也可以[让 Magpie 调用 TF](#添加到-magpie)。 |
| 使用 CC Switch | [给每个应用添加一次 TF](#接入-cc-switch)，以后在 TF 里切换分组或模型。 |

比如，生成大纲时账号 A 在回答前提示额度用完，TF 切到账号 B 完成回答。接着改写其中一段时，应用带上相同的会话 ID 和对话历史，TF 就会优先用 B。A 的额度恢复后，新对话可以再次使用 A。详见[自动切换和预算](#自动切换和预算)。

**免费范围**　TF 默认每 10 分钟同步官方价格，发现收费、信息矛盾、核价失败或结果过期时停用，在「模型目录」显示原因。依赖账号赠额的渠道还要核实免费套餐。切换来源仅限符合免费条件的模型，禁止付费回退。详见[官方价格同步与配置](docs/pricing.md)。

**数据去向**　自动切换可能把同一请求发给多个服务商。要固定模型，填 `服务商/模型ID`。要限制在本机，填 `auto-local` 并检查本地推理服务是否向外转发。自定义分组允许组外模型接手。产品可用[完整模型名单](docs/server-plan.md#分组和产品-key)限定每次推理的实际去向。

## 开发进度

桌面、CLI、SDK 和独立服务共用模型发现和自动切换逻辑。产品模式已支持**免费权益检查、模型名单、独立预算和并发、用量统计**。例如 A 切到 B 成功，产品记 1 次请求，上游记 2 次尝试。HTTP 后端可用自己的 Key 查询 `GET /v1/usage`。

**PageOn 已通过 Next.js 内嵌构建和本地页面转换测试。** 真实编辑路由、账号授权和账单仍待验收。后续优先补平台余额、到期调度和切换原因。详见[能力清单、优先级和验证记录](docs/roadmap.md)。

**多 Key 升级提示**　已有 `server.apiKeyEnvs` 或分组授权的配置需先[补齐产品名单和权益记录](docs/server-plan.md#独立产品-key)。缺少产品配置时拒绝启动，缺少核验记录的模型无法接收产品请求。个人单 Key 用法不变。

## 本机直接使用

需要 Node.js 22.15+。CLI 和 SDK 都包含在 `token-free-model` 包里。全局安装后，`tfm` 和 `token-free-model` 指向同一条命令。

```sh
npm install -g token-free-model
tfm start
```

也可以直接运行源码，无需安装依赖。

```sh
git clone https://github.com/anthonyli/token-free-model.git
cd token-free-model
npm start
```

要让命令行使用本地源码，可在项目根目录执行 `npm link`。在同一个工作目录运行时，各入口共用 [`.tfm/` 配置](#统一配置)。

网关默认监听 `http://127.0.0.1:3426/v1`。新安装只需配置上游来源，不用再创建一把网关密钥。本机应用模型填 `auto`，API Key 可留空，必填时填 `local` 占位。先启用至少一个来源，详见[选择来源](#选择来源)。

已有 `GATEWAY_API_KEY` 时保留原鉴权。桌面可开启「本机免 Key（仅本次）」，或在 `.tfm/.env` 中设置 `GATEWAY_LOCAL_NO_KEY=1` 后重启。设置为 `0` 则必须提供网关密钥。SDK 的 HTTP 入口保持默认鉴权，显式传 `localNoKey: true` 并绑定回环地址才允许免密。

**访问范围**　免密仅适用于回环监听的本机应用，所有同机进程都可消耗已启用的额度。网页跨域请求、带转发标头的请求不享受免密。请勿代理或转发免密端口。共享电脑和服务器应启用鉴权。模型是否走云端由路由决定，免密和本地推理是两项独立设置。

## 统一配置

桌面端、`tfm`、独立服务和不传配置的 `createGateway()`、`startGatewayServer()` 都读取工作目录里的 `.tfm/`。在这个目录打开终端，执行 `tfm models` 就能检查桌面保存的来源、分组和预算。也可以在进程环境中设置 `TOKEN_FREE_MODEL_HOME`，指向包含 `.tfm/` 的工作目录。更换目录或服务器后分别管理，密钥不会自动同步。

| 文件 | 用途 |
| --- | --- |
| `.tfm/.env` | 网关访问密钥、环境参数和手动填写的渠道 |
| `.tfm/providers.local.json` | 通过「免费渠道」保存的密钥、模型 ID 和每日上限 |
| `.tfm/free-keys.local.json` | 绑定当前渠道、密钥和适用账号的免费确认记录 |
| `.tfm/kilo.local.json` | Kilo 的启用或停用状态 |
| `.tfm/groups.local.json` | 通过「路由分组」保存的模型顺序 |
| `.tfm/quotas.sqlite` | 各进程共享的本地用量记录 |
| `.tfm/plugins.local.json` | 桌面或命令行添加的插件来源、启用状态和手动填写的插件 Key |
| `.tfm/plugins/` | 插件包及各来源的独立登录授权 |
| `.tfm/config.json` | 可选的完整网关配置，接管来源、分组和路由 |

进程环境优先于 `.tfm/.env`。缺少这个文件时才读取工作目录原有的 `.env`，不会合并两份文件。通过环境配置某渠道后，同渠道的本地记录会保留，界面提示实际配置来源。桌面保存后本机网关自动应用，其他已启动的独立进程需重启，SDK 实例需重新创建。通过 HTTP 接入的应用使用所连网关的模型和权限。

需要完全自定义时，`--config` 优先于 `GATEWAY_CONFIG`，其次为自动发现的 `.tfm/config.json`。完整 JSON 中用 `apiKeyEnv` 引用环境里的密钥，跳过 `providers.local.json`、`kilo.local.json`、`groups.local.json` 和 `plugins.local.json`。显式向 SDK 传入配置对象时，使用该对象与调用方提供的环境。请只在自己信任的工作目录下启动 TF。

## 添加到 Magpie

启动 TF，确认至少有一个可用来源。在桌面端打开 **应用接入 → 添加到 Magpie**，核对后确认导入。进入 Magpie 的 **Agent** 页，在对应应用的模型选择器里搜索 `token-free-model/`。

- 选 `token-free-model/auto`，由 TF 自动调度。
- 选 `token-free-model/group/chat` 等内置分组，或用 `token-free-model/group/分组名` 选择[我的分组](#路由分组)。
- 选 `token-free-model/渠道/模型ID` 固定模型，该模型失败时 TF 不会自动换到其他模型。

**勾选了分组，Agent 里却找不到？** 在模型选择器的「全部」中搜索 `token-free-model`，TF 分组列在这个供应商下。Magpie 的「路由组」区显示它自己创建的组。如果整个 TF 供应商都没出现，请检查是否设成了仅供路由组使用。运行 `magpie provider listed token-free-model yes` 恢复显示，再用 `magpie models claude` 核对 Claude Code 可选的模型。这会保留已勾选的模型和 Agent 的当前选择。

本机免 Key 时，TF 从当前对话目录生成[导入清单](https://usemagpie.ai/docs/zh/import)，优先列出分组。Magpie 0.1.6343 单次最多接收 200 项，含逗号的模型 ID 无法用此链接表示。旧配置只显示 `auto` 时可重新导入并确认清单。需要鉴权时请在 Magpie 中填写网关密钥，再获取和勾选该密钥有权使用的模型。

**接入后自动同步「我的分组」。** 通过桌面端本机免 Key 接入后，在 TF 新建、改名或删除分组，已连接同一地址的 `token-free-model` 供应商会同步更新模型选择器，无需更新插件或重新导入。调换组内成员顺序只影响之后的路由。

TF 会核对 Magpie 保存的勾选列表，写入未生效时自动重试一次。仍未成功时，分组保存在本机，可在「路由分组」点「重试」。启动 TF 或开启本机免 Key 时，TF 还会补上 Magpie 上次选模型时目录里没有的新分组，保留其他手选模型和当时未勾选的分组。

同步只更新可选列表。若 Agent 正在使用被删除或改名的分组，请在 Agent 页另选有效的调用名。使用 Magpie 动态目录筛选时，TF 请求刷新目录并保留原筛选规则。

也可以使用[配套插件](plugins/token-free-model-plugin/README.md)，两种方式任选其一。插件只连接本机免 Key 网关。在 Magpie 的 **插件 → 发现** 搜索 **token-free-model**，安装 [anthonyli/token-free-model-plugin](https://github.com/anthonyli/token-free-model-plugin)，在 **已安装 → token-free-model** 选择「连接本机 · 免 Key」。

若发现页暂未刷新，在「添加插件」粘贴 `github:anthonyli/token-free-model-plugin`。也可以使用 Magpie CLI。

```sh
magpie plugin add github:anthonyli/token-free-model-plugin
magpie plugin login token-free-model 1
```

桌面导入链接不会包含真实密钥。远程部署请选择自定义供应商并使用 HTTPS 和网关密钥。

## 接入 CC Switch

在 Mac 上启动 TF 和 CC Switch，确认 TF 处于本机免 Key 模式，有能处理对话的免费模型。每次打开「配置接入」，TF 都会读取 CC Switch 保存的应用顺序和显示设置。没有自定义设置时，按 [CC Switch 4.0.55 的默认顺序](https://github.com/farion1231/cc-switch/blob/v4.0.55/src/config/appSpecs.ts)列出支持的应用。CC Switch 侧栏还可能把检测到已安装的应用排在前面。

1. 打开 TF 的 **应用接入 → CC Switch → 配置接入**，选择应用和分组，例如 Codex 和「编程开发」。
2. 保持「把这一项单独添加到 CC Switch」未勾选，点 **保存并导入**。到 CC Switch 确认导入，再为该应用启用 **TF**。首次切换后，已打开的命令行客户端可能需要重启。
3. 下次在 TF 的同一位置换成「深度推理」，点 **保存选择**。下一条请求使用新选择，各应用互不影响。TF 里改名会更新选择。删除正在使用的分组后，请在这里另选一个。

TF 会先保存你的选择。若在 CC Switch 取消了导入，可以回到 TF 点 **重新导入 TF**。已有 TF 时无需再导入，[CC Switch 的导入链接](https://github.com/farion1231/cc-switch/blob/v4.0.55/docs/guides/deeplink-site-integration-guide-zh.md)每次都会新增供应商。

**希望直接在 CC Switch 里切换常用分组？** 勾选「把这一项单独添加到 CC Switch」，点 **单独导入**。它会固定使用本次选择的调用名。成员调整仍由 TF 处理。改名或删除后，请在 CC Switch 更新或移除对应项。

| 应用 | 接入注意事项 |
| --- | --- |
| Claude Code | 使用 Messages。此供应商关闭扩展思考和工具搜索，保留普通工具调用。 |
| Claude Desktop | 导入时保持「立即切换」关闭。请按 [CC Switch 本地路由说明](https://github.com/farion1231/cc-switch/blob/v4.0.55/docs/user-manual/zh/2-providers/2.6-claude-desktop.md)启用本地路由并重启 Claude Desktop，使用时保持 CC Switch 运行。 |
| Codex | 使用 HTTP Responses，关闭内置网页搜索。支持普通函数和命名空间内的函数，无法跨协议复用加密推理历史或执行托管工具。 |
| Grok Build | 使用 HTTP Responses，地址已包含 `/v1`。 |
| OpenCode、OpenClaw、Hermes、Pi、MiniMax Code、Kimi Code、DeepSeek Harness、Oh My Pi、Copilot CLI、ZCode | 使用 OpenAI 兼容的 Chat Completions。导入后在 CC Switch 中启用，再到应用里选择该模型。 |
| Antigravity | 使用 OpenAI 兼容协议。导入网关根地址，由应用补全接口路径。 |
| WorkBuddy | 使用完整的 `/v1/chat/completions` 地址。请避免同时启用模型 ID 相同的配置。 |

「目标应用」仅列出 CC Switch 接受链接导入且 TF 支持相应协议的应用。Gemini CLI、CodeBuddy CLI 和 Qoder CLI 暂未列入。

跟随选择使用桌面网关专用的模型名，例如 `tf-ccswitch-codex`。保持 TF 运行，保留自动填写的公开占位值 `tf-cc`。需要网关 Key 时，请在 CC Switch 手动填写密钥和已授权的真实调用名，按普通 API 接入。

## 模型目录

桌面「模型目录」默认展示免费和限免型号、已接入的本地模型。账号赠额与试用有单独的列表。按**输出**筛选文本、图片、视频、音频、向量、重排和未分类。输入能力另行显示，例如「可识图」。根据服务商的输入输出字段、任务类型和明确的模型标识分类，信息不足时保留未分类。不同来源可能提供相同模型，计数按来源分别统计。

有本机实测记录时，可按结果筛选已启用模型，查看测试时间、响应耗时和原因。记录保存在 `.tfm/model-checks.local.json`，按渠道、型号和输出类型匹配。打开或同步目录只会读取已有记录，不会发起模型测试或改变路由。历史记录仅反映测试时的账号和网络状态。

可以按厂商、名称或 ID 搜索。点「详情」查看开发方、发布方、接入渠道、上下文窗口、最大输出、工具调用、推理、量化方式和许可证等。字段取自渠道的目录，按模型 ID 推断的厂商会标注来源。没有通过免费筛选的条目不会出现在桌面目录中。未启用的免费候选不参与切换。命令行保留完整目录用于诊断。`tfm catalog` 和 `tfm models` 的 `modelTypes`、`modelDetails` 提供类型和详情。

## 路由分组

在「路由分组」里点击调用名即可复制，填入应用的模型栏。两类分组默认收起，点击模型数量可查看成员与优先顺序，再点一次收起。**内置分组**会随已启用的免费模型自动更新，暂时没有匹配模型的组也会保留在桌面上。

| 内置分组 | 默认调用名 | 选用哪些模型 |
| --- | --- | --- |
| 智能路由 | `auto` | 根据当前任务选择兼容的模型 |
| 仅限本地 | `auto-local` | 只使用本地来源 |
| 日常对话 | `group/chat` | 支持聊天的模型 |
| 编程开发 | `group/code` | 明确支持编程或带编程标记的对话模型 |
| 深度推理 | `group/reasoning` | 明确支持推理或带推理标记的对话模型 |
| 图片生成 | `group/image` | 能用生图接口生成图片的模型 |
| 视觉理解 | `group/vision` | 能接收图片的对话模型 |

**我的分组**可以从「新建分组」开始，也可以点内置分组行末的文件夹加号图标（悬停显示「复制到我的分组」），改名、增减成员、调整顺序后保存。副本保留复制时的成员和顺序，后续独立维护。内置分组不受影响。已有同名分组保留原调用名，以界面显示的[实际调用名](docs/routing-plan.md#内置分组)为准。

**我的分组按「本组 → 其他自定义分组 → 未分组模型」查找。** 找不到可用模型时，TF 会按需刷新相关渠道的模型目录，在重试次数内尝试符合本次请求要求的免费模型。未分组指没有加入任何自定义分组，内置分组不计入。成功接手的模型可在同一会话中继续使用。

**内置用途分组只找同用途模型。** 例如「编程开发」没有可用模型时，刷新目录后仍只找编程模型。「仅限本地」只查本机。复制到「我的分组」后，副本也可能转到云端。要求只用本机时，请直接用 `auto-local`。

自定义分组保存后立即生效。同一工作目录下的各入口共用 `.tfm/groups.local.json`。由完整 JSON 配置接管时，分组跟随该文件，在桌面只读。服务端可[给产品 Key 设置一个或多个组](docs/server-plan.md#分组和产品-key)。分组决定从哪里开始找，产品的 `models` 决定哪些模型可接收请求。

`GET /v1/models` 默认列出聊天路由。其他任务可加查询参数，例如 `GET /v1/models?type=image`。下面这些接口接收 JSON，`model` 支持组名、`auto` 和获准直调的完整模型 ID。

| 任务 | type | POST 路径 | 主要请求字段 |
| --- | --- | --- | --- |
| 聊天 | text | `/v1/chat/completions` | `messages` |
| 生图 | image | `/v1/images/generations` | `prompt` |
| 视频生成 | video | `/v1/videos` | `prompt` |
| 语音合成 | audio | `/v1/audio/speech` | `input`、`voice` |
| 向量 | embedding | `/v1/embeddings` | `input` |
| 重排 | rerank | `/v1/rerank` | `query`、`documents` |

非聊天接口需要上游支持对应的请求格式和输出类型，暂不接收 multipart 或流式请求。OpenRouter 生图走其 [Images 接口](https://openrouter.ai/docs/guides/overview/multimodal/image-generation)。当前按渠道已有目录或显式配置选取模型，不额外抓取厂商的专用媒体目录。兼容上游只有模型 ID 时，可在 `providers[].models` 填入 `{"id":"画图模型ID","inputs":["text"],"outputs":["image"]}`。请先核实账号的免费权益。提供 OpenAI 兼容接口的插件也可参与对应类型的路由。

视频创建返回任务号时，用同一把网关 Key 请求 `GET /v1/videos/{id}` 查看状态，完成后按需请求 `GET /v1/videos/{id}/content`。查询只发回原渠道。原渠道被移除或更换密钥、网关重启、任务超过 24 小时或被容量上限淘汰后，原任务号失效。下载受 `maxResponseBytes` 限制，默认 8 MiB。

## 嵌入 Next.js 应用

在应用目录执行 `pnpm add token-free-model` 安装 SDK。使用本地构建时，按[本地包安装说明](docs/pageon-next.md#1-把-tf-加入应用)操作。

PageOn 的接入方案是**直接在现有 Next.js 服务端调用 TF SDK**。无需启动 TF 服务、监听额外端口或配置入站网关 Key。服务端保管上游凭据，负责验证用户和文档权限。多实例部署可复用现有 Supabase 统一扣减产品和上游预算。

```js
// 仅在 Node.js 服务端模块中初始化一次
import { createPageOnEditor } from 'token-free-model/examples/pageon-next';
import { createSupabaseBudget } from 'token-free-model/examples/supabase-budget';

const editor = createPageOnEditor(config, { sharedBudget: createSupabaseBudget(admin) });
// 在已验证身份的请求中传入当前任务的历史，首次用 []
const text = await editor.ask({ clientId, sessionId, history, instruction, signal });
```

`config` 使用[产品配置模板](examples/products.config.json)，`admin` 使用已有的服务端 Supabase 客户端。模板的虚构来源默认不能推理。安装 SDK、配置真实权益和数据库的流程见 [PageOn 单应用接入](docs/pageon-next.md)。其他 Node.js 应用也可以直接使用 [createGateway](#不开桌面窗口)。

## 直接部署到服务器

### 独立 Node.js 服务

在源码根目录用 Node.js 22.15+ 执行以下命令。全局安装 CLI 或运行过 `npm link` 后，可把 `node bin/server.js` 换成 `tfm`。

```sh
node bin/server.js init      # 首次生成 .tfm/.env 和独立网关密钥，不覆盖已有文件
# 在 .tfm/.env 配置获准使用的模型来源
node bin/server.js models
node bin/server.js start     # 前台常驻，另一个终端在同目录运行 tfm status
```

独立服务地址默认为 `http://127.0.0.1:3426/v1`，模型填 `auto`。个人用 `GATEWAY_API_KEY`，产品后端用 `server.products` 中对应的密钥。多轮对话在每次请求上带相同的 `X-TFM-Session-Id`，下一段对话换一个随机 ID。共享部署关闭免密，详见[多产品 Key 和程序化启动](docs/server-plan.md)、[会话路由](docs/routing-plan.md)和 [Magpie 兼容范围](docs/magpie-compatibility.md)。

### 已有 Docker Compose 脚本

网关独立运行，无需安装 Magpie 或打开桌面窗口。在有 Docker Compose 的服务器上克隆仓库，进入源码根目录执行以下命令。

```sh
sh deploy/up.sh
```

首次启动会生成网关密钥。把已获授权的来源填入 `.env` 后再次运行同一命令。同机调用使用 `http://127.0.0.1:3426/v1`、对应的网关密钥和模型名 `auto`。不要把网关密钥放在网页前端或分发给终端用户。

空白安装默认不向云端发送请求。只想用非敏感数据试通时，可显式运行 `KILO_FREE=1 sh deploy/up.sh`，实际可用性取决于平台。部署脚本检查网关鉴权，产品模式使用配置中的第一把产品 Key 检查目录。详见[服务器安装与维护](deploy/README.md)。

## 发现和管理插件

打开「插件 → 发现」，按来源和类型筛选 Magpie 社区、第三方 npm 和 GitHub 插件。点 **免费或试用** 后输入 `kiro`，或直接搜 `free kiro`，都能找到资料里提到免费或试用的 Kiro 插件。关键词只在本机匹配，实际权益和费用请在服务商处确认。

「插件管理」列出已安装的插件和卸载后保留的渠道配置。可在「发现」浏览插件，也可点「添加插件」填写 `npm 包名@版本` 或 `github:作者/仓库`。安装前请核对来源、精确版本或完整提交。

**供应商、Agent、页面、工具和中间件都可安装。** TF 当前只能运行兼容的 [OpenCode 供应商插件](https://usemagpie.ai/docs/plugins)，无需安装 Magpie。安装可信的供应商插件后，在「插件管理」检查供应商入口并授权。启用后可在「模型目录」查看符合免费条件的模型，按需加入「路由分组」。

```sh
node bin/server.js plugin search workbuddy
node bin/server.js plugin search "free kiro"
node bin/server.js plugin resolve @magpie-community/opencode-kiro-auth
node bin/server.js plugin list
node bin/server.js plugin sources
```

[WorkBuddy、Cline 和自定义插件接入说明](docs/plugins.md)包含 Docker 命令、兼容范围、账号预算与安全限制。插件需单独安装，平台的个人权益、试用额度和商业 API 授权可能不同。

## 在 Mac 上运行

在 macOS 上安装 Go 1.27.3+ 后，在源码根目录执行 `npm run desktop:build`，再打开 `dist/token-free-model.app`。MyGo 负责桌面窗口，网关复用电脑上的 Node.js 22.15+ 或 Bun 1.4.5+。应用采用临时签名，没有经过 Apple 公证。在项目的 dist 目录中运行时，应用使用项目根目录下的 `.tfm/`。移到其他位置则默认使用 `~/Library/Application Support/token-free-model/.tfm/`。要让 CLI 或 SDK 读取安装版配置，请把 `TOKEN_FREE_MODEL_HOME` 设为 `$HOME/Library/Application Support/token-free-model`。应用不会打包密钥或模型文件。

启动时窗口最大化到当前屏幕的可用区域。点击顶部的网关状态可展开完整 API 地址，点击复制图标即可复制。面板中的「应用接入」可打开接入设置。

点击右上角的盾牌可查看隐私政策。点击旁边的外观图标，可选择「浅色」「深色」和「跟随系统」。首次打开时默认跟随 macOS，应用会记住上次的选择。

### 更新桌面端

启动时和之后每 30 分钟检查 GitHub 正式版，每 4 秒检查本机打包结果。两者都有新版时使用构建号较高的版本，同号优先本机包。默认在后台下载在线更新，标题栏右侧显示下载进度，准备好后显示「更新并重启」。窄窗口下仅显示圆圈上箭头。点击后校验、安装并重启，正在处理模型请求时需等请求结束。首次从没有更新按钮的旧版升级，请退出旧版并打开新应用。

在「应用接入」关闭「自动下载更新」后，发现新版本就会显示按钮，点击才下载。启动桌面应用时可通过进程环境变量 `TFM_UPDATES_OFFLINE=1` 仅检查本机构建。此开关独立于模型目录同步。

再次运行 `npm run desktop:build` 会生成本机更新。支持更新的 `dist/token-free-model.app` 正在运行时，构建脚本会保留它，点击「更新并重启」才替换。发布维护者可用 `npm run desktop:release` 在 `dist/releases/<版本>/` 生成当前架构的 ZIP 和 Ed25519 签名清单。私钥文件由 `TFM_RELEASE_KEY` 指定，默认位于 `~/.config/token-free-model/release.pem`，须与 `desktop/release.pub` 匹配。构建不会自动发布。发布时将两份文件原样附到 `v<版本>` 正式 Release，客户端会跳过草稿、预发布和缺少匹配附件的版本。

### 在桌面端添加免费渠道

「免费渠道」可按平台、输出类型、免费条件和接入方式筛选。选择「可直接配置」查看 TF 能接入的渠道。需要插件、仅限原产品使用、暂缺接口的活动会标明原因。活动清单随版本更新，也可用 `tfm offers` 离线查看。各平台的适用模型、限制和配置见[免费渠道指南](docs/free-directory.md)。

1. 在「免费渠道」找到 OpenRouter，点「申请 Key」前往[官方密钥页](https://openrouter.ai/settings/keys)。已有密钥可跳过这一步。
2. 回到同一行，点「填入 Key」，粘贴密钥并选择「保存并启用」。网关只同步这个渠道，筛选标为免费且价格为零的模型。点模型数量可以查看清单。
3. 在「应用接入」复制接口地址，应用里的模型名填 `auto`。再接入其他渠道后，遇到额度不足会尝试下一个可用来源。

Kilo 免 Key，部分模型可能记录输入输出，请只用非敏感内容测试。点击「启用」或「停用」后，当前网关立即生效，重启后沿用上次选择。若在环境中设置了 `KILO_FREE=1` 或 `KILO_FREE=0`，请在原处修改并重启。

**确认免费套餐**　使用 Cloudflare、ElevenLabs、Rime、ScaleDown 或云知声 U Plan 前，请在对应平台核实免费权益、剩余额度和用完即停设置。回到「免费渠道」确认当前密钥的免费套餐，再同步核价。换密钥或切换 Cloudflare 账号后需要重新确认。TF 只能查询部分平台的用量，详见[各渠道的额度检查](docs/pricing.md#确认免费套餐)。

NVIDIA Build 仅供内部测试评估。Agnes 可选择中国站或国际站，分别填写默认账号的试用 Key。硅基流动零价型号与账号代金券分开配置。需要手填模型的赠额渠道还需设置每日请求上限。

「已启用」表示已加入路由，保存时不会发起测试对话。密钥保存在工作目录下的 `.tfm/providers.local.json`，详见[隐私政策](PRIVACY.md)。要查看、更换或移除桌面保存的密钥，点渠道右侧的「管理」。点击眼睛可查看该渠道的 Key，再次点击或切换窗口会隐藏，留空保存沿用原值。来自 `.tfm/.env`、启动环境变量或自定义配置文件的渠道会标明来源。点击来源可查看对应的配置项，密钥仍在原处管理，修改后重启 TF。在桌面保存或移除某一渠道时，其他渠道、当前端口和在途请求保持不变。配置未变时跳过同步。已单独启动的服务在重启时读取最新配置。

桌面端仅监听回环地址。点击「同步模型」会更新模型列表并核价。默认每 10 分钟同步一次，价格结果最长有效 15 分钟。某个渠道显示「同步失败」或「未连接」时，可以直接点这一行的「重试」，只同步该渠道，无需重新填写 Key。退出应用会关闭它启动的网关。

**旧版升级**　先退出旧网关。若新目录尚不存在，桌面端沿用原来的 `TFM` 或 `Open Free LLM` 配置目录，网关沿用 `.open-free-llm` 数据目录，不复制密钥。原 `TFM_HOME` 和 `OPEN_FREE_LLM_HOME` 也可继续使用，`TOKEN_FREE_MODEL_HOME` 优先。在 Magpie 中添加新版插件后，请将原来使用 `tfm/auto` 的路由改为 `token-free-model/auto`。Docker 用户请先查看[升级说明](deploy/README.md)。

## 选择来源

下表列出 CLI 和服务器使用的配置项，可参考 [`.env.example`](.env.example)。首次使用可运行 `tfm init` 创建 `.tfm/.env`，已有配置只补需要的项。

| 来源 | 如何开启 | 同步和限制 |
| --- | --- | --- |
| [Ollama](https://docs.ollama.com/api/openai-compatibility) | `OLLAMA_BASE_URL`，CLI 和独立服务默认探测本机 11434 端口 | 读取 tags 和 show，只选支持生成且无云端标记的模型 |
| [LM Studio](https://lmstudio.ai/docs/developer/rest/list) | `LMSTUDIO_BASE_URL`，CLI 和独立服务默认探测本机 1234 端口 | 读取原生目录中类型为 llm 的条目 |
| 其他本地推理服务 | 配置 LOCAL_BASE_URL，例如 http://127.0.0.1:8000/v1 | 需兼容 /models 和 /chat/completions，可配 LOCAL_API_KEY |
| [Agnes 国际站](https://wiki.agnes-ai.com/en/docs/pricing)、[中国站](https://wiki.agnes-ai.cn/zh-Hans/docs/pricing) | AGNES_API_KEY、AGNES_CN_API_KEY，分别配置 | 核对官网试用价及模型目录。若接口不返回分组，核实后[确认免费密钥](docs/pricing.md#agnes-免费密钥)。仅限 5 款 Flash |
| [免费套餐或赠额](docs/pricing.md#确认免费套餐) | 例如 `RIME_API_KEY` 和 `RIME_TRIAL=1`，核实后执行 `tfm free-key rime confirm` | 适用于 `rime`、`elevenlabs`、`scaledown`、`unisound`、`cloudflare`。将 `confirm` 改成 `revoke` 可撤销 |
| [其他内置渠道](docs/free-directory.md) | 例如 `MIMO_API_KEY` 和 `MIMO_TRIAL=1`，B 站翻译只需 `BILIBILI_FREE=1` | 仅开放核对过的型号。标注「仅指定调用」的型号不会进入自动路由或分组 |
| [OpenRouter](https://openrouter.ai/docs/guides/routing/model-variants/free) | OPENROUTER_API_KEY | 只接受价格全零的 :free 变体和 openrouter/free |
| [Kilo](https://kilo.ai/docs/gateway/models-and-providers) | 桌面点击「启用」，或设置 `KILO_FREE=1` | 匿名调用，只接受明确的免费标志、免费 ID 和全零价格。部分模型会记录请求或用于训练，限非敏感测试 |
| [NVIDIA Build](https://build.nvidia.com/explore/discover?modal=api-key) | NVIDIA_API_KEY 与 NVIDIA_TRIAL=1 | 只为测试环境开启。内置五个 Nemotron 试用模型，可通过 NVIDIA_MODELS 指定经核实的模型。要求官方返回免费证据，只有型号时停用 |
| [豆包模型 · 火山方舟](https://docs.volcengine.com/docs/ark/compatible-with-openai-sdk?lang=zh) | ARK_TRIAL=1、ARK_API_KEY、ARK_MODELS 和 ARK_DAILY 等请求预算 | 先在平台确认所选模型已启用[安心体验模式](https://docs.volcengine.com/docs/ark/free-tokens-only-mode?lang=zh)。开关只启用网关来源，无法改变平台计费。收到 429 SetLimitExceeded 时切换到下一组 |
| [Groq](https://console.groq.com/docs/rate-limits)、[Gemini](https://ai.google.dev/gemini-api/docs/pricing)、[硅基流动](https://docs.siliconflow.cn/)、[魔搭](https://modelscope.cn/) | 参考 .env.example，分别填入 API_KEY、MODELS 和请求预算 | 手工名单仅限定范围，仍需通过官方价格核验 |
| 自定义试用 | TRIAL_BASE_URL、TRIAL_API_KEY、TRIAL_MODELS 和至少一项预算 | 使用 OpenAI 兼容 Chat Completions 地址 |

桌面端没有单独的本地推理服务入口，也不会自动探测本机端口。已有的 `OLLAMA_BASE_URL`、`LMSTUDIO_BASE_URL`、`LOCAL_BASE_URL` 和 JSON 来源配置仍生效。CLI 和独立服务可将对应地址设为 `off` 关闭默认探测。

桌面端默认查询 OpenRouter、Kilo 和 NVIDIA 的公开目录及[八个渠道的官网价格页](docs/pricing.md#官网核价)。未启用的来源仅供查看，不能被应用指定或自动调用。设置 `PUBLIC_CATALOG=0` 可关闭未配置来源的模型目录查询。只使用本地模型时还需停用 Kilo、其他云端渠道和联网插件。

**隐私和使用范围**　`auto` 可能将同一请求发给多个已启用的服务商。只在可信的本地服务上使用 `auto-local`，核查本地代理，关闭 [Ollama 云功能](https://docs.ollama.com/cloud) 和 [LM Link](https://lmstudio.ai/docs/developer/core/lmlink) 等远程转发。网关无法从回环地址证明模型一定在本地运行。

[NVIDIA 试用条款](https://assets.ngc.nvidia.com/products/api-catalog/legal/NVIDIA%20API%20Trial%20Terms%20of%20Service.pdf) 限制试用 API 和生成内容用于内部测试和评估。生产环境请关闭试用来源，单独确认其他来源的使用范围。不要向试用服务发送个人或机密数据。NVIDIA 预设采用 [Lightning](https://build.nvidia.com/nvidia/nemotron-3.5-lightning-30b-a3b)、[Super VL](https://build.nvidia.com/nvidia/nemotron-3.5-super-vl-120b-a12b)、[Ultra](https://build.nvidia.com/nvidia/nemotron-3-ultra-550b-a55b)、[Nano Omni](https://build.nvidia.com/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning) 和 [Bolt](https://build.nvidia.com/nvidia/nemotron-3.5-bolt-e4b) 的免费入口名单。官方 /models 缺少价格字段，上架不等于当前账号可用。

## 自动切换和预算

- **会话保持**　HTTP 使用 `X-TFM-Session-Id`，SDK 使用第二参数 `{ sessionId, clientId }`。调用方仍需传历史。默认优先沿用该会话上次成功的模型和账号，切换到 B 后不会因 A 恢复立即回切。各网关 Key 独立，绑定在内存中空闲 60 分钟后失效。省略标识时按原顺序选路。
- **重发上限**　带会话的请求默认最多发往上游两次，含额度拒绝。绑定来源短暂繁忙或明确短时限流时，最多等 1.2 秒。配置 `TFM_MAX_TOTAL_ATTEMPTS` 可为所有请求设置上限。响应头 `X-Gateway-Attempts` 给出网关尝试次数。详见[配置与行为](docs/routing-plan.md)。
- 默认依次尝试本机、Agnes、OpenRouter、其他内置免费渠道、Kilo、已开启的社区聊天插件、已配预算的其他来源和 NVIDIA。仅指定调用的型号不参与切换。指定 `服务商/模型ID` 时固定使用该模型。`auto-local` 不会切到网关的云端来源。
- 额度用尽或限流时按 `quotaGroup` 冷却，优先参考 `Retry-After`。连续收到没有重置时间的额度耗尽错误会延长冷却。普通失败另受 `maxAttempts` 限制。总超时或发送上限先到即停。流式输出开始后若中断，仅让下一请求换源，已发出的内容保持原样。
- 同账号下的多个来源在 JSON 配置中设为同一 `quotaGroup`，共用次数和冷却。每次实际尝试发往上游前预扣一次，失败也计入，查目录不扣。每日及每月按设置时区的日历边界恢复。不同平台的准确周期以账号设置为准。
- 预算变量后缀支持 `_DAILY`、`_MONTHLY`、`_TOTAL`、`_EXPIRES_AT` 和 `_TIME_ZONE`。例如 `GROQ_DAILY=30` 表示本地每天至多向该账号发起 30 次尝试。额度用完、过期或计数存储异常都会跳过。命令行、桌面和无参数 SDK 默认共用工作目录中的 `.tfm/quotas.sqlite`。向 `createGateway(config)` 传入配置对象时，默认在内存计数。单机可设置 `quotaFile`，多实例可传入 [sharedBudget](docs/pageon-next.md#3-复用已有数据库)。
- **本地计数不等于平台余额。** 无法覆盖站外调用、按 token 或金额计费、平台调整价格，或者超额自动付费。请选择没有自动扣费的账号，或在平台设置消费上限。同步间隔内可能出现临时调价，网关无法承诺零扣费。

## 不开桌面窗口

在项目目录执行，网关无第三方 npm 运行时依赖。避免和桌面应用同时占用同一端口。

```sh
npm run catalog      # 查看公开候选和已配置来源
npm run models       # 查看宿主的模型和额度，产品可见范围以对应 Key 查询为准
npm start            # 或 bun --no-env-file bin/server.js
```

macOS 桌面端和支持环境代理的命令行会尝试使用系统 HTTPS 代理。SDK 沿用宿主的网络设置。也可以在支持环境代理的 Node 版本启动前设置 HTTPS_PROXY、NODE_USE_ENV_PROXY=1 和 NO_PROXY=127.0.0.1,localhost,::1。Docker 中请持久挂载 /home/node/.tfm 以保留预算。容器内的回环地址指向容器自身。

```sh
# 本机免 Key 模式
curl http://127.0.0.1:3426/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","messages":[{"role":"user","content":"你好"}]}'
```

支持 GET /v1/models、POST /v1/chat/completions、/v1/responses、/v1/messages 以及流式响应。聊天上游统一使用 Chat Completions，部分其他协议特有的功能无法转换。HTTP 响应头 X-Gateway-Provider 和 X-Gateway-Model 可查看实际来源。

```js
import { createGateway } from 'token-free-model';

const gateway = await createGateway();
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
# 桌面界面模拟测试，需安装 Playwright 和 Chromium
node desktop/test-ui.mjs
# macOS，Go 1.27.3+，MyGo 版本见 desktop/go.mod
(cd desktop && go test ./... && go vet ./...)
npm run desktop:build
```

测试使用模拟上游。[PageOn 转换与 SQL 测试](docs/pageon-next.md#本地复查)可按需启用。`npm run smoke` 会向真实 Agnes 账号发起推理请求，请确认额度后使用。

## 关于 Token 自由

你可以自己选模型，也可以交给 TF。这份自由也画进了 Logo。T 和 F 取自 Token 和 Free，橙色的 F 像舒展的羽翼。

项目原创部分采用 [Apache License 2.0](LICENSE)，允许依照条款使用、修改和分发代码，包括商业用途。第三方代码保留[原有许可](THIRD_PARTY_NOTICES)。软件许可不授予任何模型、平台账号或免费额度的使用权或转售权。
