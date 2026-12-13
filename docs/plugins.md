# 接入社区供应商插件

第三方插件可以执行代码，可能处理授权信息和对话。安装前请阅读[网关隐私政策](../PRIVACY.md)及插件自身说明。若要从 Magpie 调用本机网关，请看[配套插件说明](../plugins/token-free-model-plugin/README.md)。

服务器只运行 TFM。社区插件从 npm 单独安装，使用你为该来源配置的账号。产品后端始终连接同一个网关，模型选 `auto`，不需要随来源变化修改代码。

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

`enabledModels` 才是允许请求的模型。若为空，请检查 `refreshError`、平台套餐以及插件能否读取该账号的免费标记。插件的 `inspect` 只描述接口与静态目录，不验证账号权益。

| 来源 | 指定版本安装的 npm 包 | 开关 | 来源密钥 |
| --- | --- | --- | --- |
| [WorkBuddy](https://github.com/magpie-community/plugins/tree/main/packages/workbuddy) | `@magpie-community/opencode-workbuddy-auth@0.2.70` | `WORKBUDDY_PLUGIN=1` | `WORKBUDDY_API_KEY` |
| WorkBuddy AI | 同上，安装一次 | `WORKBUDDY_AI_PLUGIN=1` | `WORKBUDDY_AI_API_KEY` |
| [Cline](https://github.com/magpie-community/plugins/tree/main/packages/cline) | `@magpie-community/opencode-cline-auth@0.1.18` | `CLINE_PLUGIN=1` | `CLINE_API_KEY` |

三个预设的真实插件包已用模拟上游验证目录、普通和流式聊天。账号实际权限、价格和网络可达性需在使用时核实。使用预设时，保留已有普通来源的环境变量，留空 `GATEWAY_CONFIG`。

## 本地或原生 Node 服务器

在源码或解压目录使用 Node.js 22.15+ 和 npm。下列命令从本目录读取 `.env`。在 Docker 下，把 `npm run plugin --` 换成 `docker compose run --rm --no-deps gateway node bin/server.js plugin`。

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

- 默认开启 `free_only`，只允许明确标记 `free: true`、没有非零费率或费用的聊天模型。价格缺失、价格为零、已登录都无法单独证明免费。
- 例如 `WORKBUDDY_DAILY=10` 可额外限制每天的请求尝试数。默认按 UTC 重置。其他来源替换为表格中的变量前缀即可。
- 若平台确认有可用赠送额度，允许手动启用 `WORKBUDDY_USE_ALLOWANCE=1`。必须同时指定 `WORKBUDDY_MODELS` 为逗号分隔的模型 ID 和 `WORKBUDDY_DAILY`、`_MONTHLY` 或 `_TOTAL` 中至少一个请求次数上限。这会放开名单内的收费或价格未知模型，可能产生费用。请先在平台设置硬性消费上限。
- 网关按本地预算和上游拒绝响应切换。收到 429、402 或可识别的额度不足响应时，`auto` 会跳过同一额度组。流式输出开始后不会重复发送当前请求。所有来源耗尽时返回错误。

## 其他插件与兼容范围

`plugin search` 按需读取 npm 搜索结果，筛选 `@magpie-community/opencode-*-auth` 正式版候选。结果取决于 npm 索引，不代表已验证兼容或允许商业使用。也可手动安装其他可信 OpenCode 插件，安装命令只接受精确的三段数字版本。

[自定义来源配置](../examples/workbuddy.config.json)展示 WorkBuddy 与 OpenRouter 组合，需要两个 Key。用 `--config` 或 `GATEWAY_CONFIG` 指向自定义 JSON 时会替换整套预设。为同一账号的多个来源设置相同的 `quotaGroup`。

- 当前支持 [OpenCode 1.x 供应商插件](https://usemagpie.ai/docs/plugins)的部分接口，包括 `config`、`provider.models`、`auth.loader`、`chat.headers`、常用 OAuth 和用量钩子。上游仅支持 Chat Completions 形态。双入口包优先使用 v1 的 `main`。
- `plugin.package` 使用安装后的包名，`provider`、`export` 从 `inspect` 输出选取。按插件需要设置 `settings`。仅在明确支持匿名调用时设置 `anonymous: true`。本机装有 Bun 可为特定插件指定 `runtime: "bun"`。默认 Docker 镜像仅带 Node。
- 纯推理使用 `mode: "chat"`。可能执行外部任务的兼容插件必须用 `mode: "task"`，仅允许显式指定完整的 `来源ID/模型ID`，单并发且不自动切换。任务模式不会为 Linux 服务器提供桌面环境。
- 暂不支持仅提供 OpenCode 2.x 接口的包、pi 扩展、Magpie 的完整插件界面或远程操作桌面应用。[豆包工作](https://github.com/magpie-community/plugins/tree/main/packages/doubao-work)没有在本项目完成无界面服务器验证。

服务器上需要豆包模型时，使用[火山方舟接口](https://docs.volcengine.com/docs/ark/compatible-with-openai-sdk?lang=zh)。在平台确认目标模型已启用[安心体验模式](https://docs.volcengine.com/docs/ark/free-tokens-only-mode?lang=zh)，再配置 `ARK_TRIAL=1`、`ARK_API_KEY`、`ARK_MODELS` 和 `ARK_DAILY`。平台 Key 与豆包客户端登录分开管理。

**安全边界**　只有管理员通过命令行管理插件。安装禁用 npm 生命周期脚本，`inspect` 和使用插件会运行第三方代码。每个来源使用独立进程，默认工作目录为 `.tfm/plugins/accounts/来源ID`。授权文件按账号保存，权限为 600，未加密。子进程不会继承网关和其他来源的密钥环境变量，但能访问运行账号有权限读取的文件和网络。只运行可信版本，隔离不同信任级别的服务，保护数据卷和备份。
