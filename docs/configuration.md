# 配置模型来源和额度

[返回首页](../README.md) · [免费渠道](free-directory.md) · [核价规则](pricing.md) · [模型与接口](api.md)

## 在自己的电脑上使用

1. 在可信的工作目录里运行 `tfm init`。新建的 `.tfm/.env` 包含随机的 `GATEWAY_API_KEY`，请勿把这个文件提交到仓库。
2. 按下表添加一个来源。比如，使用 OpenRouter 时，在模板的 `OPENROUTER_API_KEY=` 后填入自己的密钥。这个密钥只交给 TF，应用连接 TF 时用上一步的网关密钥。
3. 运行 `tfm models` 检查可用模型。若来源被停用，先查看 `priceStatus` 和[停用原因](pricing.md#查看停用原因)。
4. 运行 `tfm start`，在应用里填入 `http://127.0.0.1:3426/v1`、网关密钥和模型名 `auto`。修改文件后重启独立网关。

已有 `.tfm/.env` 或根目录 `.env` 时，`tfm init` 会保留原文件。在共享电脑或服务器上，确认已设置随机的 `GATEWAY_API_KEY` 且 `GATEWAY_LOCAL_NO_KEY=0`，再启动网关。若已有网关正在使用相同端口，直接连接它即可。

## 谁可以访问网关

已有 `GATEWAY_API_KEY` 时保留原鉴权。桌面可开启「本机免 Key（仅本次）」，或在 `.tfm/.env` 中设置 `GATEWAY_LOCAL_NO_KEY=1` 后重启。设置为 `0` 则必须提供网关密钥。SDK 的 HTTP 入口保持默认鉴权，显式传 `localNoKey: true` 并绑定回环地址才允许免密。

**访问范围**　免密仅适用于回环监听的本机应用，所有同机进程都可消耗已启用的额度。网页跨域请求、带转发标头的请求不享受免密。请勿代理或转发免密端口。共享电脑和服务器应启用鉴权。模型是否走云端由路由决定，免密和本地推理是两项独立设置。

## 选择来源

下表列出 CLI 和服务器使用的配置项，可参考 [`.env.example`](../.env.example)。首次使用可运行 `tfm init` 创建 `.tfm/.env`，已有配置只补需要的项。

| 来源 | 如何开启 | 同步和限制 |
| --- | --- | --- |
| [Ollama](https://docs.ollama.com/api/openai-compatibility) | `OLLAMA_BASE_URL`，CLI 和独立服务默认探测本机 11434 端口 | 读取 tags 和 show，只选支持生成且无云端标记的模型 |
| [LM Studio](https://lmstudio.ai/docs/developer/rest/list) | `LMSTUDIO_BASE_URL`，CLI 和独立服务默认探测本机 1234 端口 | 读取原生目录中类型为 llm 的条目 |
| 其他本地推理服务 | 配置 LOCAL_BASE_URL，例如 http://127.0.0.1:8000/v1 | 需兼容 /models 和 /chat/completions，可配 LOCAL_API_KEY |
| [Agnes 国际站](https://wiki.agnes-ai.com/en/docs/pricing)、[中国站](https://wiki.agnes-ai.cn/zh-Hans/docs/pricing) | AGNES_API_KEY、AGNES_CN_API_KEY，分别配置 | 核对官网试用价及模型目录。若接口不返回分组，核实后[确认免费密钥](pricing.md#agnes-免费密钥)。仅限 5 款 Flash |
| [免费套餐或赠额](pricing.md#确认免费套餐) | 例如 `RIME_API_KEY` 和 `RIME_TRIAL=1`，核实后执行 `tfm free-key rime confirm` | 适用于 `rime`、`elevenlabs`、`scaledown`、`unisound`、`cloudflare`。将 `confirm` 改成 `revoke` 可撤销 |
| [其他内置渠道](free-directory.md) | 例如 `MIMO_API_KEY` 和 `MIMO_TRIAL=1`，B 站翻译只需 `BILIBILI_FREE=1` | 仅开放核对过的型号。标注「仅指定调用」的型号不会进入自动路由或分组 |
| [OpenRouter](https://openrouter.ai/docs/guides/routing/model-variants/free) | OPENROUTER_API_KEY | 只接受价格全零的 :free 变体和 openrouter/free |
| [Kilo](https://kilo.ai/docs/gateway/models-and-providers) | 桌面点击「启用」，或设置 `KILO_FREE=1` | 匿名调用，只接受明确的免费标志、免费 ID 和全零价格。部分模型会记录请求或用于训练，限非敏感测试 |
| [NVIDIA Build](https://build.nvidia.com/explore/discover?modal=api-key) | NVIDIA_API_KEY 与 NVIDIA_TRIAL=1 | 只为测试环境开启。内置五个 Nemotron 试用模型，可通过 NVIDIA_MODELS 指定经核实的模型。要求官方返回免费证据，只有型号时停用 |
| [豆包模型 · 火山方舟](https://docs.volcengine.com/docs/ark/compatible-with-openai-sdk?lang=zh) | ARK_TRIAL=1、ARK_API_KEY、ARK_MODELS 和 ARK_DAILY 等请求预算 | 先在平台确认所选模型已启用[安心体验模式](https://docs.volcengine.com/docs/ark/free-tokens-only-mode?lang=zh)。开关只启用网关来源，无法改变平台计费。收到 429 SetLimitExceeded 时切换到下一组 |
| [Gemini 和 Gemma 4](https://aistudio.google.com/docs/pricing) | 桌面端在「免费渠道 → Gemini」填一个免费项目的 Key 并勾选确认。命令行设置 `GEMINI_API_KEY` 后运行 `tfm free-key gemini confirm` | 默认核验 10 个聊天型号，分别设置分钟和每日上限。实际额度见 [AI Studio](https://aistudio.google.com/rate-limit) |
| [Groq](https://console.groq.com/docs/rate-limits)、[硅基流动](https://docs.siliconflow.cn/)、[魔搭](https://modelscope.cn/) | 参考 .env.example，分别填入 API_KEY、MODELS 和请求预算 | 手工名单仅限定范围，仍需通过官方价格核验 |
| 自定义试用 | TRIAL_BASE_URL、TRIAL_API_KEY、TRIAL_MODELS 和至少一项预算 | 使用 OpenAI 兼容 Chat Completions 地址 |

桌面端没有单独的本地推理服务入口，也不会自动探测本机端口。已有的 `OLLAMA_BASE_URL`、`LMSTUDIO_BASE_URL`、`LOCAL_BASE_URL` 和 JSON 来源配置仍生效。CLI 和独立服务可将对应地址设为 `off` 关闭默认探测。

桌面端默认查询 OpenRouter、Kilo 和 NVIDIA 的公开目录及[八个渠道的官网价格页](pricing.md#官网核价)。未启用的来源仅供查看，不能被应用指定或自动调用。设置 `PUBLIC_CATALOG=0` 可关闭未配置来源的模型目录查询。只使用本地模型时还需停用 Kilo、其他云端渠道和联网插件。

**隐私和使用范围**　`auto` 可能将同一请求发给多个已启用的服务商。只在可信的本地服务上使用 `auto-local`，核查本地代理，关闭 [Ollama 云功能](https://docs.ollama.com/cloud) 和 [LM Link](https://lmstudio.ai/docs/developer/core/lmlink) 等远程转发。网关无法从回环地址证明模型一定在本地运行。

[NVIDIA 试用条款](https://assets.ngc.nvidia.com/products/api-catalog/legal/NVIDIA%20API%20Trial%20Terms%20of%20Service.pdf) 限制试用 API 和生成内容用于内部测试和评估。生产环境请关闭试用来源，单独确认其他来源的使用范围。不要向试用服务发送个人或机密数据。NVIDIA 预设采用 [Lightning](https://build.nvidia.com/nvidia/nemotron-3.5-lightning-30b-a3b)、[Super VL](https://build.nvidia.com/nvidia/nemotron-3.5-super-vl-120b-a12b)、[Ultra](https://build.nvidia.com/nvidia/nemotron-3-ultra-550b-a55b)、[Nano Omni](https://build.nvidia.com/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning) 和 [Bolt](https://build.nvidia.com/nvidia/nemotron-3.5-bolt-e4b) 的免费入口名单。官方 /models 缺少价格字段，上架不等于当前账号可用。

### Google 模型自动切换

在 [AI Studio](https://aistudio.google.com/apikey) 选择未开启结算的免费项目。免费层输入和输出可能用于改进产品。TF 会核对 Google 价格页的标准输入、输出免费条目以及当前 Key 的模型目录。换 Key 后要重新确认，项目升级付费前请先撤销确认。

应用选 `auto`。默认在本地模型之后优先尝试 Helium，再尝试 3.5 Flash-Lite、3.1 Flash-Lite 等。达到本机上限或收到 Google 限流响应时，TF 会在输出开始前尝试其他符合要求的模型，包括已启用的其他渠道。日额度用尽的型号会暂停到美国太平洋时间次日零点，分钟限流只会短暂冷却。指定 `gemini/gemini-helium` 会锁定模型。

只想开放部分型号时，可设置 `GEMINI_MODELS=gemini-helium,gemini-3.5-flash-lite`。可用 `GEMINI_DAILY` 额外限制整个 Google 渠道的每日请求总数。项目额度由所有 Key 共享，本机计数只覆盖这个工作区。目录中列出的型号也可能受项目访问权限限制。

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

## 自动切换和预算

- **会话保持**　HTTP 使用 `X-TFM-Session-Id`，SDK 使用第二参数 `{ sessionId, clientId }`。调用方仍需传历史。默认优先沿用该会话上次成功的模型和账号，切换到 B 后不会因 A 恢复立即回切。各网关 Key 独立，绑定在内存中空闲 60 分钟后失效。省略标识时按原顺序选路。
- **重发上限**　带会话的请求默认最多发往上游两次，含额度拒绝。绑定来源短暂繁忙或明确短时限流时，最多等 1.2 秒。配置 `TFM_MAX_TOTAL_ATTEMPTS` 可为所有请求设置上限。响应头 `X-Gateway-Attempts` 给出网关尝试次数。详见[配置与行为](routing-plan.md)。
- 默认依次尝试本机、Agnes、OpenRouter、其他内置免费渠道、Kilo、已开启的社区聊天插件、已配预算的其他来源和 NVIDIA。仅指定调用的型号不参与切换。指定 `服务商/模型ID` 时固定使用该模型。`auto-local` 不会切到网关的云端来源。
- 额度用尽或限流时按 `quotaGroup` 冷却，优先参考 `Retry-After`。连续收到没有重置时间的额度耗尽错误会延长冷却。普通失败另受 `maxAttempts` 限制。总超时或发送上限先到即停。流式输出开始后若中断，仅让下一请求换源，已发出的内容保持原样。
- 同账号下的多个来源在 JSON 配置中设为同一 `quotaGroup`，共用次数和冷却。每次实际尝试发往上游前预扣一次，失败也计入，查目录不扣。每日及每月按设置时区的日历边界恢复。不同平台的准确周期以账号设置为准。
- 预算变量后缀支持 `_DAILY`、`_MONTHLY`、`_TOTAL`、`_EXPIRES_AT` 和 `_TIME_ZONE`。例如 `GROQ_DAILY=30` 表示本地每天至多向该账号发起 30 次尝试。额度用完、过期或计数存储异常都会跳过。命令行、桌面和无参数 SDK 默认共用工作目录中的 `.tfm/quotas.sqlite`。向 `createGateway(config)` 传入配置对象时，默认在内存计数。单机可设置 `quotaFile`，多实例可传入 [sharedBudget](pageon-next.md#3-复用已有数据库)。
- **本地计数不等于平台余额。** 无法覆盖站外调用、按 token 或金额计费、平台调整价格，或者超额自动付费。请选择没有自动扣费的账号，或在平台设置消费上限。同步间隔内可能出现临时调价，网关无法承诺零扣费。

## 完整 JSON 配置

`GATEWAY_CONFIG` 或 `--config` 提供的 JSON 会完全替换预设。多账号示例见 [examples/mixed.config.json](../examples/mixed.config.json)。[Agnes 示例](../examples/agnes.config.json) 使用旧端口 3425，且 `auto` 仅限 Agnes。要让所有符合条件的来源参与自动切换，请省略 `auto` 名单。

## 代理与容器

macOS 桌面端和支持环境代理的命令行会尝试使用系统 HTTPS 代理。SDK 沿用宿主的网络设置。也可以在支持环境代理的 Node 版本启动前设置 HTTPS_PROXY、NODE_USE_ENV_PROXY=1 和 NO_PROXY=127.0.0.1,localhost,::1。Docker 中请持久挂载 /home/node/.tfm 以保留预算。容器内的回环地址指向容器自身。

## 升级多 Key 配置

已有 `server.apiKeyEnvs` 或分组授权的配置需先[补齐产品名单和权益记录](server-plan.md#独立产品-key)。缺少产品配置时拒绝启动，缺少核验记录的模型无法接收产品请求。个人单 Key 用法不变。
