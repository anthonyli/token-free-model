#!/bin/sh
set -eu
cd "$(dirname "$0")"
[ "$(uname -s)" = Darwin ] || { echo '请在 macOS 上构建。' >&2; exit 1; }

name='token-free-model'
id='me.sangmu.token-free-model'
version=$(plutil -extract version raw -o - ../package.json)
mkdir -p ../dist
stage=$(mktemp -d ../dist/.desktop.XXXXXX)
trap 'rm -R "$stage" </dev/null' EXIT
contents="$stage/$name.app/Contents"
resources="$contents/Resources"
gateway="$resources/gateway"
mkdir -p "$contents/MacOS" "$gateway/bin" "$gateway/src" "$gateway/examples"

# Only ship the gateway's sources and public defaults. The work directory and
# any .env, custom configuration or quota files remain outside the bundle.
cp ../bin/server.js "$gateway/bin/"
cp ../src/*.js "$gateway/src/"
cp ../examples/agnes.config.json "$gateway/examples/"
cp ../package.json ../LICENSE ../PRIVACY.md ../THIRD_PARTY_NOTICES "$gateway/"
cp "$(go env GOROOT)/LICENSE" "$resources/License-go.txt"
# A fresh checkout may not have the modules' license files cached yet.
go mod download
for module in github.com/egoist/mygo github.com/ebitengine/purego golang.org/x/net golang.org/x/text; do
  dir=$(go list -m -f '{{.Dir}}' "$module")
  cp "$dir/LICENSE" "$resources/License-$(basename "$module").txt"
  if [ -f "$dir/PATENTS" ]; then cp "$dir/PATENTS" "$resources/Patents-$(basename "$module").txt"; fi
done

flags="-s -w -X github.com/egoist/mygo.production=1 -X github.com/egoist/mygo.packageIdentifier=$id -X github.com/egoist/mygo.packageVersion=$version"
CGO_ENABLED=0 go build -trimpath -tags=mygo_nodownload,mygo_noinspector -ldflags "$flags" -o "$contents/MacOS/$name" .
cat > "$contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>$name</string>
  <key>CFBundleExecutable</key><string>$name</string>
  <key>CFBundleIdentifier</key><string>$id</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST
plutil -lint "$contents/Info.plist"
codesign --force --sign - "$stage/$name.app"
codesign --verify --strict "$stage/$name.app"

target="../dist/$name.app"
if [ -d "$target" ]; then
  [ "$(plutil -extract CFBundleIdentifier raw -o - "$target/Contents/Info.plist")" = "$id" ] || {
    echo '输出目录已有其他应用，已保留原文件。' >&2
    exit 1
  }
  mv "$target" "$stage/previous.app"
fi
if ! mv "$stage/$name.app" "$target"; then
  if [ -d "$stage/previous.app" ]; then mv "$stage/previous.app" "$target" || trap - EXIT; fi
  exit 1
fi
echo "$target"
