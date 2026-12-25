# Windows 和 macOS 桌面端与应用接入

[返回首页](../README.md) · [添加渠道](#在桌面端添加免费渠道) · [模型目录](#模型目录) · [请求记录](#请求记录) · [Magpie](#添加到-magpie) · [CC Switch](#接入-cc-switch) · [更新](#更新桌面端)

桌面端可以管理密钥、查看模型和调整分组。要让已有应用使用 TF，先启用一个来源，再到「应用接入」复制地址或导入配置。

## 在 Windows 上运行

Windows 10 / 11 x64 需要 [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)。从 v0.0.7 开始，在 [GitHub Releases](https://github.com/anthonyli/token-free-model/releases) 可选择两种包，均包含 Node.js 和 npm。

- **安装版**　运行 `TFM-X.Y.Z-windows-amd64-setup.exe`，为当前用户安装，之后从开始菜单打开 TF。可在系统的「已安装的应用」中卸载。
- **免安装版**　完整解压 `TFM-X.Y.Z-windows-amd64.zip` 到独立文件夹，双击 `TF.exe`。保留旁边的 `runtime` 和 `gateway` 目录。

两种包默认共用 `%APPDATA%\token-free-model\.tfm`。卸载或删除程序不会清除密钥和用量。共用电脑时请保护好当前用户的配置目录。要让 CLI 或 SDK 使用同一份配置，在 PowerShell 中运行 `$env:TOKEN_FREE_MODEL_HOME = "$env:APPDATA\token-free-model"`。Windows 版没有 Authenticode 签名，请从本仓库下载并用 `Get-FileHash` 与发布页的 `SHA256SUMS` 核对。

从源码打包需要 Go 1.27.3+ 和 Node.js 22.15+。在项目根目录运行 `npm run desktop:windows`，安装包和免安装版生成在 `dist/installers/<版本>/`。详见[构建与发布](releasing.md)。

## 在 Mac 上运行

桌面端最低要求为 **macOS 13.0 Ventura**。在 [GitHub Releases](https://github.com/anthonyli/token-free-model/releases) 下载对应安装包。Apple 芯片（M 系列）下载 `arm64.dmg` 结尾的版本，Intel Mac 下载 `amd64.dmg` 结尾的版本。先安装 Node.js 22.15+ 或 Bun 1.4.5+，打开 DMG，将 TF 拖入「应用程序」。

在 macOS 上安装 Go 1.27.3+ 后，在源码根目录执行 `npm run desktop:build`，再打开 `dist/token-free-model.app`。MyGo 负责桌面窗口，网关复用电脑上的 Node.js 22.15+ 或 Bun 1.4.5+。应用采用临时签名，没有经过 Apple 公证。在项目的 dist 目录中运行时，应用使用项目根目录下的 `.tfm/`。移到其他位置则默认使用 `~/Library/Application Support/token-free-model/.tfm/`。要让 CLI 或 SDK 读取安装版配置，请把 `TOKEN_FREE_MODEL_HOME` 设为 `$HOME/Library/Application Support/token-free-model`。应用不会打包密钥或模型文件。

## 打开桌面端

启动时窗口最大化到当前屏幕的可用区域。点击顶部的网关状态可展开完整 API 地址，点击复制图标即可复制。面板中的「应用接入」可打开接入设置。

点击右上角的盾牌可查看隐私政策。点击旁边的外观图标，可选择「浅色」「深色」和「跟随系统」。首次打开时默认跟随系统，应用会记住上次的选择。

## 在桌面端添加免费渠道

「免费渠道」可按平台、输出类型、免费条件和接入方式筛选。选择「可直接配置」查看 TF 能接入的渠道。需要插件、仅限原产品使用、暂缺接口的活动会标明原因。活动清单随版本更新，也可用 `tfm offers` 离线查看。各平台的适用模型、限制和配置见[免费渠道指南](free-directory.md)。

1. 在「免费渠道」找到 OpenRouter，点「申请 Key」前往[官方密钥页](https://openrouter.ai/settings/keys)。已有密钥可跳过这一步。
2. 回到同一行，点「填入 Key」，粘贴密钥并选择「保存并启用」。网关只同步这个渠道，筛选标为免费且价格为零的模型。点模型数量可以查看清单。
3. 在「应用接入」复制接口地址，应用里的模型名填 `auto`。再接入其他渠道后，遇到额度不足会尝试下一个可用来源。

**Gemini**　新接入时，填入一个符合免费层条件的 Google AI Studio Key 并确认套餐。使用 `auto` 时，单个型号限流或额度耗尽后，TF 可在输出开始前尝试同一渠道的其他合格型号。已保存的模型范围和每日上限会保留，包括只用 Helium、每日 20 次的配置。

Kilo 免 Key，部分模型可能记录输入输出，请只用非敏感内容测试。点击「启用」或「停用」后，当前网关立即生效，重启后沿用上次选择。若在环境中设置了 `KILO_FREE=1` 或 `KILO_FREE=0`，请在原处修改并重启。

**确认免费套餐**　使用 Cloudflare、ElevenLabs、Rime、ScaleDown 或云知声 U Plan 前，请在对应平台核实免费权益、剩余额度和用完即停设置。回到「免费渠道」确认当前密钥的免费套餐，再同步核价。换密钥或切换 Cloudflare 账号后需要重新确认。TF 只能查询部分平台的用量，详见[各渠道的额度检查](pricing.md#确认免费套餐)。

NVIDIA Build 仅供内部测试评估。Agnes 可选择中国站或国际站，分别填写默认账号的试用 Key。硅基流动零价型号与账号代金券分开配置。需要手填模型的赠额渠道还需设置每日请求上限。

「已启用」表示已加入路由，保存时不会发起测试对话。密钥保存在工作目录下的 `.tfm/providers.local.json`，详见[隐私政策](../PRIVACY.md)。要查看、更换或移除桌面保存的密钥，点渠道右侧的「管理」。点击眼睛可查看该渠道的 Key，再次点击或切换窗口会隐藏，留空保存沿用原值。来自 `.tfm/.env`、启动环境变量或自定义配置文件的渠道会标明来源。点击来源可查看对应的配置项，密钥仍在原处管理，修改后重启 TF。在桌面保存或移除某一渠道时，其他渠道、当前端口和在途请求保持不变。配置未变时跳过同步。已单独启动的服务在重启时读取最新配置。

桌面端仅监听回环地址。点击「同步模型」会更新模型列表并核价。默认每 10 分钟同步一次，价格结果最长有效 15 分钟。某个渠道显示「同步失败」或「未连接」时，可以直接点这一行的「重试」，只同步该渠道，无需重新填写 Key。退出应用会关闭它启动的网关。

**旧版升级**　先退出旧网关。若新目录尚不存在，桌面端沿用原来的 `TFM` 或 `Open Free LLM` 配置目录，网关沿用 `.open-free-llm` 数据目录，不复制密钥。原 `TFM_HOME` 和 `OPEN_FREE_LLM_HOME` 也可继续使用，`TOKEN_FREE_MODEL_HOME` 优先。在 Magpie 中添加新版插件后，请将原来使用 `tfm/auto` 的路由改为 `token-free-model/auto`。Docker 用户请先查看[升级说明](../deploy/README.md)。

## 模型目录

桌面「模型目录」默认展示免费和限免型号、已接入的本地模型。账号赠额与试用有单独的列表。按**输出**筛选文本、图片、视频、音频、向量、重排和未分类。输入能力另行显示，例如「可识图」。根据服务商的输入输出字段、任务类型和明确的模型标识分类，信息不足时保留未分类。不同来源可能提供相同模型，计数按来源分别统计。

有本机实测记录时，可按结果筛选已启用模型，查看测试时间、响应耗时和原因。记录保存在 `.tfm/model-checks.local.json`，按渠道、型号和输出类型匹配。打开或同步目录只会读取已有记录，不会发起模型测试或改变路由。历史记录仅反映测试时的账号和网络状态。

可以按厂商、名称或 ID 搜索。点「详情」查看开发方、发布方、接入渠道、上下文窗口、最大输出、工具调用、推理、量化方式和许可证等。字段取自渠道的目录，按模型 ID 推断的厂商会标注来源。没有通过免费筛选的条目不会出现在桌面目录中。未启用的免费候选不参与切换。命令行保留完整目录用于诊断。`tfm catalog` 和 `tfm models` 的 `modelTypes`、`modelDetails` 提供类型和详情。

分组里有哪些模型、什么时候会切到组外，见[路由分组](api.md#路由分组)。

## 请求记录

打开「网关 → 请求记录」，上方按实际模型汇总请求数、成功率、平均耗时和输入、输出 Token 数，下方按发起时间从新到旧列出每次请求。默认显示「今天」。可切换「最近 7 天」「最近 30 天」或「全部」。按本机自然日计算，最近 7 天包括今天和前 6 天，最近 30 天包括今天和前 29 天。明细每页 50 条，模型统计和 Token 合计覆盖所选时段的所有页。

已结束的请求保存在本机 `.tfm/requests.sqlite`，重启后仍可查看。首次使用时会自动导入旧的 `requests.local.json`，成功后移除旧文件。记录没有条数或时间上限，保留至手动清空。

「请求明细」分别显示每次请求的输入和输出 Token 数，「模型统计」同时列出每个模型和全部模型的合计。只汇总已结束请求最后一次尝试中上游报告的数值。流式响应重复上报时，每项取最后一个有效值。未上报的用量和旧记录中缺失的用量显示为「—」，不参与合计。上游明确返回的 0 会正常显示。

点击右上角「清空全部」并确认，可删除所有日期的本机请求记录和对应统计，包括当前筛选范围外的记录。此操作无法撤销，不会中断正在执行的请求。这些请求结束后也不会重新写入记录。之后发起的请求会正常记录。

应用填写的 `auto`、分组或模型名显示在「请求模型」列。「实际模型」显示最后尝试的模型。如果中途自动切换，明细标出尝试次数，整次调用只计一次，耗时包含重试和流式输出。未调用任何模型的失败单列为「未路由」。成功率和平均耗时只统计已结束的请求，取消和流式中断均不计为成功。

## 添加到 Magpie

启动 TF，确认至少有一个可用来源。在桌面端打开 **应用接入 → 添加到 Magpie**，核对后确认导入。进入 Magpie 的 **Agent** 页，在对应应用的模型选择器里搜索 `token-free-model/`。

- 选 `token-free-model/auto`，由 TF 自动调度。
- 选 `token-free-model/group/chat` 等内置分组，或用 `token-free-model/group/分组名` 选择[我的分组](api.md#路由分组)。
- 选 `token-free-model/渠道/模型ID` 固定模型，该模型失败时 TF 不会自动换到其他模型。

**勾选了分组，Agent 里却找不到？** 在模型选择器的「全部」中搜索 `token-free-model`，TF 分组列在这个供应商下。Magpie 的「路由组」区显示它自己创建的组。如果整个 TF 供应商都没出现，请检查是否设成了仅供路由组使用。运行 `magpie provider listed token-free-model yes` 恢复显示，再用 `magpie models claude` 核对 Claude Code 可选的模型。这会保留已勾选的模型和 Agent 的当前选择。

本机免 Key 时，TF 从当前对话目录生成[导入清单](https://usemagpie.ai/docs/zh/import)，优先列出分组。Magpie 0.1.6343 单次最多接收 200 项，含逗号的模型 ID 无法用此链接表示。旧配置只显示 `auto` 时可重新导入并确认清单。需要鉴权时请在 Magpie 中填写网关密钥，再获取和勾选该密钥有权使用的模型。

**接入后自动同步「我的分组」。** 通过桌面端本机免 Key 接入后，在 TF 新建、改名或删除分组，已连接同一地址的 `token-free-model` 供应商会同步更新模型选择器，无需更新插件或重新导入。调换组内成员顺序只影响之后的路由。

Windows 上请确认已注册 `magpie://` 链接，且可从 PATH 运行 `magpie.exe`，以便同步分组。TF 会核对 Magpie 保存的勾选列表，写入未生效时自动重试一次。仍未成功时，分组保存在本机，可在「路由分组」点「重试」。启动 TF 或开启本机免 Key 时，TF 还会补上 Magpie 上次选模型时目录里没有的新分组，保留其他手选模型和当时未勾选的分组。

同步只更新可选列表。若 Agent 正在使用被删除或改名的分组，请在 Agent 页另选有效的调用名。使用 Magpie 动态目录筛选时，TF 请求刷新目录并保留原筛选规则。

也可以使用[配套插件](../plugins/token-free-model-plugin/README.md)，两种方式任选其一。插件只连接本机免 Key 网关。在 Magpie 的 **插件 → 发现** 搜索 **token-free-model**，安装 [anthonyli/token-free-model-plugin](https://github.com/anthonyli/token-free-model-plugin)，在 **已安装 → token-free-model** 选择「连接本机 · 免 Key」。

若发现页暂未刷新，在「添加插件」粘贴 `github:anthonyli/token-free-model-plugin`。也可以使用 Magpie CLI。

```sh
magpie plugin add github:anthonyli/token-free-model-plugin
magpie plugin login token-free-model 1
```

桌面导入链接不会包含真实密钥。远程部署请选择自定义供应商并使用 HTTPS 和网关密钥。

## 接入 CC Switch

在 Mac 上启动 TF 和 CC Switch，确认 TF 处于本机免 Key 模式，有能处理对话的免费模型。每次打开「配置接入」，TF 都会读取 CC Switch 保存的应用顺序和显示设置。没有自定义设置时，按 [CC Switch 4.0.55 的默认顺序](https://github.com/farion1231/cc-switch/blob/v4.0.55/src/config/appSpecs.ts)列出支持的应用。CC Switch 侧栏还可能把检测到已安装的应用排在前面。

1. 打开 TF 的 **应用接入 → CC Switch → 配置接入**，选择应用和分组，例如 Codex 和「编程开发」。
2. 保持「把这一项单独添加到 CC Switch」未勾选，点 **保存并导入**。到 CC Switch 核对并确认导入。OpenCode 等应用默认直接添加 **TF**，已有供应商会保留。Codex 等应用默认不切换，使用前请在 CC Switch 中手动切换到 **TF**。已打开的客户端可能需要重新加载配置。
3. 下次在 TF 的同一位置换成「深度推理」，点 **保存选择**。下一条请求使用新选择，各应用互不影响。TF 里改名会更新选择。删除正在使用的分组后，请在这里另选一个。

首次导入、重新导入和单独导入都使用相同的默认开关。可以在 CC Switch 确认框中修改。TF 会先保存你的选择。若在 CC Switch 取消了导入，可以回到 TF 点 **重新导入 TF**。已有 TF 时无需再导入，[CC Switch 的导入链接](https://github.com/farion1231/cc-switch/blob/v4.0.55/docs/guides/deeplink-site-integration-guide-zh.md)每次都会新增供应商。

**希望直接在 CC Switch 里切换常用分组？** 勾选「把这一项单独添加到 CC Switch」，点 **单独导入**。它会固定使用本次选择的调用名。成员调整仍由 TF 处理。改名或删除后，请在 CC Switch 更新或移除对应项。

| 应用 | 接入注意事项 |
| --- | --- |
| Claude Code | 使用 Messages。此供应商关闭扩展思考和工具搜索，保留普通工具调用。 |
| Claude Desktop | 导入时保持「立即切换」关闭。请按 [CC Switch 本地路由说明](https://github.com/farion1231/cc-switch/blob/v4.0.55/docs/user-manual/zh/2-providers/2.6-claude-desktop.md)启用本地路由并重启 Claude Desktop，使用时保持 CC Switch 运行。 |
| Codex | 使用 HTTP Responses，关闭内置网页搜索。支持普通函数和命名空间内的函数，无法跨协议复用加密推理历史或执行托管工具。 |
| Grok Build | 使用 HTTP Responses，地址已包含 `/v1`。 |
| OpenCode | 确认导入后默认添加到应用配置。跟随 TF 时在 `/models` 中搜索 `tf-ccswitch-opencode`，单独导入时搜索所选模型或分组的调用名。旧版导入的 TF 若还在「可添加」中，点一次「添加」即可，无需重新导入。 |
| OpenClaw、Hermes、Pi、MiniMax Code、Kimi Code、DeepSeek Harness、Oh My Pi、Copilot CLI、ZCode | 使用 OpenAI 兼容的 Chat Completions。确认导入后默认添加到应用配置，再到应用里选择该模型。 |
| Antigravity | 默认不切换当前供应商。使用 OpenAI 兼容协议。导入网关根地址，由应用补全接口路径。 |
| WorkBuddy | 默认添加到应用配置。使用完整的 `/v1/chat/completions` 地址。请避免同时启用模型 ID 相同的配置。 |

**OpenCode 重复执行 Shell 命令时**，通过本机 CC Switch 接入 OpenRouter 的请求会检查最近三轮工具记录。如果连续三轮只执行同一条 Shell 命令，工作目录、超时设置和返回结果也相同，TF 会在下一次转发前停止并提示。重复轮询相同结果也可能触发保护。发送新消息可继续。此检查只读取当前请求携带的历史，不另存命令或输出。

「目标应用」仅列出 CC Switch 接受链接导入且 TF 支持相应协议的应用。Gemini CLI、CodeBuddy CLI 和 Qoder CLI 暂未列入。

跟随选择使用桌面网关专用的模型名，例如 `tf-ccswitch-codex`。保持 TF 运行，保留自动填写的公开占位值 `tf-cc`。需要网关 Key 时，请在 CC Switch 手动填写密钥和已授权的真实调用名，按普通 API 接入。

## 发现和管理插件

打开「插件 → 发现」，按来源和类型筛选 Magpie 社区、第三方 npm 和 GitHub 插件。点 **免费或试用** 后输入 `kiro`，或直接搜 `free kiro`，都能找到资料里提到免费或试用的 Kiro 插件。关键词只在本机匹配，实际权益和费用请在服务商处确认。

「插件管理」列出已安装的插件和卸载后保留的渠道配置。可在「发现」浏览插件，也可点「添加插件」填写 `npm 包名@版本` 或 `github:作者/仓库`。安装前请核对来源、精确版本或完整提交。

**供应商、Agent、页面、工具和中间件都可安装。** TF 当前只能运行兼容的 [OpenCode 供应商插件](https://usemagpie.ai/docs/plugins)，无需安装 Magpie。安装可信的供应商插件后，在「插件管理」检查供应商入口并授权。启用后可在「模型目录」查看符合免费条件的模型，按需加入「路由分组」。

```sh
tfm plugin search workbuddy
tfm plugin search "free kiro"
tfm plugin resolve @magpie-community/opencode-kiro-auth
tfm plugin list
tfm plugin sources
```

[WorkBuddy、Cline 和自定义插件接入说明](plugins.md)包含 Docker 命令、兼容范围、账号预算与安全限制。插件需单独安装，平台的个人权益、试用额度和商业 API 授权可能不同。

## 更新桌面端

**Windows**　在「应用接入 → 软件更新」点「前往 GitHub」，下载对应版本。退出 TF 后，安装版重新运行安装程序，免安装版解压到新文件夹。

### macOS 自动更新

在「应用接入 → 软件更新」查看当前 TF 版本，点「检查更新」可立即查询 GitHub 正式版。检查结果会显示可用版本、暂无更新或检查失败。GitHub 发布列表限流时，TF 会尝试从最新正式版下载当前芯片的更新清单，仍会验证签名、平台和构建号。

TF 在启动时和之后每 30 分钟检查 GitHub 正式版，每 4 秒检查本机打包结果。两者都有新版时使用构建号较高的版本，同号优先本机包。默认在后台下载在线更新，标题栏右侧显示下载进度，准备好后显示「更新并重启」。窄窗口下仅显示圆圈上箭头。点击后校验、安装并重启，正在处理模型请求时需等请求结束。首次从没有更新按钮的旧版升级，请退出旧版并打开新应用。

应用安装更新并重启成功后，会清理本次自动下载的 ZIP。手动下载的 DMG 由你自行保管或删除。在「应用接入」关闭「自动下载更新」后，发现新版本就会显示按钮，点击才下载。启动桌面应用时可通过进程环境变量 `TFM_UPDATES_OFFLINE=1` 仅检查本机构建。此开关独立于模型目录同步。

再次运行 `npm run desktop:build` 会生成本机更新。支持更新的 `dist/token-free-model.app` 正在运行时，构建脚本会保留它，点击「更新并重启」才替换。

维护者请按[构建与发布指南](releasing.md)推送标签、检查双架构安装包并签署 Release 草稿里的 ZIP。客户端会跳过草稿、预发布和缺少匹配附件的版本。单独在本机构建并签署当前架构的更新包，仍可使用 `npm run desktop:release`，产物位于 `dist/releases/<版本>/`。此命令会同时生成本机更新，请勿用它重新打包已有草稿。
