# 发现、安装和接入插件

第三方插件可以执行代码，可能处理授权信息和对话。安装前请阅读[网关隐私政策](../PRIVACY.md)及插件自身说明。若要从 Magpie 调用本机网关，请看[配套插件说明](../plugins/token-free-model-plugin/README.md)。

## TF 独立运行

TF 不依赖 Magpie 软件，也不读取其账号和已装插件。「添加到 Magpie」只用于让 Magpie 调用 TF。安装需要 npm，Windows 桌面安装包和免安装版已内置。供应商、Agent、页面、工具和中间件都可以安装和卸载，目前只有兼容的供应商插件能在 TF 中运行。每个来源使用独立的子进程和授权。

### 桌面端

1. 打开「插件 → 发现」。可按来源（Magpie 社区、第三方 npm、GitHub）和类型筛选。点 **免费或试用** 后输入 `kiro`，或直接搜 `免费 kiro`。名称、简介、作者和标签都能搜索，忽略大小写，空格分开的词需全部命中。点击插件名可展开完整说明、包名和原始关键词。品牌图标表示插件面向的服务，不能证明发布者身份。功能标签根据目录说明提取，安装前请核对来源和实际支持的功能。
2. 选择可信插件，核对 npm 版本或 GitHub 仓库和提交后确认安装。也可点「添加插件」输入 `包名@版本` 或 `github:作者/仓库`。
3. 「插件管理」列出已安装的插件和卸载后保留的配置。WorkBuddy 和 WorkBuddy AI 共用一个包，分别授权。其他可信供应商插件可点「查看供应商」加载并检查入口，这一步会运行插件代码。
4. 选择「接入」，按插件提供的方式授权。支持本机登录的插件可直接使用已登录的客户端，也可以选择浏览器 OAuth。需要手填密钥时再输入 API Key。仅对明确支持免登录的插件选择匿名访问。授权完成后，TF 只同步这个渠道。
5. 在「模型目录」按渠道查看免费模型，按需要加入「路由分组」。停用后保留配置和授权。要清除已有 Key 和登录信息，请在插件管理中先退出授权，再删除配置。卸载前先停用该包的所有来源。

