# TF 免费渠道指南

[AIHOT 免费额度目录](https://aihot.news/free-tokens) 的 [2026 年 12 月 15 日快照](../config/offers.json)收录 **58 条权益**，其中 34 条涉及 API，24 条只能在原产品内使用。同一家平台可能有多项活动，一项活动也可能覆盖多个型号。TF 另有自带渠道，分站独立配置，过期活动会下架，所以页面条数和可调用模型数会不同。

## 从哪里开始

1. 在桌面端打开「免费渠道」，先筛选「可直接配置」。想找零价型号就选「零价或限免」，有账号额度可选「赠额或试用」。「需要插件」请看[插件指南](plugins.md)，「暂不可接入」可通过活动链接查看领取方式。
2. 按要得到的结果选文本、图片、视频、音频或其他。看图回答归入文本，生成图片归入图片，向量和重排归入其他。
3. 在平台控制台核对适用型号、地区、有效期和超额处理，再到 TF 配置渠道。同步后在「模型目录」复制已启用的完整模型 ID。预览条目不能直接调用。

命令行用 `tfm offers` 查看活动，`tfm catalog` 查看候选，`tfm models` 核对当前渠道的可用型号和 `priceStatus` 中的停用原因。使用默认预设时，可运行 `tfm init`，把需要的配置写入工作目录下的 `.tfm/.env`，重启独立网关。

## 为什么配置后仍可能停用

**历史实测成功只说明当时能调用。** TF 在启动时按[渠道价格规则](../config/pricing.json)核验云端模型，常驻运行时默认每 10 分钟同步一次。发现收费、价格冲突或免费证据缺失，立即停用相应型号。同步失败就停用该渠道，旧结果不会继续生效。即使后台同步中断，核验结果满 15 分钟也会失效。

账号有赠额、开通试用、设置本地预算或把型号加入名单，都不能替代当前价格证据。没有价格接口时可按[官网价格页](pricing.md#官网核价)核对指定规则，仍然无法确认时保留配置并暂停调用。插件需由供应商目录明确标记免费，并通过[计费冲突检查](plugins.md#额度与切换)。

## 选择配置方式

| 适用情况 | 配置方法 |
| --- | --- |
| 免上游密钥 | `KILO_FREE=1` 开启 Kilo 同步，候选需符合免费 ID 规则、`isFree: true` 和零价要求。`BILIBILI_FREE=1` 对应翻译专用的 `bilibili/Index-Translate-35B-A3B`，核实官网仍然免费才可使用。TF 网关自身的鉴权仍按原设置执行。 |
| 需要平台授权 | OpenRouter 配置 `OPENROUTER_API_KEY`，候选需符合免费 ID 规则且价格全为零。NVIDIA 评估试用需同时配置 `NVIDIA_API_KEY` 和 `NVIDIA_TRIAL=1`，仅返回型号时仍停用。 |
| [freeSources 内置名单](../src/free-sources.js) | 名单限定候选型号。除免密项外，填写 `前缀_API_KEY` 和 `前缀_TRIAL=1`，例如 `MIMO_API_KEY` 和 `MIMO_TRIAL=1`。Cloudflare 还需填写 `CLOUDFLARE_ACCOUNT_ID`，限 Workers Free 账号。 |
| [accountSources 账号赠额](../src/channel-presets.js) | 百炼、腾讯云 TokenHub、电信星辰、蚂蚁百灵、优刻得星图和 VLM Run 需自己填写赠额覆盖的文本模型，只能指定调用。 |

环境变量前缀取渠道 ID 的大写形式，连字符改为下划线。查看[价格配置](../config/pricing.json)中的 `channels`，标为 `noFeed` 的渠道即使配置完整也会停用。

**免费套餐或赠额**　`cloudflare`、`elevenlabs`、`rime`、`scaledown` 和 `unisound` 还需[核实套餐与剩余额度](pricing.md#确认免费套餐)。在「免费渠道」勾选确认，或运行 `tfm free-key <渠道ID> confirm`。将 `confirm` 改成 `revoke` 可撤销。换密钥或切换 Cloudflare 账号后，请重新确认。核价未通过的型号仍会停用。

例如，先为百炼北京地域的通用 Key 开启「免费额度用完即停」，再把以下占位内容换成实际值。多个型号用英文逗号分隔。

```dotenv
DASHSCOPE_API_KEY=你的密钥
DASHSCOPE_TRIAL=1
DASHSCOPE_MODELS=有剩余赠额的文本模型ID
DASHSCOPE_DAILY=10
```

账号赠额渠道至少设置一项限制，可选 `_DAILY`、`_MONTHLY`、`_TOTAL` 请求次数或带时区的 `_EXPIRES_AT` 截止时间。上例的 10 次是自定的每日请求上限。

## 指定模型调用

把完整的 `渠道ID/模型ID` 填入请求的 `model`，失败时不会转给其他渠道。标为 `directOnly` 的模型只接受指定调用，不参与 `auto`、分组和自动切换。

### Agnes 双站

[国际站](https://www.agnes-ai.com/zh-Hans/docs/pricing)使用 `agnes` 和 `AGNES_API_KEY`，[中国站](https://www.agnes-ai.cn/zh-Hans/docs/pricing)使用 `agnes-cn` 和 `AGNES_CN_API_KEY`。默认预设填入对应密钥即开始同步，可用 `AGNES_TRIAL=0` 或 `AGNES_CN_TRIAL=0` 停用。仅适用默认账号限免，Agent Plan 会消耗积分。两站分别核对以下 **5 个候选型号**。TF 核对官网体验价和账号模型目录。若接口没有返回 `group`，请先核实密钥属于 Free / Default，再在「免费渠道」[确认当前密钥](pricing.md#agnes-免费密钥)。更换密钥后需重新确认。

| 输出 | 型号 | TF 接口 |
| --- | --- | --- |
| 文本 | `agnes-3.0-flash` | `POST /v1/chat/completions` |
| 图片 | `agnes-image-2.5-flash`、`agnes-image-2.1-flash`、`agnes-image-2.0-flash` | `POST /v1/images/generations` |
| 视频 | `agnes-video-2.5-flash` | `POST /v1/videos`，720P、4 至 12 秒，按返回的 `polling_url` 查询进度 |

例如，向 TF 的 `/v1/images/generations` 提交 `{"model":"agnes-cn/agnes-image-2.5-flash","prompt":"雨后的西湖"}`。名单不含 Pro 系列或普通版 Video 2.5。

### ScaleDown 文本处理

配置 `SCALEDOWN_API_KEY` 和 `SCALEDOWN_TRIAL=1`，核对[官方赠额](https://scaledown.ai/pricing/)和本账号余量，确认用完即停后运行 `tfm free-key scaledown confirm`。下列四项均映射到 `POST /v1/chat/completions`，每次处理一个任务，设置 `stream: false`。本版 TF 记录的活动截止时间为北京时间 2026 年 12 月 31 日结束时。

| 完整模型 ID | 请求内容 |
| --- | --- |
| `scaledown/summarize` | 在一条 `user` 消息中放入待摘要的文字。 |
| `scaledown/extract` | 提供原文，设置 `response_format.type` 为 `json_schema`，在 `response_format.json_schema.schema.properties` 中列出要提取的字段。 |
| `scaledown/classify` | 仅发一条 `user` 消息，另传非空的 `questions` 对象。 |
| `scaledown/compress` | 在 `system` 中放上下文，`user` 中放问题。`scaledown.rate` 可填 `auto` 或 0 到 1 的数字。 |

### 语音合成

MiMo、Rime 和 ElevenLabs 通过核价后可用 `POST /v1/audio/speech` 指定型号，例如 `mimo/mimo-v2.5-tts`。Rime 需要手动核实共享赠额，ElevenLabs 每次调用前还会查询剩余字符。只克隆已获授权的声音，并核对免费套餐的用途、署名和音色限制。

**费用与隐私**　TF 目录和本地请求计数无法反映平台实时余额。限免结束、付费回退或自动充值都可能产生费用。要求零支出时，只使用能在平台侧设置超额即停的账号，无法确认就停用。免密请求同样会发送到上游，避免提交敏感内容。
