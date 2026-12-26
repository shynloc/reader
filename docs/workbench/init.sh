#!/usr/bin/env bash
# Initialize a fresh Reader Workbench deployment. Never print credentials.
set -euo pipefail
set -C
umask 077
cd "$(dirname "$0")"
image=${1:?Usage: bash init.sh local-image:tag}
if [[ ! "$image" =~ ^[a-zA-Z0-9][a-zA-Z0-9_./:@-]*$ ]]; then
  echo '请填写本地 Docker 镜像的完整名称和标签。' >&2
  exit 1
fi
if [[ -e .env || -e .env.owner-code ]]; then
  echo '已经有配置或注册授权码，保留原文件。' >&2
  exit 1
fi

db_password=$(openssl rand -hex 32)
admin_token=$(openssl rand -hex 32)
master_key=$(openssl rand -hex 32)
setup_code=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')
setup_hash=$(printf 'reader-owner-claim-v1\000%s' "$setup_code" | openssl dgst -sha256 -r | awk '{print $1}')
[[ ${#setup_code} == 43 && ${#setup_hash} == 64 ]]

printf '%s\n' "$setup_code" > .env.owner-code
cat > .env <<EOF
WORKBENCH_IMAGE=$image
POSTGRES_PASSWORD=$db_password
ADMIN_TOKEN=$admin_token
WB_MASTER_KEY=$master_key
WB_OWNER_SETUP_CODE_SHA256=$setup_hash
APP_PORT=5589
APP_URL=http://127.0.0.1:5589
EOF
echo '已创建 .env 和 .env.owner-code，请用本机编辑器打开一次性授权码文件。'
