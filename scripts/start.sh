#!/usr/bin/env bash
# 生产启动：使用已构建的 release 二进制（先执行 cargo build --release）
# 用法：PORT=8080 bash scripts/start.sh
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/env.sh
# 编译产物在 C 盘 SSD（CARGO_TARGET_DIR 见 scripts/env.sh）
BIN="${BIN:-/c/cargo-target/04-rust-pro-2/release/party-server.exe}"
if [ ! -x "$BIN" ]; then
  echo "未找到 $BIN，请先执行: source scripts/env.sh && cargo build --release -j 2" >&2
  exit 1
fi
export PORT="${PORT:-3000}"
export WEB_DIR="${WEB_DIR:-web}"
exec "$BIN"
