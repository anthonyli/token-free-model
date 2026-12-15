#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

if ! docker compose version >/dev/null 2>&1; then
  echo '请先安装 Docker 和支持 up --wait 的 Docker Compose。' >&2
  exit 1
fi
docker info >/dev/null

# Never evaluate .env as shell code. Publish a complete new file only if
# nobody else created one while we were generating the key.
if [ ! -e .env ] && [ ! -L .env ]; then
  (
    umask 077
    temp=$(mktemp .env.init.XXXXXXXX)
    trap 'rm -f "$temp"' EXIT
    key=$(od -An -N32 -tx1 /dev/urandom | tr -d '[:space:]')
    [ "${#key}" = 64 ] || { echo '无法生成网关密钥。' >&2; exit 1; }
    printf 'GATEWAY_API_KEY=%s\n' "$key" > "$temp"
    ln "$temp" .env
    echo '首次启动已生成 .env，请妥善保管 GATEWAY_API_KEY。'
  )
fi
[ -f .env ] || { echo '请检查项目下的 .env 文件。' >&2; exit 1; }
unset GATEWAY_API_KEY
mkdir -p .tfm/config
docker compose config --quiet
docker compose up --build --detach --wait --wait-timeout 90 gateway
printf '网关地址 http://%s/v1\n' "$(docker compose port gateway 3426)"
docker compose exec -T gateway node --input-type=module <<'JS'
import { readFile } from 'node:fs/promises';
const path = process.env.GATEWAY_CONFIG;
const config = path ? JSON.parse(await readFile(path, 'utf8')) : {};
const product = Object.keys(config.server?.products ?? {})[0];
const key = process.env[product ?? config.server?.apiKeyEnv ?? 'GATEWAY_API_KEY'];
const response = await fetch('http://127.0.0.1:3426/v1/models', {
  headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(5000),
});
if (!response.ok) throw new Error(`网关目录检查失败，HTTP ${response.status}`);
const { data } = await response.json();
if (product) {
  console.log('产品 Key 鉴权通过。请分别核对各产品的模型和免费权益，目录检查未发起推理。');
} else {
  const count = data.filter((model) => model.owned_by !== 'gateway').length;
  console.log(count ? `已列出 ${count} 个模型。应用可使用 auto。` :
    '网关已运行，暂无可用模型。请在 .env 配置已获授权的来源后重新运行 sh deploy/up.sh。');
}
JS
