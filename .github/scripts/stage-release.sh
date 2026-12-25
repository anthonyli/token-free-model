#!/usr/bin/env bash
# Only tag pushes stage packages. All other builds die with their hosted runner.
set -euo pipefail
[[ "$GITHUB_EVENT_NAME" == push && "$GITHUB_REF_TYPE" == tag ]]
tag=$GITHUB_REF_NAME
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]
version=${tag#v}
export GH_REPO="$GITHUB_REPOSITORY"
title="TF $tag · 上传中"
test "$(gh api "repos/$GH_REPO/commits/$tag" --jq .sha)" = "$GITHUB_SHA"

if [[ "$1" == npm ]] && ! gh release view "$tag" >/dev/null 2>&1; then
  gh release create "$tag" --verify-tag --draft --title "$title" \
    --notes "$(cat dist/npm/RELEASE_NOTES.md)" --generate-notes
fi

# A retry may repair an interrupted upload, never replace a reviewed build.
current=$(gh release view "$tag" --json isDraft,name,assets \
  --jq 'select(.isDraft and ([.assets[].name | endswith(".json")] | any | not)) | .name')
if [[ "$current" != "$title" ]]; then
  echo "::error::Refusing to overwrite a completed draft or published release."
  exit 1
fi

case "$1" in
  npm)
    gh release upload "$tag" --clobber dist/npm/BUILD-INFO.txt "dist/npm/token-free-model-$version.tgz"
    ;;
  macos)
    base="dist/installers/$version/TFM-$version-macos-$2"
    case "$2" in
      arm64) chip="Apple 芯片 M 系列 (arm64)" ;;
      amd64) chip="Intel Mac (amd64)" ;;
      *) exit 1 ;;
    esac
    # Display labels distinguish the chips without changing update URLs or hashes.
    label="TF $tag · $chip · macOS 13.0+"
    gh release upload "$tag" --clobber "$base.dmg#$label · 安装包.dmg" "$base.zip#$label · 自动更新.zip"
    ;;
  windows)
    base="dist/installers/$version/TFM-$version-windows-amd64"
    label="TF $tag · Windows x64"
    gh release upload "$tag" --clobber "$base-setup.exe#$label · 安装包.exe" "$base.zip#$label · 免安装版.zip"
    ;;
  finish)
    # Re-read the actual draft, then lock the title before local signing.
    dir=$(mktemp -d)
    trap 'rm -rf "$dir"' EXIT
    gh release download "$tag" --dir "$dir"
    cd "$dir"
    grep -Fxq "Commit $GITHUB_SHA" BUILD-INFO.txt
    files=(BUILD-INFO.txt "token-free-model-$version.tgz")
    for arch in arm64 amd64; do
      base="TFM-$version-macos-$arch"
      files+=("$base.dmg" "$base.zip")
    done
    files+=("TFM-$version-windows-amd64-setup.exe" "TFM-$version-windows-amd64.zip")
    sha256sum "${files[@]}" > SHA256SUMS
    cat SHA256SUMS >> "$GITHUB_STEP_SUMMARY"
    gh release upload "$tag" --clobber SHA256SUMS
    gh release edit "$tag" --draft --title "TF $tag · 待签名构建"
    ;;
  *) exit 1 ;;
esac
