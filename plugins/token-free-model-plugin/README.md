# token-free-model-plugin · Magpie 供应商插件

[token-free-model（简称 TF，Token 自由）](https://github.com/anthonyli/token-free-model) 把本地模型和你有权使用的云端免费额度接入同一个 API。额度用尽时，网关会尝试下一个可用来源。插件在 Magpie 里显示为 **token-free-model**，负责读取本机网关的模型目录并转发对话。

## 在 Magpie 里安装

1. [从源码启动 TF](https://github.com/anthonyli/token-free-model#本机直接使用)，启用至少一个来源。默认地址为 `http://127.0.0.1:3426/v1`。插件需要在同一台电脑上运行的网关允许本机免 Key。
2. 打开 **插件 → 发现**，搜索 **token-free-model**。在 GitHub 非官方插件中找到 `anthonyli/token-free-model-plugin`，确认来源后安装。
3. 在 **已安装 → token-free-model** 选择「连接本机 · 免 Key」。改过端口时，选「自定义本机地址 · 免 Key」并填写实际地址。
4. 在 Agent 页选择 `token-free-model/auto` 自动切换、`token-free-model/group/chat` 等内置分组、`token-free-model/group/分组名` 自定义分组，或选一个具体模型。自定义组不可用时，TF 会先找其他自定义组，再找未分组模型。内置用途分组只找同用途模型。若目录中有 `token-free-model/auto-local`，可用它将路由限制在本机来源。

如果搜索结果尚未刷新，在「添加插件」中粘贴 `github:anthonyli/token-free-model-plugin`，或使用 Magpie CLI。

```sh
magpie plugin add github:anthonyli/token-free-model-plugin
magpie plugin login token-free-model 1
```

从主项目源码运行时，也可在「添加插件」中选择 `plugins/token-free-model-plugin` 文件夹，使用期间请保留该目录。已用 TF 桌面端导入同名自定义供应商时，无需重复安装。

## 同一对话如何选模型

Magpie 提供会话 ID 时，插件会通过 `X-TFM-Session-Id` 请求头把它传给本机 TF。默认设置下，使用 `auto` 或 `auto-local` 时，网关会优先尝试同一对话上次成功的模型。比如第一轮因额度不足从 A 切到 B，下一轮会优先用仍可用的 B。

没有会话 ID 时，网关每次重新选路。对话历史和工具结果仍需由客户端随请求一并发送。直接导入自定义供应商不会经过这个插件。

## 使用范围

无需向插件提供任何平台密钥。插件只连接本机回环地址。共享电脑和远程服务器请启用网关鉴权，改用 Magpie 自定义供应商。使用 `auto` 时，请求可能先后发给多家云端服务商。详情见[插件隐私说明](PRIVACY.md)和[网关隐私政策](https://github.com/anthonyli/token-free-model/blob/main/PRIVACY.md)。

插件原创代码采用 [Apache License 2.0](LICENSE)。Magpie 及各模型服务各有自己的许可和服务条款。
