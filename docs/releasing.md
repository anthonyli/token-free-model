# TF 构建与发布

[中文首页](../README.md) · [English README](../README_EN.md) · [桌面端与更新](desktop.md#更新桌面端)

一个版本对应根目录 `package.json` 中的一个版本号和一个 `vX.Y.Z` 标签。推送标签会创建 **Release 草稿**。维护者在本机核对、签名，再决定何时公开。工作流不会执行 `npm publish`，也不会发布独立的 Magpie 插件。

## 什么操作会触发构建

| 操作 | 结果 |
| --- | --- |
| 提交或更新 PR | 运行网关测试、离线安装 npm 包、运行桌面测试并检查 Windows x64 和两种 Mac 架构的安装包 |
| 推送到 `main` 或在 Actions 手动运行 | 构建并验包，保留日志和大小摘要。手动选择 `windows` 时额外提供试装包 |
| 推送与项目版本一致的 `vX.Y.Z` 标签 | 将验证通过的文件直接上传到 Release 草稿，三个目标的安装包齐备后核验附件并添加校验值。版本不一致时停止 |

**手动验包**，在 GitHub 仓库打开 **Actions → TF checks and desktop installers → Run workflow**，默认 `all` 验证 Windows x64 和两个 Mac 架构。单选 `arm64` 或 `amd64` 验证对应的 Mac，单选 `windows` 验证 Windows 并保留一天的试装包。勾选 `native_arm64` 后，Apple 芯片任务使用原生机器运行 Go 测试和打包，等待时间取决于 GitHub 可用容量。

PR、分支和手动构建均不创建 Release。只有手动单选 `windows` 时会把两份 Windows 试装包保存到 Actions Artifacts，其他非标签构建只保留日志。

只有推送版本标签的发布流程有仓库写权限。上传中断时可以重跑，工作流只会续传标题仍为 `TF vX.Y.Z · 上传中` 且没有签名清单的草稿。上传完成后标题改成 `TF vX.Y.Z · 待签名构建`，工作流不再覆盖附件，以免签名期间安装包发生变化。TF 在同一个仓库直接将草稿转为正式发布，没有额外的中转草稿需要删除。保留正式版、更新附件和标签。

## 1. 本机预检和创建标签

在干净的发布提交上核对版本号、更新内容和兼容性。桌面构建需要符合 `desktop/go.mod` 的 Go 和 Node.js 22.15+。Mac 打包还需要 macOS 和 Xcode Command Line Tools。项目没有需要安装的 npm 运行时依赖。

```sh
npm run check
npm test
(cd desktop && go test ./...)
npm run desktop:package
```

最后一条命令只生成当前架构的 DMG 和 ZIP，输出到 `dist/installers/<版本>/`。它不会替换开发中的应用、写入本机更新目录或读取发布私钥。需要交叉打包时，可在 Mac 上分别加 `GOARCH=arm64` 和 `GOARCH=amd64`。

Mac 任务默认使用 Intel Mac。Intel 任务运行 Go 测试，Apple 芯片任务交叉编译应用和测试程序。两者都从 ZIP 制作 DMG，挂载后核对签名、架构、版本和应用标识，并用宿主机的 Node.js 运行包内网关。交叉编译不会启动 Apple 芯片版窗口，正式发布前仍需在对应机器上试装。

在 Windows x64 上执行 `npm run desktop:windows`。脚本会从 Node.js 官方下载 Windows x64 运行时，核对固定的 SHA-256，使用项目指定版本的 MyGo 和 NSIS 生成当前用户安装程序，再把相同文件打成免安装 ZIP。更新内置 Node.js 时，在 `desktop/package-windows.mjs` 同步变更版本和官方校验值。也可通过 `TFM_WINDOWS_NODE_ZIP` 指定已下载的同版 ZIP，校验仍会执行。macOS 上可用 `npm run desktop:windows -- --portable-only` 交叉构建免安装版。

Windows 工作流在独立的 GitHub 托管机器上运行 Go 测试，解压 ZIP、静默安装 EXE，分别启动窗口并访问本机模型列表，检查随包运行时和正常退出，最后卸载并核对用户数据。Windows 不复用 Mac 的签名或应用内更新清单。

确认版本提交已合入 `main`、本地指向该提交，并且标签尚不存在后执行以下命令。

```sh
version=$(node -p 'require("./package.json").version')
tag="v$version"
git tag -a "$tag" -m "TF $tag" && git push origin "refs/tags/$tag"
```

## 2. 核对草稿并签署更新

在持有发布私钥的 Mac 上，使用与标签一致的源码和已登录的 GitHub CLI。私钥默认从 `~/.config/token-free-model/release.pem` 读取，也可以把 `TFM_RELEASE_KEY` 设为私钥文件路径。私钥必须匹配 `desktop/release.pub`。不要上传私钥。

```sh
version=$(node -p 'require("./package.json").version')
tag="v$version"
dir="$PWD/dist/review/$version"
mkdir -p "$dir"
test "$(gh release view "$tag" --json isDraft,name --jq 'select(.isDraft) | .name')" = "TF $tag · 待签名构建" &&
  gh release download "$tag" --dir "$dir"
cat "$dir/BUILD-INFO.txt"
git rev-parse "$tag^{commit}"
(cd "$dir" && shasum -a 256 -c SHA256SUMS)
```

使用新的空目录下载。核对提交 SHA、Actions 运行摘要里的 SHA-256 和草稿附件。在 Windows 上试装 EXE 和 ZIP，并在两种 Mac 芯片上分别试装 DMG，检查启动、免费渠道和应用接入。Windows 版内置 Node.js，当前未做 Authenticode 签名。Mac 版复用电脑上的 Node.js 22.15+ 或 Bun 1.4.5+，使用 macOS 临时签名，未经 Apple 公证。确认无误后再执行签名。

```sh
npm run desktop:sign -- "$dir"
(cd "$dir" && shasum -a 256 -c SHA256SUMS)
(cd desktop && TFM_TEST_RELEASE="$dir" go test -count=1 -run '^TestSignedDesktopBuild$' .)
```

签名命令核对原始附件的哈希、应用标识、签名、版本和芯片架构，直接对已下载的两份 macOS ZIP 生成 Ed25519 更新清单，并更新 `SHA256SUMS`。最后一条命令在本机架构上模拟更新下载、验签和解包，无需连接线上服务。另一架构可用相同目录在对应 Mac 上执行该测试。签名后勿改名或重打 ZIP。

## 3. 补齐草稿并人工公开

先确认草稿仍对应本次验收的构建。以下命令只上传两份签名清单及最终校验值。

```sh
test "$(gh release view "$tag" --json isDraft,name,assets --jq 'select(.isDraft and ([.assets[].name | endswith(".json")] | any | not)) | .name')" = "TF $tag · 待签名构建" &&
  gh release download "$tag" --pattern SHA256SUMS --output - | cmp - <(grep -v '  TFM-macos-.*\.json$' "$dir/SHA256SUMS") &&
  gh release upload "$tag" --clobber "$dir"/TFM-macos-{arm64,amd64}.json "$dir/SHA256SUMS"
```

Apple 芯片和 Intel 两种安装包的最低系统版本均为 macOS 13.0。验包时核对 Info.plist 和可执行文件的最低版本。发布时用 GitHub 附件标签区分芯片、系统要求和文件用途，保留原始文件名和下载地址。

在 GitHub 复核附件，按发布模板补上本版中英文变化、关联 PR、升级注意事项和验证环境。将标题改成 `TF vX.Y.Z`，确认后点 **Publish release**。客户端会跳过草稿和预发布，只读取与当前架构匹配、构建号更新且签名有效的正式版。

| 每版附件 | 用途 |
| --- | --- |
| `TFM-X.Y.Z-windows-amd64-setup.exe` | Windows x64 当前用户安装程序 |
| `TFM-X.Y.Z-windows-amd64.zip` | Windows x64 免安装版，解压后打开 `TF.exe` |
| `TFM-X.Y.Z-macos-{arm64,amd64}.dmg` | 首次安装或手动升级，Apple 芯片选 arm64，Intel 选 amd64 |
| `TFM-X.Y.Z-macos-{arm64,amd64}.zip` | 客户端自动更新原包 |
| `TFM-macos-{arm64,amd64}.json` | 在本机签署的更新清单，各自对应同架构 ZIP |
| `token-free-model-X.Y.Z.tgz` | CLI、SDK 和 HTTP 服务共用的 npm 包 |
| `BUILD-INFO.txt`、`SHA256SUMS` | 版本、源码提交和文件校验值 |
