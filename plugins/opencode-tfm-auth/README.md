# TFM · Magpie 供应商插件

[TFM（Token Free Model，Token 自由）](https://github.com/anthonyli/TFM) 把本地模型和你有权使用的云端免费额度接入同一个 API。额度用尽时，网关会尝试下一个可用来源。插件在 Magpie 里显示为 **TFM**，负责读取本机网关的模型目录并转发对话。

## 在 Magpie 里安装

1. [下载并启动 TFM](https://github.com/anthonyli/TFM/releases/latest)，启用至少一个来源。默认地址为 `http://127.0.0.1:3426/v1`。插件需要在同一台电脑上运行的网关允许本机免 Key。
2. 打开 **插件 → 发现**，搜索 **TFM**。在 GitHub 非官方插件中找到 `anthonyli/opencode-tfm-auth`，确认来源后安装。
3. 在 **已安装 → TFM** 选择「连接本机 · 免 Key」。改过端口时，选「自定义本机地址 · 免 Key」并填写实际地址。
4. 选择 `tfm/auto` 自动切换，或选一个具体模型。若目录中有 `tfm/auto-local`，可用它将路由限制在本机来源。

如果搜索结果尚未刷新，在「添加插件」中粘贴 `github:anthonyli/opencode-tfm-auth`，或使用 Magpie CLI。

```sh
magpie plugin add github:anthonyli/opencode-tfm-auth
magpie plugin login tfm 1
```

也可将 [ZIP](https://github.com/anthonyli/opencode-tfm-auth/releases/latest) 解压后添加包含 `package.json` 和 `index.mjs` 的本地文件夹，使用期间请保留该目录。已用 TFM 桌面端导入同名自定义供应商时，无需重复安装。

## 使用范围

无需向插件提供任何平台密钥。插件只连接本机回环地址。共享电脑和远程服务器请启用网关鉴权，改用 Magpie 自定义供应商。使用 `auto` 时，请求可能先后发给多家云端服务商。详情见[插件隐私说明](PRIVACY.md)和[网关隐私政策](https://github.com/anthonyli/TFM/blob/main/PRIVACY.md)。

插件原创代码采用 [Apache License 2.0](LICENSE)。Magpie 及各模型服务各有自己的许可和服务条款。
