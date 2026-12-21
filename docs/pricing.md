# 官方价格同步与自动停用

桌面、CLI、HTTP 服务和 SDK 共用一套核价逻辑。网关在启动、手动同步时检查价格，运行期间默认每 10 分钟复查一次。检查会读取模型目录、官网价格、插件提供的账号信息或支持的用量接口，不发起生成请求。

## 查看停用原因

在「免费渠道」展开对应渠道的核价说明，或在「模型目录」查看已停用的型号。命令行执行 `tfm models` 或 `tfm catalog`，查看对应渠道的 `priceStatus`。支持额度检查的渠道还会提供 `freeQuota`。

- `checkedAt` 与 `expiresAt` 是该轮价格核验的时间和失效时间，单位为 Unix 毫秒。没有完成核验时可能没有时间戳。
- `reason` 说明整个渠道无法核价的原因。`disabled` 按型号列出 ID、输出类型和原因。模型下架后，在当前网关进程中保留原有型号以便追查。
- 上游标记收费、价格字段矛盾、缺少必要证据、活动到期或刷新失败时立即停用。休眠、定时器延迟等导致结果超过 15 分钟时，也会拒绝新的请求。重新确认免费后恢复，仍需通过账号、预算、权限和任务类型检查。
- 指定型号、自动路由、分组、会话重用、媒体请求都执行检查。保存的密钥和分组仍保留。已经发给上游的请求无法撤回。
- 目录里的未接入预览、活动说明、历史实测不能作为免费证明。产品网关还会单独执行权益检查，并在目录超过 60 秒时按需重新核验。

## 官网核价

