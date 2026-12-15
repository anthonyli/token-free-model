# 模型选择与 HTTP 接口

[返回首页](../README.md) · [配置来源](configuration.md) · [会话与切换](routing-plan.md) · [产品权限](server-plan.md#分组和产品-key)

## 发送请求

默认地址为 `http://127.0.0.1:3426/v1`。在已启用鉴权的网关上，先将网关密钥放入当前终端的 `GATEWAY_API_KEY` 环境变量。产品后端用分配给自己的产品密钥。本机免密时可省略 `Authorization` 请求头。

```sh
curl -i http://127.0.0.1:3426/v1/chat/completions \
  -H "Authorization: Bearer $GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -H "X-TFM-Session-Id: demo-01" \
  -d '{"model":"auto","messages":[{"role":"user","content":"请给这篇文章起一个标题。"}]}'
```

在响应头中查看实际渠道 `X-Gateway-Provider`、模型 `X-Gateway-Model` 和尝试次数 `X-Gateway-Attempts`。模型名经过 URL 编码，例如 `local%2Fdemo-chat` 对应 `local/demo-chat`。

同一段对话复用一个随机会话 ID，每轮都带上需要的历史消息。会话 ID 只帮助网关选择模型，不能用来找回对话。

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

**我的分组**可以从「新建分组」开始，也可以点内置分组行末的文件夹加号图标（悬停显示「复制到我的分组」），改名、增减成员、调整顺序后保存。副本保留复制时的成员和顺序，后续独立维护。内置分组不受影响。已有同名分组保留原调用名，以界面显示的[实际调用名](routing-plan.md#内置分组)为准。

**我的分组按「本组 → 其他自定义分组 → 未分组模型」查找。** 找不到可用模型时，TF 会按需刷新相关渠道的模型目录，在重试次数内尝试符合本次请求要求的免费模型。未分组指没有加入任何自定义分组，内置分组不计入。成功接手的模型可在同一会话中继续使用。

**内置用途分组只找同用途模型。** 例如「编程开发」没有可用模型时，刷新目录后仍只找编程模型。「仅限本地」只查本机。复制到「我的分组」后，副本也可能转到云端。要求只用本机时，请直接用 `auto-local`。

自定义分组保存后立即生效。同一工作目录下的各入口共用 `.tfm/groups.local.json`。由完整 JSON 配置接管时，分组跟随该文件，在桌面只读。服务端可[给产品 Key 设置一个或多个组](server-plan.md#分组和产品-key)。分组决定从哪里开始找，产品的 `models` 决定哪些模型可接收请求。

## 接口列表

聊天还支持 `POST /v1/responses`、`POST /v1/messages` 和流式输出。TF 会把聊天请求转换成 Chat Completions 发给上游，部分协议专属功能无法转换。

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

## 应用接入

- 在 Node.js 后端直接调用 [SDK](../README.md#nodejs-sdk)，可以省去本机 HTTP 请求。
- Next.js 服务端可参考 [PageOn 接入示例](pageon-next.md)，复用现有数据库为多个实例共享预算。
- 部署独立网关时，按[产品权限和预算](server-plan.md)限制每个应用可用的渠道、模型和请求次数。
