# TF 自动切换与上下文

2026-12-15 · [能力清单与开发计划](roadmap.md) · [独立服务与 CLI](server-plan.md)

**默认让一次对话尽量留在上次成功的模型和账号上。** A 额度耗尽，B 成功接手后，A 恢复可以服务新对话。当前对话只要 B 仍合适，就继续用 B。配置 `affinity: "turn"` 时，工具结果优先送回本轮来源，用户下一次发言再按优先级重选。

## 开发顺序

- **已实现**　按配置、任务能力和[当前价格](server-plan.md#服务器和-sdk-如何核价)筛选。云端价格默认每 10 分钟同步，核验结果满 15 分钟失效。发现收费、缺少免费证据或同步失败时立即停用受影响的候选。预算、到期时间和上游拒绝响应也会影响选路。
- **P0 已实现**　首次选路、沿用会话和每次重试都检查产品允许的来源、模型与免费权益。产品预算和上游额度组上限同时生效。产品请求在目录缓存达到 60 秒后还会按需复查。详见[本地验收](server-plan.md#pageon-接入验收)。
- **P1**　读取可核实的账号余额和重置时间，新会话优先使用即将到期的赠额。可用信息不足时沿用配置顺序。补充上下文长度检查和切换原因，保留已经开始输出后不重发的行为。
- **P2**　需要多实例部署时，再把会话绑定和切换状态扩展到进程间共享。

## 接入

产品后端为每段对话生成一个随机标识，多轮复用，换用户或新对话换标识。每次请求仍要发送所需的历史和工具结果。会话标识只用于选路，不能用它或 `previous_response_id` 找回消息。

```http
POST /v1/chat/completions HTTP/1.1
Authorization: Bearer <产品的网关 Key>
X-TFM-Session-Id: 6ec8e3a4-587c-4051-b867-879991ddf389
Content-Type: application/json

{"model":"auto","messages":[{"role":"user","content":"你好"}]}
```

`/v1/responses` 和 `/v1/messages` 也支持该请求头。使用 SDK 时通过第二参数传入，启用产品模式后由后端固定 `productId`，从可信身份生成 `clientId`。不要使用邮箱、API Key 等个人信息或凭据作为会话 ID。

```js
const options = { productId: 'PAGEON', clientId: 'user-42', sessionId: '6ec8e3a4-587c-4051-b867-879991ddf389' };
const result = await gateway.chatCompletions({ model: 'auto', messages }, options);
```

- 会话 ID 为 1 到 256 个可打印 ASCII 字符，不含逗号或空格。HTTP 按已验证的 Key 隔离。本机免密请求共享本机身份。产品应分配用户之间不会重复的会话 ID。
- 同一会话在 `auto` 和 `auto-local` 下分别选路。固定 `服务商/模型ID` 不切换，也不会覆盖原有自动路由。插件收到按产品、会话、来源区分的稳定别名，详见[插件会话标识](magpie-compatibility.md#会话标识)。
- 未提供标识时不猜测会话。网关按原顺序选路，不保存聊天内容。内存中只存会话摘要、成功模型和到期时间。重启清空绑定。多进程部署需要将同一会话的请求交给同一实例。

## 内置分组

网关按来源优先级和模型顺序维护分组。启用或停用渠道、切换目录模式、同步模型后自动重算成员。仅供浏览的来源、未获准免费使用的模型和必须点名的任务插件不会进入内置分组。额度、冷却和并发限制在每次调用时检查。

- `auto` 和 `auto-local` 沿用配置中的 `auto` 名单及顺序，后者只在本地来源中选路。
- `group/chat` 收录对话模型。`group/vision` 还要求支持图片输入。`group/image` 只用于生图接口。
- `group/code` 和 `group/reasoning` 优先依据能力声明。未声明时，使用模型 ID 末段和显示名称中的专用标记，如 Coder、Codex、Reasoner、DeepSeek-R1。未标注的模型可能漏选。可在模型配置中用布尔值 `capabilities.code`、`capabilities.reasoning` 明确指定。
- 五个用途分组只在匹配成员之间重试。没有匹配模型时，桌面显示空组，模型目录隐藏对应用途的调用名。直接请求时会按需刷新目录，仍无匹配模型才返回 503。复制到「我的分组」后，保存的是当时的模型 ID 列表，遵循下方的自定义分组规则。

原有自定义分组优先保留调用名。例如已有 `group/code` 时，内置编程组使用 `group/builtin/code`。原组改名或删除后，`group/code` 指向内置编程组，较长的名称仍然可用。旧配置若有名为 `group` 的真实服务商，网关保留其固定模型 ID。要启用五个用途分组，请先为该服务商改名。

## 组内优先和同类回退

自定义分组 `group/组名` 先按组内顺序尝试，再从其他自定义分组选择，最后才用未加入任何自定义分组的模型。内置分组不计入成员归属。组外每一档按来源优先级排列，重复成员只选一次。跳过只供浏览、缺少所需能力、未启用、预算用尽或冷却中的候选。未知组返回 404。已有 `auto` 名单只影响原来的全局 `auto` 和 `auto-local`。

切到其他分组前，网关先尝试刷新本组相关渠道的模型目录。切到未分组模型前，也会检查其他分组能否恢复。现有候选全部不可用时，再查询允许自动发现模型的其余渠道。内置用途分组仍按用途筛选，`auto-local` 只查本机，指定具体模型时不会自动探查或切换。

探查只读目录，不发送对话。每个渠道 30 秒内最多触发一次按需探查，并发请求共享结果。每个请求累计等待探查最多 1.5 秒，也受请求总时限约束。等待结束后只在仍满足价格和授权要求的候选中选择。刷新失败或价格过期时不会沿用旧价格。后台核验成功后，后续请求可使用新目录。

多轮绑定按调用方、会话、实际组和任务类型区分。组外接手成功后，本次对话继续优先使用它。新会话重新从组内开始。绑定到首组的 Key 使用 `auto` 或明确填写首组名时复用同一绑定。修改组成员或顺序后，下一次请求按新配置选择。

组内外共用同一份发送预算。若希望两次组内失败后仍有机会尝试一次组外模型，可将 `routing.maxTotalAttempts` 设为 3，并确认普通失败上限 `maxAttempts` 也至少为 3。模型请求已经流式输出后不会重发。详见[产品 Key 示例](server-plan.md#分组和产品-key)。

## 配置

自定义 JSON 用顶层 `routing` 对象。使用默认预设时，可在 `.tfm/.env` 设置对应环境变量。两种配置方式选一种。

| JSON 字段 | 环境变量 | 默认值和含义 |
| --- | --- | --- |
| `affinity` | `TFM_AFFINITY` | `session` 沿用上次成功来源。`turn` 在最后一条消息是工具结果时沿用，用户再次发言后按优先级重选。`off` 每次重新选路 |
| `sessionTtlMs` | `TFM_SESSION_TTL_MS` | 3600000，每次成功续期，默认空闲 60 分钟后过期 |
| `maxSessions` | `TFM_MAX_SESSIONS` | 4096，超出时先淘汰最早成功的绑定 |
| `waitMs` | `TFM_ROUTE_WAIT_MS` | 1200，单个请求等待已绑定来源的累计毫秒预算。0 表示不等 |
| `maxTotalAttempts` | `TFM_MAX_TOTAL_ATTEMPTS` | 未设置时，带会话的请求最多实际尝试 2 次，无会话保持原规则。显式设置为 1 到 100 时对两类请求均生效 |

## 什么情况下换源

1. **筛选**。只从宿主允许的免费候选中选。工具定义、历史工具调用及结果、图片和 JSON 输出都会触发能力检查。已知不支持的模型会被跳过，未声明能力的模型仍可能入选。仅本机模式不会自动转云端。有外部副作用的任务插件需要指定完整 ID。
2. **排序**。首次按分组规则、`auto` 列表或来源优先级选择。会话保持生效时优先沿用可用的成功来源。需要换源时，同一档内优先考虑同模型 ID 的独立额度组，未分组模型不会因此排到其他分组之前。不会为了选路额外请求模型生成摘要或并行发送历史。
3. **等待和切换**。已绑定的来源并发暂满、处在短暂冷却中，或返回了明确而很短的 429 `Retry-After`，在等待预算和总时限内短等。对短限流最多原地再发一次。402、明确额度耗尽或者较长限流直接跳过整个 `quotaGroup`。连续耗尽且没有重置提示时延长冷却。已知本地日、月预算耗尽时按配置时区恢复。
4. **保护上下文**。每次上游尝试复用同一份规范化请求，保留消息和工具配对。遇到带签名、加密等供应商专属历史时，需要显式指定原来源。自动路由无法确认并发请求中哪一条生成了这些状态。普通参数错误、策略拒绝和用户取消不换源。流式首个有效事件之后中断只报告错误，不拼接另一模型的回答。
5. **确认成功**。正常完成的文本或完整工具调用才能更新绑定。空回答、截断、拒绝、残缺工具参数、取消和断流不能覆盖上一次成功记录。迟到的旧请求不能覆盖并发的新成功记录。

[产品预算](server-plan.md#预算与用量)按受理的请求计数。[上游预算](../src/quota.js)按每次尝试预扣。跳过冷却或预算已空的候选不消耗发送次数。普通错误仍受 `maxAttempts` 限制，额度拒绝计入 `maxTotalAttempts`。默认两次可能在第三个来源仍可用时返回错误。上限只统计 TF 对上游或插件的调用，第三方插件内部重试及产品再次请求另计。避免多层重复重试。

## 如何验证消耗

假设同一会话有六轮，每轮相隔 60 秒。首选 A 在第 2、4、6 轮返回 429，要求等待 30 秒。B 一直可用。每次都附带相同规则下的完整历史。

| 策略 | 六轮最终回答者 | 上游推理尝试（不含查价） | 回答者变更 |
| --- | --- | ---: | ---: |
| 每轮都从 A 开始 | A → B → A → B → A → B | 9 | 5 |
| 优先用上次成功的来源 | A → B → B → B → B → B | 7 | 1 |

[六轮回归测试](../test/routing-policy.test.js)使用真实网关和模拟上游，缩短冷却时间来复现上表。测试只验证重发和切换次数，不代表真实 token 节省比例。

重复请求会重发输入。切换模型、服务商或账号还可能让上一轮的提示词缓存失效。一次 429 有可能在推理前就被拒绝，同一模型也未必命中缓存。**不能从切换次数推算 token 翻倍。** 保持稳定的系统指令、工具定义和历史前缀，把每轮变化的内容放在后面。参考 [OpenRouter 的提供商选择和提示词缓存](https://openrouter.ai/docs/guides/best-practices/prompt-caching)及[提示词前缀复用原理](https://platform.openai.com/docs/guides/prompt-caching)。

从响应的 `X-Gateway-Attempts` 查看尝试次数，从成功响应的 `X-Gateway-Provider` 和 `X-Gateway-Model` 查看来源。开启 `GATEWAY_LOG_REQUESTS=1` 后，用 `requestID` 关联一次请求的多次尝试。完成事件的 `usage` 只记录上游报告的数字，包括输入、输出、缓存读取和写入。未报告的统计项不能按零计算。

[会话隔离与流式测试](../test/affinity.test.js)和[额度切换测试](../test/rotation.test.js)覆盖绑定、取消、过期和并发。当前没有精确预估所有模型上下文窗口，也没有跨账号搬迁供应商缓存。超长历史由调用方控制，网关不会自行删除消息。`server.keyGroups` 限制可选入口，`server.products` 限制每次发送的渠道和模型。SDK 可共享产品预算、产品并发和上游次数，跨进程会话和汇总报表仍待实现。

## 开源做法的区别

- **Magpie** 将[候选排序和会话保持](https://usemagpie.ai/docs/start#routing)分开。普通组可选择按会话保持，`drain` 则按账号用尽再换。对明确的应急备用，[回切测试](https://github.com/yetone/magpie/blob/36f6f507ae873249e3bde3d482147e6a5dc80e01/internal/gateway/affinity_fallback_test.go#L40-L105)验证同轮工具结果留在备用，下一轮优先恢复主模型。TF 采用这个区分，普通免费池优先保持会话。
- **New API** 可按[亲和规则](https://github.com/QuantumNous/new-api/blob/eb34206a16231ab7ba2ad86c1f9390fd446b0ead/setting/operation_setting/channel_affinity_setting.go#L117-L155)绑定渠道。在规则允许重试、成功后切换开启时，[成功的渠道会写回绑定](https://github.com/QuantumNous/new-api/blob/eb34206a16231ab7ba2ad86c1f9390fd446b0ead/service/channel_affinity.go#L730-L759)。[严格规则](https://github.com/QuantumNous/new-api/blob/eb34206a16231ab7ba2ad86c1f9390fd446b0ead/service/request_policy.go#L168-L184)会限制失败重试。
- [T3 Code](https://github.com/pingdotgg/t3code/blob/main/docs/user/portable-handoffs.md) 和 [Orca](https://github.com/stablyai/orca/blob/v1.4.308/src/main/native-chat/agent-session-wire/operations/structured-agent-session-provider-handoff.ts#L253-L322)处理应用侧的历史和任务交接。首期 TF 由产品提供必要上下文，避免为了路由本身额外调用模型做摘要。
