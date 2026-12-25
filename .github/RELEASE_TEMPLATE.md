<!-- 发布前将标题改为 TF vX.Y.Z，按实际变化补充中英文摘要，保留关联 PR 或提交链接。
分别写明桌面端、CLI / SDK / 服务端的变化、升级注意事项和已验证平台。确认签名清单和校验值后再公开。 -->

## 安装 · Installation

| 平台 / Platform | 下载 / Download |
| --- | --- |
| **Windows 10 / 11 x64** · 安装版 / Installer | [TFM-X.Y.Z-windows-amd64-setup.exe](https://github.com/anthonyli/token-free-model/releases/download/vX.Y.Z/TFM-X.Y.Z-windows-amd64-setup.exe) |
| **Windows 10 / 11 x64** · 免安装版 / Portable | [TFM-X.Y.Z-windows-amd64.zip](https://github.com/anthonyli/token-free-model/releases/download/vX.Y.Z/TFM-X.Y.Z-windows-amd64.zip) |
| **Apple 芯片（M 系列）** / Apple silicon · macOS 13.0+ | [TFM-X.Y.Z-macos-arm64.dmg](https://github.com/anthonyli/token-free-model/releases/download/vX.Y.Z/TFM-X.Y.Z-macos-arm64.dmg) |
| **Intel Mac** · macOS 13.0+ | [TFM-X.Y.Z-macos-amd64.dmg](https://github.com/anthonyli/token-free-model/releases/download/vX.Y.Z/TFM-X.Y.Z-macos-amd64.dmg) |
| CLI · Node.js SDK · HTTP server | [token-free-model-X.Y.Z.tgz](https://github.com/anthonyli/token-free-model/releases/download/vX.Y.Z/token-free-model-X.Y.Z.tgz) |

**Windows x64**　运行安装程序，或完整解压 ZIP 后打开 `TF.exe`。已内置 Node.js，需要 Microsoft Edge WebView2 Runtime。Windows 版需手动更新，安装程序和应用未做代码签名，请核对 SHA256SUMS。

Run Setup or extract the entire ZIP and launch `TF.exe`. Node.js is included. Microsoft Edge WebView2 Runtime is required. Windows updates are manual. The app and installer are unsigned. Check SHA256SUMS before running them.

**macOS 13.0 Ventura 或更高版本**　先安装 Node.js 22.15+ 或 Bun 1.4.5+。打开 DMG，把 TF 拖入「应用程序」。当前应用使用临时签名，未经 Apple 公证。macOS ZIP 和签名清单供应用内更新使用。

Requires macOS 13.0 Ventura or later. Install Node.js 22.15+ or Bun 1.4.5+ first. Open the DMG and drag TF into Applications. The app is ad hoc signed and has not been notarized by Apple. The macOS ZIP files and signed manifests are for in-app updates.

**CLI / SDK**　需要 Node.js 22.15+。下载 TGZ 后按用途选择一条命令。
With Node.js 22.15+ installed, download the TGZ and choose one command.

```sh
# CLI / HTTP server
npm install -g ./token-free-model-X.Y.Z.tgz

# SDK
npm install ./token-free-model-X.Y.Z.tgz
```

[中文指南](https://github.com/anthonyli/token-free-model/blob/vX.Y.Z/README.md) · [English guide](https://github.com/anthonyli/token-free-model/blob/vX.Y.Z/README_EN.md) · [SHA256SUMS](https://github.com/anthonyli/token-free-model/releases/download/vX.Y.Z/SHA256SUMS)
