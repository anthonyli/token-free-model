# Magpie 插件生态兼容计划

2026-12-15 · [能力清单与开发计划](roadmap.md) · [独立服务](server-plan.md) · [插件接入](plugins.md)

**TF 独立运行，长期目标是完整支持 Magpie 插件生态。** 以[官方插件接口](https://usemagpie.ai/docs/plugins)、社区登记表和真实插件行为建立兼容清单。优先验证能提供免费模型和可靠额度信息的供应商。

- **P0 已实现**　插件与直连来源遵守相同的产品权限和[免费权益检查](server-plan.md#账号权益核验)。个人与产品都要求插件目录明确标记免费、无计费冲突，发送前再次检查。搜索命中 Free、安装或登录成功、试用赠额及历史实测都不能替代[当前核价](plugins.md#额度与切换)。已用模拟供应商插件验证授权和价格变化，真实账号逐个验收。
- **P1**　逐个验证常用供应商的账号授权、模型、额度、刷新和自动切换。标明插件版本、运行环境和验证方式。
- **P2**　扩展到其他供应商接口、中间件、工具、Agent 和页面。下表保留各类接口的完整验收范围。

## 两个接入方向

- **TF 运行 Magpie 生态插件**。Server 和 Desktop 共用插件运行、账号、模型发现及路由逻辑。TF 直接运行兼容供应商插件。桌面和命令行可以安装及独立授权，服务器无需运行 Magpie。TF 不读取 Magpie 保存的授权，也不通过它转发模型请求。当前仅支持[部分供应商插件](plugins.md)。
- **Magpie 调用 TF**。现有[配套供应商插件](../plugins/token-free-model-plugin/README.md)把本机 TF 暴露给 Magpie。保留该方向的目录和推理测试。仅通过 Magpie 转发成功，不能算作 TF 已独立运行原插件。

## 会话标识

[Magpie 的 `chat.headers` 约定](https://usemagpie.ai/docs/plugins#requests)允许插件用稳定的 `sessionID` 设置上游会话或缓存请求头。[当前适配器](../src/plugin-adapter.js)已经分开传递会话 ID 和请求 ID。配套插件会将 Magpie 提供的会话 ID 或其摘要送到本机 TF。

[会话路由](routing-plan.md)已接入供应商插件。每个请求保留独立的 `requestID` 追踪尝试。同一产品、对话和插件账号使用稳定且不暴露原始用户信息的会话标识。切换到不同产品或账号时不能沿用其他账号的缓存键、授权或专属状态。没有可靠会话标识时不合并不同请求。

## 覆盖范围

[插件目录](../src/plugin-catalog.js)合并[社区登记表](https://github.com/magpie-community/plugins/blob/main/registry.json)、[第三方仓库索引](https://github.com/magpie-community/plugins/blob/dist/tagged.json)和 npm 元数据。桌面端可按来源、类型和 Free 组合搜索。Free 包含试用，账号权益需单独核实。供应商、Agent、页面、工具和中间件均可安装和卸载。当前运行范围限于兼容的供应商插件，仍需逐包验证。

| 能力 | 当前基础 | 要补齐并验收的行为 |
| --- | --- | --- |
| 发现、安装和更新 | 内置目录、在线刷新、本机搜索。按 npm 精确版本或 GitHub 完整提交安装，GitHub 仓库使用独立别名 | 补齐目录和单文件安装。识别多入口、多个供应商、JS/TS、Node/Bun 和版本依赖。升级可回退，已有流能结束 |
| 供应商与账号 | 部分 OpenCode v1，已有 WorkBuddy、WorkBuddy AI、Cline 预设 | 对齐 `config`、`provider.models`、`auth.loader`、`chat.headers` 和 pi 的 `registerProvider`。验证按账号列出模型、登录表单、设备授权、刷新、登出、登录失效和账号隔离 |
| 额度与运行状态 | 读取部分用量窗口，按本地预算和上游错误换源 | 验证 `usage`、`refresh`、`checkin`、`action`、模型负载、并发和定价元数据。未知用量不当作免费。涉及账号操作的功能按用户设置触发 |
| 请求协议 | 网关接收多种协议，插件对话走 Chat Completions，标准兼容供应商支持按能力路由到生图、视频、语音、向量和重排接口 | 按模型声明支持 Responses、Anthropic Messages、Gemini、原生透传以及对应流式返回。验证工具 ID、图片、取消和错误语义。目录能列出媒体模型不代表能调用 |
| 网关扩展 | 当前主要处理供应商请求 | 支持异步请求钩子、中间件、选路策略、用量事件、本地隐私模型。钩子执行后再次校验模型权限、数据范围和免费条件 |
| 工具与 Agent | 已有显式任务模式 | 支持插件工具经 MCP 暴露、Agent 注册与连接、配置还原。任务执行和纯模型推理分开，发生副作用后不能自动重放 |
| 页面与桌面交互 | 已有 TF 桌面客户端 | 覆盖插件自定义页面、面板、菜单、卡片动作及宿主通信。无界面服务器明确报告环境要求，不能误报可运行 |

逐包读取声明和实际导出。一个包可能同时提供多种能力，例如 [PowerContext](https://github.com/magpie-community/plugins/blob/a82d385bb989a1a71703817a398a6a0956d4d7eb/packages/powercontext/package.json) 同时有请求钩子和页面。一个入口通过不能代表全包通过。

## 验收顺序

1. 建立版本化清单。每条记录包含包名、精确版本或提交、入口、需要的运行环境、各能力的测试结果及阻塞原因。分别标记未验证、部分通过、通过、需要特定环境和不兼容。
2. 先验证影响[自动切换](routing-plan.md)的场景。两个连续请求的跟踪 ID 不同，插件会话 ID 相同。不同产品即便传入同名会话也不会共享路由。一个插件账号限流后，已获准的备用账号可接手，异常不会影响其他来源。
3. 逐项扩展到其余插件类型。使用原始包和模拟上游验证普通回复、流式回复、刷新、超时、崩溃与恢复。需要真实授权或桌面的场景单独记录，保留复测版本。每次更新登记表列出新增、变化和回归项。
4. 兼容、启用和产品可用分别判断。管理员明确安装和授权。只有合规、费用已核实、能力匹配的纯推理来源可进入产品的 `auto`。产品模式禁止使用任务插件。个人模式的任务插件保留显式选择、单并发、不自动换源的限制。阻止 TF 与 Magpie 相互转发形成调用循环。

现有回归基线见[安装和发现](../test/plugin-packages.test.js)、[插件运行和授权](../test/plugin.test.js)、[插件管理](../test/plugin-settings.test.js)、[独立运行和多类型路由](../test/plugin-desktop.test.js)以及[Magpie 调用 TF](../test/magpie-provider.test.js)。
