#!/usr/bin/env bash
# 一键启动：先构建所选模式，避免旧版后端读取新前端。
# 正式运行：PORT=8080 bash scripts/start.sh [release]
# 开发试玩：bash scripts/start.sh dev
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/env.sh
MODE="${1:-release}"
if [ "$#" -gt 1 ]; then
  echo "用法：bash scripts/start.sh [dev|release]" >&2
  exit 2
fi
case "$MODE" in
  dev)
    PROFILE=dev-fast
    echo "启动模式：开发试玩（dev-fast，增量编译）"
    export DATA_DIR="${DATA_DIR:-data-dev}"
    ;;
  release)
    PROFILE=release
    echo "启动模式：正式运行（release，完整优化）"
    export DATA_DIR="${DATA_DIR:-data}"
    ;;
  -h|--help)
    echo "用法：bash scripts/start.sh [dev|release]（默认 release）"
    echo "开发模式默认 data-dev；正式模式默认 data。PORT 默认 3000。"
    echo "可通过 DATA_DIR、PORT、CARGO_BUILD_JOBS 覆盖默认值。"
    exit 0
    ;;
  *)
    echo "未知启动模式：$MODE。请选择 dev 或 release。" >&2
    exit 2
    ;;
esac
# 编译产物放在 C 盘 SSD；两个 profile 各自缓存。
# 保留适合本机 GNU 工具链的并行度，允许按需覆盖。
if [ -z "${BIN:-}" ]; then
  echo "检查并编译当前版本..."
  cargo build --profile "$PROFILE" --locked -p server -j "${CARGO_BUILD_JOBS:-2}"
  BIN="${CARGO_TARGET_DIR%/}/$PROFILE/party-server.exe"
else
  echo "使用手动指定的 BIN（跳过编译）：$BIN"
fi
if [ ! -x "$BIN" ]; then
  echo "未找到可执行文件 $BIN" >&2
  exit 1
fi
export PORT="${PORT:-3000}"
export WEB_DIR="${WEB_DIR:-web}"
echo "数据目录：$DATA_DIR"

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