桌面端默认在公开预览中同步八个渠道，三个按具体型号核价，另五个还需[确认免费套餐](#确认免费套餐)。设置 `PUBLIC_CATALOG=0` 后只查已接入的渠道。公开网页请求使用 HTTPS，不发送账号密钥、Cookie 或对话，不跟随重定向。动态文档只读取同站点指定的资源文本，不执行脚本。网页无法读取、关键价格缺失、限免失效或计费条款冲突时，TF 停用相应型号。恢复时仍需满足账号条件。

| 渠道 | 核对内容 |
| --- | --- |
| [哔哩哔哩](https://github.com/bilibili/Index-Translate/blob/main/README_zh.md) | 官方仓库声明的免密翻译接口、完整型号及地址。只允许指定调用 |
| [MOSS](https://platform.moss.cn/docs/models/moss-vl-1.0) | 指定接口、稳定型号及 0 积分限免说明 |
| [Dots](https://dots.ai/platform/docs) | 预览版型号、接口、标价、当前体验说明及收费公告 |

## 确认免费套餐

**Gemini Helium** 在配置 Key 后才查询 [Google 价格表](https://aistudio.google.com/docs/pricing#gemini-helium)。TF 对照 Helium 标准接口的免费档输入和输出两项，并检查官方模型目录。只接受未开通结算的免费项目，需在桌面端勾选确认或执行 `tfm free-key gemini confirm`。参见[自动切换说明](configuration.md#gemini-helium-自动切换)。

另外五个渠道的官网只说明免费套餐或赠额。先在服务商控制台检查当前账号和密钥，确认额度足够、用完即停、不会转入付费。无法确认时请保持停用。**确认后仍须通过官网核价，TF 禁止付费回退。**

| 渠道 ID | 确认前要检查的条件 |
| --- | --- |
| [`cloudflare`](https://developers.cloudflare.com/workers-ai/platform/pricing/) | 账户 ID 和令牌对应同一 Workers Free 账号，使用免费档支持的型号，当日额度充足 |
| [`elevenlabs`](https://elevenlabs.io/pricing/api) | Free 账号有可用字符和免费音色，无付费余额，未开启[按量付费或自动充值](https://elevenlabs.io/docs/overview/administration/pay-as-you-go) |
| [`rime`](https://www.rime.ai/pricing) | 未绑卡的 Free 账号，本月共享赠额充足 |
| [`scaledown`](https://scaledown.ai/pricing/) | 账号仍有赠额，无付费余额，未开通付费或自动充值 |
| [`unisound`](https://maas.unisound.com/docs/token-plan/quickstart) | 已领取 U Plan Free，使用套餐专属密钥。U2-RadiMed 的[独立额度](https://maas.unisound.com/docs/token-plan/overview)需另外核实 |

**桌面操作**　在「免费渠道」选择渠道，打开「确认免费套餐」或「管理」，勾选对应条件后保存。要撤销时打开「管理确认」或「管理」，取消勾选并保存。更换密钥或切换 Cloudflare 账户 ID 后，旧确认失效。套餐、绑卡或扣费设置改变时，请主动撤销确认。

**命令行**　使用默认工作区，先配置渠道，再运行 `tfm free-key <渠道ID> <confirm|revoke>`。例如核实后用 `tfm free-key rime confirm`，要撤销用 `tfm free-key rime revoke`。命令行操作后重启独立网关。桌面内的操作即时生效。确认保存在 `.tfm/free-keys.local.json`，自定义网关配置不继承本机确认。

### 额度查询与恢复

- **ElevenLabs** 在定时同步及每次语音调用前后读取[官方订阅信息](https://elevenlabs.io/docs/api-reference/user/subscription/get)，核实套餐和剩余字符。查询失败或额度不足时拒绝调用，重新查证可用后才恢复。
- **Cloudflare** 尝试读取该账户当日的 Neurons 用量。需有[账户分析读取权限](https://developers.cloudflare.com/analytics/graphql-api/getting-started/authentication/api-token-auth/)。数据可能[抽样](https://developers.cloudflare.com/analytics/graphql-api/sampling/)或延迟，余量仅供参考。查不到用量时依赖已确认的 Workers Free 硬性上限。收到[错误码 `3036`](https://developers.cloudflare.com/workers-ai/platform/errors/) 后暂停该账号，次日 UTC 00:00（北京时间 08:00）起重新核验。
- **Rime、ScaleDown、云知声** 缺少能用现有密钥核实免费余额的公开接口。收到明确的额度耗尽错误后，原确认失效。待免费额度恢复，核实后重新确认。普通限流只触发冷却，不视为额度耗尽。

## Agnes 免费密钥

TF 分别读取[国际站](https://wiki.agnes-ai.com/en/docs/pricing)和[中国站](https://wiki.agnes-ai.cn/zh-Hans/docs/pricing)的官方体验价，核对每个 Flash 型号的全部计费项，并与对应站点的模型目录取交集。限免仅适用于默认用户。使用 Agent Plan 会消耗积分。

如果接口没有提供密钥分组，请先在对应站点控制台核实当前密钥属于 Free / Default。在「免费渠道」选择 Agnes 站点，打开「确认免费密钥」或「管理」，勾选确认后保存。取消勾选可撤销。确认只补充缺失的分组信息，不会覆盖收费标记、非免费组、下架或官网核价失败。

命令行遵循[同一确认流程](#确认免费套餐)。国际站运行 `tfm free-key agnes confirm`，撤销用 `tfm free-key agnes revoke`。中国站将 `agnes` 换成 `agnes-cn`。换密钥后需重新确认，两站的确认相互独立。

## 配置位置

| 文件 | 用途 |
| --- | --- |
| [providers.json](../config/providers.json) | 渠道 API 根地址、站点、候选模型、套餐确认文案、输入输出类型、限免截止时间、适配器和本机目录路径 |
| [pricing.json](../config/pricing.json) | 同步间隔、价格有效期、每个渠道的目录路径、价格证明、免费 ID 和账号条件 |
| [official-pages.json](../config/official-pages.json) | 八个渠道的官方来源、核价条款、冲突提示、额度查询路径、套餐限制和停用错误码 |
| [agnes-prices.json](../config/agnes-prices.json) | Agnes 两站的价格页面、账号条件、各类计费项目与限免文案 |
| [offers.json](../config/offers.json) | 活动快照、说明链接、暂不支持的任务和原因。活动页只用于展示 |

**本机修改**　把完整的 `config/pricing.json` 复制到当前工作目录的 `.tfm/pricing.json`，修改后重启网关。自定义网关 JSON 或传给 SDK 的配置对象也可直接提供完整的 `pricing` 字段。优先级依次为配置对象中的 `pricing`、环境变量 `TFM_PRICING_FILE` 指向的文件、工作目录中的 `.tfm/pricing.json`、内置文件。显式文件不存在或格式错误时启动失败。旧设置 `refreshIntervalMs` 只能缩短同步间隔，写 0 时仍执行核价。

**Docker Compose**　可将完整规则放在宿主机 `.tfm/config/pricing.json`，在 `.env` 指定 `TFM_PRICING_FILE=/etc/tfm/pricing.json` 并重新创建服务。

**内置地址**　修改仓库的 JSON 后，源码运行的服务重启即可读取。桌面应用和容器需要重新构建。工作目录的价格配置只接受同一 API 根地址下的相对路径，不允许写入第三方域名、凭据、查询参数、路径穿越或重定向。更换内置域名时，应核对密钥所属站点。配置文件不应包含密钥。

## 调整一条规则

例如某个供应商在其 API 根地址下提供 `public/rates`，把以下对象作为 `profiles` 的一项，再将 `channels` 中该渠道的值设为新规则名。

```json
{
  "source": "catalog",
  "path": "public/rates",
  "evidence": "zero",
  "flag": "isFree",
  "suffix": ":free",
  "aliases": ["router/free"]
}
```

这条示例会读取同站点的模型价格目录，要求返回 `data` 数组，每行有 `id`，免费标记为布尔值 `true`，ID 以 `:free` 结尾或在别名清单内。还需满足 `pricing.prompt`、`pricing.completion` 及所有其他计费项均为零。

- `evidence: "zeroOrFree"` 还允许目录未返回 `pricing` 但明确声明免费的型号。若有不完整的 `pricing`、额外收费或同名记录冲突，一律停用。单凭 `free: true` 的本地配置无法放行。
- `source: "page"` 使用内置渠道对应的公开页规则。仅允许已校验接口和型号的渠道使用，不能通过改名套用其他站点的价格。
- `evidence: "agnesPage"` 要求通过官网试用价核验、目录核验和账号核验。若旧工作区使用了自定义价格文件，需要按当前 `pricing.json` 更新对应规则。
- `accountField` 和 `accounts` 可要求账号组凭据，检查目录根对象和对应型号中该字段的所有返回值。Agnes 两站都要求免费账号组与型号的免费证据。
- `source: "plugin"` 从已安装的插件读取授权账号的目录，要求指定的免费字段成立且没有计费冲突。老配置的 `useAllowance` 不能跳过检查。
- `source: "unavailable"` 用于暂时没有可核验定价接口的渠道。不请求猜测的接口，按 `reason` 停用。将来有兼容的目录可改绑规则，其他响应格式需先适配解析器。
- `intervalMs` 允许 1 秒至 1 小时，`maxAgeMs` 必须比同步间隔长且不超过 24 小时。避免将间隔设得短于一次正常请求耗时。
- 明确指定为 `local`、`ollama`、`lmstudio` 的本机推理服务不查询云端价格。它们只允许回环地址，仍排除明确的远端或收费标记。普通 OpenAI 兼容代理即使运行在本机也要核价。

**计费边界**　两次查询之间可能有其他应用消耗额度，服务商也可能临时调价。TF 无法保证账单始终为零。请在平台侧关闭自动扣费和付费回退，确认用完即停。