**Free 包含限时试用。** 名称、简介、标签或试用说明中出现 `free`、免费、`trial`、试用或限时体验即可命中。筛选不会查询账号权益，也不会改变模型的计费判断。例如，[AWS Quick 套餐说明](https://docs.aws.amazon.com/quick/latest/userguide/standalone-plans.html)写明，在 aws.com/quick 创建的新个人账号可试用 Plus 30 天，官方 API 访问仅对企业账号开放。找到相关插件不能保证可以免费调用。

### WorkBuddy 登录

在「插件管理」选择 WorkBuddy（国内版）或 WorkBuddy AI（国际版），点「接入 → 授权并启用」。默认使用浏览器 OAuth，完成登录后 TF 会自动启用该渠道。已有授权可继续使用，需要密钥登录时可在「授权方式」里选择 API Key。

WorkBuddy 5.6 起加密了桌面端的登录状态，`@magpie-community/opencode-workbuddy-auth@0.2.70` 无法直接复用。即使客户端已经登录，首次接入 TF 仍需在浏览器中确认。

### Amazon Quick 登录

在 AWS Quick 桌面端登录后，打开「插件管理 → Amazon Quick → 查看供应商 → 加载插件」，点「接入」。默认选择「使用本机 AWS Quick 登录」。点「授权并启用」时，TF 才调用第三方插件提供的本机登录方法，无需填写 API Key。若插件无法使用当前登录，点「切换到浏览器 OAuth」，再点「授权并启用」。也可以选择「复制登录地址」，在指定浏览器中完成登录。不要分享登录链接和回调地址。

`magpie-aws-quick@0.1.21` 返回 fast、balanced、smart 和 advanced 四种模式，均未声明 `free: true`。登录成功后可能显示「已授权，暂无可用免费模型」。这时无需重复登录，TF 不会自动使用这些模式消耗账号额度。

### 命令行搜索和安装

```sh
node bin/server.js plugin search "free kiro"
node bin/server.js plugin resolve @magpie-community/opencode-kiro-auth
node bin/server.js plugin list
```

`resolve` 只查询来源和版本。核对结果后，把返回的 `spec` 交给 `plugin install`。npm 包需要精确版本，如 `1.2.3` 或 `1.2.3-beta.1`。GitHub 插件用 `plugin resolve github:作者/仓库` 查询提交，再用 `plugin install github:作者/仓库#完整提交哈希` 安装。请将示例中的作者、仓库和 40 位提交哈希替换为实际值。

GitHub 插件有独立的 `@tfm-github/` 别名。后续执行 `inspect`、`add` 或 `remove` 时，使用 `plugin list` 返回的 `name`。原包名见 `originalName`，仓库和提交见 `spec`。

### 命令行独立授权

例如，使用可信的 WorkBuddy 版本，在当前工作目录创建一个默认停用的渠道。下例需要在能完成浏览器回调的机器上运行。

```sh
node bin/server.js plugin install @magpie-community/opencode-workbuddy-auth@0.2.70
node bin/server.js plugin inspect @magpie-community/opencode-workbuddy-auth
node bin/server.js plugin add @magpie-community/opencode-workbuddy-auth workbuddy
node bin/server.js plugin login workbuddy 0
node bin/server.js plugin enable workbuddy
node bin/server.js plugin sources
node bin/server.js models
```

`add` 会加载插件并返回来源 ID。预设保留原 ID，其他供应商用 `plugin-供应商ID`。`login` 使用 `inspect` 中无需额外表单的 OAuth 或 `type: "api", keyless: true` 方法序号。后者由插件直接完成授权。只支持 API Key 的预设，可直接采用下表的环境变量配置，无需 `add`。服务器端使用该机器自己的授权。更改配置后重启原来已运行的独立服务。

同一工作目录下，CLI、服务、桌面和未传自定义配置的 SDK 共用 `.tfm/plugins.local.json`。其中手动填写的 Key 以明文保存，文件权限为 0600。`plugin disable 来源ID` 停用并保留本地授权，`plugin logout 来源ID` 会清除托管来源的本地登录信息和已保存的 Key。环境变量中的同渠道预设优先。使用完整网关配置时，改在对应配置文件中管理来源。

## Docker 接入 WorkBuddy

先按[部署说明](../deploy/README.md)启动一次。以下命令都在项目根目录运行。

```sh
docker compose run --rm --no-deps gateway node bin/server.js plugin search workbuddy
docker compose run --rm --no-deps gateway node bin/server.js plugin install @magpie-community/opencode-workbuddy-auth@0.2.70
docker compose run --rm --no-deps gateway node bin/server.js plugin inspect @magpie-community/opencode-workbuddy-auth
```

在服务器的 `.env` 中添加 `WORKBUDDY_PLUGIN=1`，用 `WORKBUDDY_API_KEY` 配置平台授权的 Key。然后执行 `sh deploy/up.sh`。用以下命令检查当前账号可用的模型。

```sh
docker compose exec -T gateway node bin/server.js --models
```

`enabledModels` 列出可对话模型，`mediaModels` 列出可用于其他接口的模型。若为空，先看 `priceStatus` 的停用原因和 `refreshError`，再检查平台套餐以及插件能否读取该账号的免费标记。插件的 `inspect` 只描述接口与静态目录，不验证账号权益。

| 来源 | 指定版本安装的 npm 包 | 开关 | 来源密钥 |
| --- | --- | --- | --- |
| [WorkBuddy](https://github.com/magpie-community/plugins/tree/main/packages/workbuddy) | `@magpie-community/opencode-workbuddy-auth@0.2.70` | `WORKBUDDY_PLUGIN=1` | `WORKBUDDY_API_KEY` |
| WorkBuddy AI | 同上，安装一次 | `WORKBUDDY_AI_PLUGIN=1` | `WORKBUDDY_AI_API_KEY` |
| [Cline](https://github.com/magpie-community/plugins/tree/main/packages/cline) | `@magpie-community/opencode-cline-auth@0.1.18` | `CLINE_PLUGIN=1` | `CLINE_API_KEY` |

三个预设的真实插件包已用模拟上游验证目录、普通和流式聊天。账号实际权限、价格和网络可达性需在使用时核实。使用预设时，保留已有普通来源的环境变量，留空 `GATEWAY_CONFIG`。

## 本地或原生 Node 服务器

在源码或解压目录使用 Node.js 22.15+ 和 npm。下列命令默认读取 `.tfm/.env`，旧目录仍兼容 `.env`。在 Docker 下，把 `npm run plugin --` 换成 `docker compose run --rm --no-deps gateway node bin/server.js plugin`。

```sh
npm run plugin -- search cline
npm run plugin -- install @magpie-community/opencode-cline-auth@0.1.18
npm run plugin -- list
npm run plugin -- inspect @magpie-community/opencode-cline-auth
```

按表格启用来源后执行 `npm run models`，再用 `npm start` 启动服务。更换插件版本后重启服务。卸载用 `npm run plugin -- remove @magpie-community/opencode-cline-auth`，会保留本地授权。

### 使用独立登录

未配置来源密钥时，可以先启用开关，再用 `plugin inspect` 查看该插件的登录方式。无额外表单的浏览器回调或手动输入授权码流程可用 `login`。下例的 `0` 是 WorkBuddy 该版本的浏览器登录序号。服务器上的本地浏览器回调可能无法从个人电脑访问，远程部署优先用 API Key。

```sh
npm run plugin -- login workbuddy 0
npm run plugin -- usage workbuddy
npm run plugin -- logout workbuddy
```

按需分别执行。授权变化后重启服务。`usage` 依赖插件提供用量接口。登出清除本地保存的该来源授权，环境变量密钥需单独删除，平台授权需在平台撤销。无需导出个人电脑的登录信息。

### 额度与切换

**个人和产品都要核价。** TF 强制开启插件的 `free_only`，只允许支持相应接口、明确声明免费且没有计费冲突的模型。启用 `server.products` 后，渠道和模型还必须在产品名单内，并具备[账号权益记录](server-plan.md#账号权益核验)。任务插件只允许个人模式点名调用。

- [插件价格规则](../config/pricing.json)默认要求 `free: true`。配置指定的标记必须是布尔值 `true`，字符串、零价数字、登录成功或历史实测成功都不能替代该标记。只要另有收费标记、非零费用或相互矛盾的价格信息，TF 就会停用该型号。
- 启动时同步插件目录，常驻运行时默认每 10 分钟同步。目录异常时立即停用，核验结果满 15 分钟失效。请求发出前，TF 在插件的异步请求头钩子执行后再次检查免费标记、价格及有效期。
- 例如 `WORKBUDDY_DAILY=10` 可额外限制每天的请求尝试数。默认按 UTC 重置。其他来源替换为表格中的变量前缀即可。
- 旧配置中的 `plugin.useAllowance` 或 `WORKBUDDY_USE_ALLOWANCE=1` 不能放行收费或价格未知的模型。保留此开关时，仍需填写 `WORKBUDDY_MODELS`（逗号分隔的模型 ID）和 `WORKBUDDY_DAILY`、`_MONTHLY` 或 `_TOTAL` 中至少一项次数上限。请在平台侧设置超额即停。
- 网关按本地预算和上游拒绝响应切换。收到 429、402 或可识别的额度不足响应时，`auto` 会跳过同一额度组。流式输出开始后不会重复发送当前请求。所有来源耗尽时返回错误。

## 其他插件与兼容范围

TF 内置 [Magpie 社区登记表](https://github.com/magpie-community/plugins/blob/main/registry.json)和 [GitHub 第三方插件索引](https://github.com/magpie-community/plugins/blob/dist/tagged.json)的目录信息。「发现」和 `plugin search` 会联网刷新这两份索引并补充 npm 元数据，网络不可用时仍可搜索内置目录。关键词在本机匹配。第三方索引中的仓库由作者自行打标签，安装前请检查代码、兼容性和许可。

[自定义来源配置](../examples/workbuddy.config.json)展示 WorkBuddy 与 OpenRouter 组合，需要两个 Key。用 `--config` 或 `GATEWAY_CONFIG` 指向自定义 JSON 时会替换整套预设。为同一账号的多个来源设置相同的 `quotaGroup`。

- 当前支持 [OpenCode 1.x 供应商插件](https://usemagpie.ai/docs/plugins)的部分接口，包括 `config`、`provider.models`、`auth.loader`、`chat.headers`、常用 OAuth 和用量钩子。对话走 Chat Completions。标准 OpenAI 兼容供应商还可根据模型能力使用生图、语音合成、视频、向量和重排接口。实际可用性取决于插件的请求适配及上游对这些接口的支持。双入口包优先使用 v1 的 `main`。
- `plugin.package` 使用安装后的包名，`provider`、`export` 从 `inspect` 输出选取。按插件需要设置 `settings`。仅在明确支持匿名调用时设置 `anonymous: true`。本机装有 Bun 可为特定插件指定 `runtime: "bun"`。默认 Docker 镜像仅带 Node。
- 纯推理使用 `mode: "chat"`。可能执行外部任务的兼容插件必须用 `mode: "task"`，仅允许显式指定完整的 `来源ID/模型ID`，单并发且不自动切换。任务模式不会为 Linux 服务器提供桌面环境。
- 暂不支持仅提供 OpenCode 2.x 接口的包、pi 扩展、Magpie 的完整插件界面或远程操作桌面应用。[豆包工作](https://github.com/magpie-community/plugins/tree/main/packages/doubao-work)没有在本项目完成无界面服务器验证。

服务器上需要豆包模型时，使用[火山方舟接口](https://docs.volcengine.com/docs/ark/compatible-with-openai-sdk?lang=zh)。在平台确认目标模型已启用[安心体验模式](https://docs.volcengine.com/docs/ark/free-tokens-only-mode?lang=zh)，再配置 `ARK_TRIAL=1`、`ARK_API_KEY`、`ARK_MODELS` 和 `ARK_DAILY`。官方目录还需提供免费证据，只有平台赠额时 TF 仍会停用。平台 Key 与豆包客户端登录分开管理。

**安全边界**　插件由本机桌面端或命令行管理，模型服务不开放插件管理 API。安装禁用 npm 生命周期脚本，`inspect` 和使用插件会运行第三方代码。每个来源使用独立进程，默认工作目录为 `.tfm/plugins/accounts/来源ID`。授权文件按账号保存，权限为 600，未加密。子进程不会继承网关和其他来源的密钥环境变量，但能访问运行账号有权限读取的文件和网络。只运行可信版本，隔离不同信任级别的服务，保护数据卷和备份。
