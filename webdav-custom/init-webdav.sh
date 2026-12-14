#!/usr/bin/env bash
set -euo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

if [[ -e .env || -L .env ]]; then
  echo '已有 .env，未修改。升级步骤见 webdav-custom/README.md。' >&2
  exit 1
fi

password=$(openssl rand -hex 24)
if command -v htpasswd >/dev/null; then
  generator=(htpasswd)
else
  generator=(docker run --rm -i httpd:2-alpine htpasswd)
fi
entry=$(printf '%s\n' "$password" | "${generator[@]}" -niB -C 12 lastglance)
hash=${entry#lastglance:}
if [[ ! $hash =~ ^\$2[aby]\$12\$[./A-Za-z0-9]{53}$ ]]; then
  echo '生成 bcrypt 哈希失败，未创建 .env。' >&2
  exit 1
fi

# 完整写入后再创建 .env，避免并发初始化时覆盖已有凭据。
tmp=$(mktemp .env.XXXXXXXX)
trap 'unlink "$tmp"' EXIT
{
  echo 'APP_PORT=3020'
  echo 'WEBDAV_DATA_DIR=./webdav/data'
  echo 'WEBDAV_USERNAME=lastglance'
  printf "WEBDAV_PASSWORD='%s'\n" "$password"
  printf "WEBDAV_PASSWORD_HASH='{bcrypt}%s'\n" "$hash"
} > "$tmp"
ln -T "$tmp" .env
echo '已生成 .env。运行 docker compose -f docker-compose.yml config -q 检查配置。'
