# 在服务器上运行 TF

**从旧版升级**　请先备份原配置和数据卷。要继续使用原命名卷，请在 `.env` 里保留原 Compose 项目名，例如 `COMPOSE_PROJECT_NAME=tfm` 或 `COMPOSE_PROJECT_NAME=open-free-llm`。自定义项目名则保留原值。使用自定义配置时将原配置目录迁至 `.tfm/config`，同步将 `GATEWAY_CONFIG` 的容器路径改为 `/etc/tfm/gateway.json`。旧的宿主端口变量改为 `TFM_PORT`。重建后检查实际挂载的数据卷和额度记录。

本页适用于独立服务。[PageOn 在 Next.js 内嵌 TF](../docs/pageon-next.md) 无需单独部署。产品 Key 可分别限定模型、预算和并发，使用相同账号的产品仍共享上游总量。部署前请查看[产品上线条件](../docs/server-plan.md#产品上线条件)和[隐私政策](../PRIVACY.md)，核实上游授权范围，明确告知使用者数据去向、留存方式和联系渠道。镜像内的 `/app/` 目录包含 `LICENSE`、`PRIVACY.md` 和 `THIRD_PARTY_NOTICES`。

在服务器上准备好 Docker 和支持 `up --wait` 的 Docker Compose。首次部署用 `git clone https://github.com/anthonyli/token-free-model.git` 获取源码，进入 `token-free-model` 目录后执行以下命令。

```sh
sh deploy/up.sh
```

首次启动会在缺少 `.env` 时生成一份权限为 600 的文件，内含随机网关密钥。已有文件会保留，个人模式请确认它包含 `GATEWAY_API_KEY`。产品模式按[迁移说明](../docs/server-plan.md#独立产品-key)补齐 `server.products` 和各自的密钥，关闭免密。脚本使用第一把产品 Key 或个人密钥检查目录，不发起推理或打印密钥。

同一台主机上的产品后端可把 OpenAI 兼容地址设为 `http://127.0.0.1:3426/v1`，密钥取自 `.env` 中相应的产品变量，模型填 `auto`。只在后端保管密钥。服务默认只发布到宿主回环地址。要换宿主端口，在 `.env` 设置 `TFM_PORT`。同一 Compose 网络内的容器可使用 `http://gateway:3426/v1`。跨主机接入请使用受保护的网络或带 HTTPS 和访问限制的反向代理。

## 开通来源

空白安装不会启用任何云模型。按 [配置示例](../.env.example) 在服务器的 `.env` 填入你有权使用的来源，再运行 `sh deploy/up.sh`。若仅用非敏感内容体验匿名推理，可显式执行 `KILO_FREE=1 sh deploy/up.sh`。要在重建时保留该选项，写入 `.env`。[Kilo 部分模型可能记录输入输出](https://kilo.ai/docs/gateway/models-and-providers)。请先确认平台使用范围和额度。所有来源用尽时网关会返回错误。

自定义配置放在宿主机 `.tfm/config/gateway.json`，在 `.env` 设置 `GATEWAY_CONFIG=/etc/tfm/gateway.json`。它会替换默认预设。配置目录只读挂载，确保容器的 node 用户可以读取 JSON，密钥通过 `apiKeyEnv` 引用。请保留默认 `pluginDir` 和 `quotaFile`，让服务使用持久卷。容器内的本地地址指向容器自身。

[官方价格同步](../docs/pricing.md)的默认规则随镜像分发。需要覆盖时，把完整的 `config/pricing.json` 放入宿主机 `.tfm/config/pricing.json`，并在 `.env` 中设置 `TFM_PRICING_FILE=/etc/tfm/pricing.json`。配置变更后重新创建服务。

若服务器上已有监听回环地址的 Ollama、LM Studio 或本地推理服务，建议直接在同一主机用 Node.js 22.15+ 运行。准备好 `.tfm/.env` 中的网关密钥和所需来源，执行 `node bin/server.js`。无需安装 npm 依赖。模型用 `auto-local` 可限制在本机，`auto` 允许本机不可用时转到已启用的云端。

多用户服务器、端口转发和反向代理环境请显式配置 `GATEWAY_LOCAL_NO_KEY=0` 与 `GATEWAY_API_KEY`。本机免密允许同机所有进程访问，无法识别所有经过本机代理的远程请求。Docker 镜像监听容器内所有网卡，始终需要有效的网关密钥。

## 插件和维护

仅安装你审查过的插件。插件加载时会执行第三方代码。镜像提供 Node.js 和 npm，要求 Bun 或本机图形界面的插件需额外运行环境。服务端插件不会自动继承个人电脑的登录。详见[插件接入](../docs/plugins.md)。

```sh
docker compose run --rm --no-deps gateway node bin/server.js plugin --help
docker compose run --rm --no-deps gateway node bin/server.js plugin list
docker compose logs --tail 30 gateway
```

同样可把末尾的 `list` 换为 `install 包名@精确版本` 或 `inspect 包名`。在 JSON 中定义对应来源后，按插件支持的方式使用 `login 来源ID 方法序号` 或配置 API Key。插件更新、授权变化、`logout 来源ID` 或只修改 JSON 后，运行 `docker compose restart gateway`。修改 `.env` 后需重新执行启动脚本。

额度数据库、插件及账号授权位于命名卷 `gateway-data`，容器内目录为 `/home/node/.tfm`。请保护该卷及备份。用 `docker compose down` 停止服务，避免加 `-v` 删除数据。
