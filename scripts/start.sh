#!/usr/bin/env bash
# 生产启动：先增量编译当前 checkout，再启动 release，避免旧服务端读取新前端。
# 用法：PORT=8080 bash scripts/start.sh
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/env.sh
# 编译产物在 C 盘 SSD（CARGO_TARGET_DIR 见 scripts/env.sh）
if [ -z "${BIN:-}" ]; then
  echo "检查并增量编译当前版本..."
  cargo build --release --locked -p server -j 2
  BIN="/c/cargo-target/04-rust-pro-2/release/party-server.exe"
fi
if [ ! -x "$BIN" ]; then
  echo "未找到 $BIN，请先执行: source scripts/env.sh && cargo build --release -j 2" >&2
  exit 1
fi
export PORT="${PORT:-3000}"
export WEB_DIR="${WEB_DIR:-web}"

# 启动时打印访问地址。公网地址从 cpolar 当前隧道读取（免费版重建隧道后会变，不保证固定）。
echo "本机访问：http://127.0.0.1:${PORT}/ （healthz: http://127.0.0.1:${PORT}/healthz）"
if [ "$PORT" != "8080" ]; then
  echo "公网访问：无（cpolar 隧道转发到本机 8080，当前端口 ${PORT} 不对外）"
else
  if PUB_URL="$(bash scripts/public-url.sh 2>/dev/null)"; then
    PUB_WARN="$(bash scripts/public-url.sh 2>&1 >/dev/null || true)"
    echo "公网访问：${PUB_URL}"
    echo "  ↑ 来自 cpolar 当前隧道（转发到本机 8080）；免费版重建隧道后子域会变，变了重新执行 bash scripts/public-url.sh 查"
    if [ -n "$PUB_WARN" ]; then
      echo "  提示：${PUB_WARN}" >&2
    fi
  else
    echo "公网访问：未检测到 cpolar 隧道地址（cpolar 未运行；仅本机访问即可）"
  fi
fi
echo "按 Ctrl+C 停止服务"

exec "$BIN"
