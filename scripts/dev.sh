#!/usr/bin/env bash
# 本地开发启动：默认 http://127.0.0.1:3000
# 用法：bash scripts/dev.sh   （可带环境变量 PORT=3100 bash scripts/dev.sh）
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/env.sh
export PORT="${PORT:-3000}"
export WEB_DIR="${WEB_DIR:-web}"
exec cargo run -p server
