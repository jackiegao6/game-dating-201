#!/usr/bin/env bash
# 全量验证：单测 + 端到端（需要服务已运行在 BASE_URL，默认 http://127.0.0.1:3000）
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/env.sh
echo "== cargo test =="
cargo test --workspace
BASE_URL="${BASE_URL:-http://127.0.0.1:3000}"
echo "== smoke ($BASE_URL) =="
BASE_URL="$BASE_URL" node scripts/smoke.mjs
echo "如需浏览器端到端：启动无头 Chrome(CDP 9333) 后运行 CDP_HTTP=... BASE_URL=... node scripts/ui-e2e.mjs"
