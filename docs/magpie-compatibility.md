# Magpie 插件生态兼容计划

2026-12-13 · [TFM 独立服务计划](server-plan.md)的长期要求是**完整支持 Magpie 的插件生态**。以[官方插件接口](https://usemagpie.ai/docs/plugins)、社区登记表和真实插件行为建立兼容清单。新增插件不能只靠维护几个内置渠道来覆盖。

## 两个接入方向

- **TFM 运行 Magpie 生态插件**。Server 和 Desktop 共用插件运行、账号、模型发现及路由逻辑。服务器可以独立运行，依赖本机界面或客户端的功能由对应桌面环境承载。当前仅支持[部分供应商插件](plugins.md)。
- **Magpie 调用 TFM**。现有[配套供应商插件](../plugins/token-free-model-plugin/README.md)把本机 TFM 暴露给 Magpie。保留该方向的目录和推理测试。仅通过 Magpie 转发成功，不能算作 TFM 已独立运行原插件。

## 会话标识

[Magpie 的 `chat.headers` 约定](https://usemagpie.ai/docs/plugins#requests)允许插件用稳定的 `sessionID` 设置上游会话或缓存请求头。[当前适配器](../src/plugin-adapter.js)已经分开传递会话 ID 和请求 ID。配套插件会将 Magpie 提供的会话 ID 或其摘要送到本机 TFM。

[会话路由](routing-plan.md)已接入供应商插件。每个请求保留独立的 `requestID` 追踪尝试。同一产品、对话和插件账号使用稳定且不暴露原始用户信息的会话标识。切换到不同产品或账号时不能沿用其他账号的缓存键、授权或专属状态。没有可靠会话标识时不合并不同请求。

## 覆盖范围

[社区登记表快照 a82d385](https://github.com/magpie-community/plugins/blob/a82d385bb989a1a71703817a398a6a0956d4d7eb/registry.json)有 207 个不同包，按主分类包含 84 个供应商、30 个中间件、40 个 Agent、13 个工具和 40 个页面插件。仅 58 个包名符合[当前的搜索规则](../src/plugin-packages.js)。这是静态名称匹配，实际运行情况还要逐包验证。登记表以外的第三方插件也在目标范围内。

| 能力 | 当前基础 | 要补齐并验收的行为 |
| --- | --- | --- |
| 发现、安装和更新 | npm 搜索部分包名，安装指定版本 | 覆盖社区登记表、非官方 GitHub、npm、目录和单文件。识别多入口、多个供应商、JS/TS、Node/Bun 和版本依赖。升级可回退，已有流能结束 |
| 供应商与账号 | 部分 OpenCode v1，已有 WorkBuddy、WorkBuddy AI、Cline 预设 | 对齐 `config`、`provider.models`、`auth.loader`、`chat.headers` 和 pi 的 `registerProvider`。验证按账号列出模型、登录表单、设备授权、刷新、登出、登录失效和账号隔离 |
| 额度与运行状态 | 读取部分用量窗口，按本地预算和上游错误换源 | 验证 `usage`、`refresh`、`checkin`、`action`、模型负载、并发和定价元数据。未知用量不当作免费。涉及账号操作的功能按用户设置触发 |
| 请求协议 | 网关接收多种协议，插件上游目前走 Chat Completions | 按模型声明支持 Responses、Anthropic Messages、Gemini、原生透传以及对应流式返回。验证工具 ID、图片、取消和错误语义。目录能列出媒体模型不代表能调用 |
| 网关扩展 | 当前主要处理供应商请求 | 支持异步请求钩子、中间件、选路策略、用量事件、本地隐私模型。钩子执行后再次校验模型权限、数据范围和免费条件 |
| 工具与 Agent | 已有显式任务模式 | 支持插件工具经 MCP 暴露、Agent 注册与连接、配置还原。任务执行和纯模型推理分开，发生副作用后不能自动重放 |
| 页面与桌面交互 | 已有 TFM 桌面客户端 | 覆盖插件自定义页面、面板、菜单、卡片动作及宿主通信。无界面服务器明确报告环境要求，不能误报可运行 |

逐包读取声明和实际导出。一个包可能同时提供多种能力，例如 [PowerContext](https://github.com/magpie-community/plugins/blob/a82d385bb989a1a71703817a398a6a0956d4d7eb/packages/powercontext/package.json) 同时有请求钩子和页面。一个入口通过不能代表全包通过。

## 验收顺序

1. 建立版本化清单。每条记录包含包名、精确版本或提交、入口、需要的运行环境、各能力的测试结果及阻塞原因。分别标记未验证、部分通过、通过、需要特定环境和不兼容。
2. 先验证影响[自动切换](routing-plan.md)的场景。两个连续请求的跟踪 ID 不同，插件会话 ID 相同。不同产品即便传入同名会话也不会共享路由。一个插件账号限流后，已获准的备用账号可接手，异常不会影响其他来源。
3. 逐项扩展到其余插件类型。使用原始包和模拟上游验证普通回复、流式回复、刷新、超时、崩溃与恢复。需要真实授权或桌面的场景单独记录，保留复测版本。每次更新登记表列出新增、变化和回归项。
4. 兼容、启用和产品可用分别判断。管理员明确安装和授权。只有合规、费用已核实、能力匹配的纯推理来源可进入产品的 `auto`。任务插件保留显式选择、单并发、不自动换源的限制。阻止 TFM 与 Magpie 相互转发形成调用循环。

现有回归基线见[安装和发现](../test/plugin-packages.test.js)、[插件运行和授权](../test/plugin.test.js)以及[Magpie 调用 TFM](../test/magpie-provider.test.js)。
