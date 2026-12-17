#!/bin/sh
set -eu
cd "$(dirname "$0")"
[ "$(uname -s)" = Darwin ] || { echo '请在 macOS 上构建。' >&2; exit 1; }
if ! command -v go >/dev/null 2>&1 && [ -x "$HOME/sdk/go/bin/go" ]; then
  export PATH="$HOME/sdk/go/bin:$PATH"
fi

name='token-free-model'
display='TF'
id='me.sangmu.token-free-model'
version=$(plutil -extract version raw -o - ../package.json)
build=$(node -p 'Date.now()')
arch=$(go env GOARCH)
mkdir -p ../dist
stage=$(mktemp -d ../dist/.desktop.XXXXXX)
trap 'rm -R "$stage" </dev/null' EXIT
contents="$stage/$name.app/Contents"
resources="$contents/Resources"
gateway="$resources/gateway"
mkdir -p "$contents/MacOS" "$gateway/bin" "$gateway/src" "$gateway/examples"

# Keep the rounded artwork inside the macOS icon canvas at both display scales.
iconset="$stage/AppIcon.iconset"
mkdir "$iconset"
sips -z 824 824 ../assets/brand/icon.png --out "$stage/art.png" >/dev/null
sips -p 1024 1024 "$stage/art.png" --out "$stage/icon.png" >/dev/null
for size in 16 32 128 256 512; do
  base="$iconset/icon_${size}x${size}"
  sips -Z "$size" "$stage/icon.png" --out "$base.png" >/dev/null
  sips -Z "$((size * 2))" "$stage/icon.png" --out "$base@2x.png" >/dev/null
done
iconutil -c icns "$iconset" -o "$resources/AppIcon.icns"

# Only ship the gateway's sources and public defaults. The work directory and
# any .env, custom configuration or quota files remain outside the bundle.
cp ../bin/server.js "$gateway/bin/"
cp ../src/*.js "$gateway/src/"
mkdir -p "$gateway/config"
cp ../config/providers.json ../config/pricing.json ../config/offers.json ../config/official-pages.json ../config/agnes-prices.json "$gateway/config/"
cp ../examples/agnes.config.json "$gateway/examples/"
cp ../package.json ../LICENSE ../PRIVACY.md ../THIRD_PARTY_NOTICES "$gateway/"
cp "$(go env GOROOT)/LICENSE" "$resources/License-go.txt"
# A fresh checkout may not have the modules' license files cached yet.
go mod download
for module in github.com/egoist/mygo github.com/ebitengine/purego golang.org/x/net golang.org/x/text golang.org/x/sys; do
  dir=$(go list -m -f '{{.Dir}}' "$module")
  cp "$dir/LICENSE" "$resources/License-$(basename "$module").txt"
  if [ -f "$dir/PATENTS" ]; then cp "$dir/PATENTS" "$resources/Patents-$(basename "$module").txt"; fi
done

flags="-s -w -X main.desktopBuild=$build -X github.com/egoist/mygo.production=1 -X github.com/egoist/mygo.packageIdentifier=$id -X github.com/egoist/mygo.packageVersion=$version"
CGO_ENABLED=0 go build -trimpath -tags=mygo_nodownload,mygo_noinspector -ldflags "$flags" -o "$contents/MacOS/$name" .
cat > "$contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>$display</string>
  <key>CFBundleDisplayName</key><string>$name</string>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleExecutable</key><string>$name</string>
  <key>CFBundleIconFile</key><string>AppIcon.icns</string>
  <key>CFBundleIdentifier</key><string>$id</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>$build</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST
plutil -lint "$contents/Info.plist"
# Finder honors localized names only when the raw display name matches the
# .app filename. Keep that filename stable for the existing updater.
for locale in en zh-Hans zh-Hant; do
  folder="$resources/$locale.lproj"
  mkdir -p "$folder"
  printf '"CFBundleName" = "%s";\n"CFBundleDisplayName" = "%s";\n' "$display" "$display" > "$folder/InfoPlist.strings"
done
codesign --force --sign - "$stage/$name.app"
codesign --verify --strict "$stage/$name.app"

# Packaging for distribution must not replace a local app or queue an update.
if [ "${1:-local}" = package ]; then
  ./installer.sh package "$stage" "$arch" "$version"
  exit 0
fi

target="../dist/$name.app"
if [ -d "$target" ]; then
  [ "$(plutil -extract CFBundleIdentifier raw -o - "$target/Contents/Info.plist")" = "$id" ] || {
    echo '输出目录已有其他应用，已保留原文件。' >&2
    exit 1
  }
fi
node package-update.mjs "${1:-local}" "$stage/$name.app" "$arch" "$version" "$build"
# An updater-aware running bundle must remain in place until the user restarts.
if [ -d "$target" ]; then
  if plutil -extract CFBundleVersion raw -o - "$target/Contents/Info.plist" | grep -Eq '^[0-9]+$' &&
    ps -ax -o comm= | grep -Fxq "$(cd ../dist && pwd -P)/$name.app/Contents/MacOS/$name"; then
    echo '本机更新已就绪，请点击客户端的更新按钮。'
    exit 0
  fi
  mv "$target" "$stage/previous.app"
fi
if ! mv "$stage/$name.app" "$target"; then
  if [ -d "$stage/previous.app" ]; then mv "$stage/previous.app" "$target" || trap - EXIT; fi
  exit 1
fi
echo "$target"
