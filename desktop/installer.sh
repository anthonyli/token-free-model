#!/bin/sh
# package: called from build.sh in a disposable staging directory.
# sign: run on the maintainer's Mac against the complete downloaded draft.
set -eu
export LC_ALL=C
name=token-free-model
here=$(cd "$(dirname "$0")" && pwd)
version=$(plutil -extract version raw -o - "$here/../package.json")
echo "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'

check_app() {
  app=$1
  case "$2" in
    arm64) cpu=arm64 ;;
    amd64) cpu=x86_64 ;;
    *) echo "未知架构 $2" >&2; exit 1 ;;
  esac
  codesign --verify --strict --deep -R '=identifier "me.sangmu.token-free-model"' "$app"
  test "$(lipo -archs "$app/Contents/MacOS/$name")" = "$cpu"
  plist="$app/Contents/Info.plist"
  test "$(plutil -extract CFBundleExecutable raw -o - "$plist")" = "$name"
  test "$(plutil -extract CFBundleShortVersionString raw -o - "$plist")" = "$version"
  # Keep the published system requirement in sync with the actual Go binary.
  test "$(plutil -extract LSMinimumSystemVersion raw -o - "$plist")" = 13.0
  test "$(otool -l "$app/Contents/MacOS/$name" | awk '$1 == "minos" {print $2}')" = 13.0
  build=$(plutil -extract CFBundleVersion raw -o - "$plist")
}

if [ "$1" = sign ]; then
  case "${TFM_RELEASE_KEY:-}" in
    ''|/*) ;;
    *) export TFM_RELEASE_KEY="$PWD/$TFM_RELEASE_KEY" ;;
  esac
  cd "${2:?请指定从 Release 草稿下载的文件目录}"
  # Check only known filenames. Never execute binaries from a downloaded build.
  set -- BUILD-INFO.txt "token-free-model-$version.tgz"
  for arch in arm64 amd64; do
    base="TFM-$version-macos-$arch"
    set -- "$@" "$base.dmg" "$base.zip"
  done
  set -- "$@" "TFM-$version-windows-amd64-setup.exe" "TFM-$version-windows-amd64.zip"
  tmp=$(mktemp -d "$PWD/.tf-sign.XXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  shasum -a 256 "$@" > "$tmp/check"
  while IFS= read -r line; do
    grep -Fxq "$line" SHA256SUMS || {
      echo '草稿文件与 SHA256SUMS 不符，请重新核对。' >&2; exit 1
    }
  done < "$tmp/check"
  # Validate both archives before signing. Keep partial results private.
  for arch in arm64 amd64; do
    zip="TFM-$version-macos-$arch.zip"
    cp "$zip" "$tmp/$zip"
    ditto -x -k "$tmp/$zip" "$tmp/$arch"
    check_app "$tmp/$arch/$name.app" "$arch"
    echo "$build" > "$tmp/$arch.build"
  done
  for arch in arm64 amd64; do
    node "$here/package-update.mjs" sign "$tmp/$arch/$name.app" "$arch" "$version" \
      "$(cat "$tmp/$arch.build")" "$tmp/TFM-$version-macos-$arch.zip"
  done
  (cd "$tmp" && shasum -a 256 TFM-macos-arm64.json TFM-macos-amd64.json) >> "$tmp/check"
  mv "$tmp"/TFM-macos-*.json .
  mv "$tmp/check" SHA256SUMS
  echo "已生成两份签名清单和 SHA256SUMS，目录为 $PWD"
  exit 0
fi

test "$1" = package
stage=$2
arch=$3
test "$version" = "$4"
base="TFM-$version-macos-$arch"
out="$here/../dist/installers/$version"
ditto -c -k --norsrc --keepParent "$stage/$name.app" "$stage/$base.zip"
# Build the DMG from the update ZIP so manual installs use the same app.
ditto -x -k "$stage/$base.zip" "$stage/image"
ln -s /Applications "$stage/image/Applications"
hdiutil create -quiet -volname "TF $version" -srcfolder "$stage/image" -format UDZO "$stage/$base.dmg"
volume="$stage/volume"
mkdir "$volume"
hdiutil attach -quiet -readonly -nobrowse -mountpoint "$volume" "$stage/$base.dmg"
trap 'hdiutil detach -quiet "$volume"' EXIT
check_app "$volume/$name.app" "$arch"
test "$(readlink "$volume/Applications")" = /Applications
TOKEN_FREE_MODEL_HOME="$stage/empty" node "$app/Contents/Resources/gateway/bin/server.js" offers > /dev/null
hdiutil detach -quiet "$volume"
trap - EXIT
mkdir -p "$out"
mv "$stage/$base.dmg" "$stage/$base.zip" "$out/"
echo "$out/$base.dmg"
