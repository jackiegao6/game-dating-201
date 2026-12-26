#!/usr/bin/env bash
# 全量验证：单元测试 + 冒烟 +（可选）浏览器端到端。
# 自动用**临时 DATA_DIR** 在独立端口启动一个 debug 服务，不碰正式 data/ 与 8080；
# 跑完自动停掉并清理临时目录。
#
# 用法：
#   bash scripts/test-all.sh               # 有 9333 端口的无头 Chrome 时顺带跑 ui-e2e
#   SKIP_UI=1 bash scripts/test-all.sh     # 跳过浏览器端到端
#   TEST_PORT=3200 bash scripts/test-all.sh
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/env.sh

echo "== cargo test =="
cargo test --workspace -j 2

echo "== generated game config =="
node scripts/game-config-test.mjs
node scripts/frame-buffer-test.mjs
node scripts/realtime-performance-test.mjs

echo "== 构建 debug 服务端 =="
cargo build -p server -j 2

PORT="${TEST_PORT:-3199}"
BIN_DIR="$(cd "${CARGO_TARGET_DIR:-target}" && pwd)/debug"
TMP_BASE="$(cygpath -m "${TMPDIR:-/tmp}" 2>/dev/null || echo "${TMPDIR:-/tmp}")/party-test-$$"
TEST_DATA="$TMP_BASE/data"
mkdir -p "$TEST_DATA"
LOG_FILE="$TMP_BASE/server.log"

echo "== 启动临时测试实例：http://127.0.0.1:$PORT （数据目录 $TEST_DATA） =="
DATA_DIR="$TEST_DATA" PORT="$PORT" WEB_DIR=web "$BIN_DIR/party-server.exe" > "$LOG_FILE" 2>&1 &
SERVER_PID=$!
cleanup() {
  local code=$?
  kill "$SERVER_PID" 2>/dev/null || true
  sleep 0.2
  kill -9 "$SERVER_PID" 2>/dev/null || true
  if [ "$code" != "0" ] && [ -f "$LOG_FILE" ]; then
    echo "（失败退出码 $code）测试实例日志最后 25 行（$LOG_FILE）："
    tail -25 "$LOG_FILE" 2>/dev/null || true
  fi
  rm -rf "$TMP_BASE" 2>/dev/null || true
}
trap cleanup EXIT

READY=0
for _ in $(seq 1 60); do
  if curl -s -o /dev/null "http://127.0.0.1:$PORT/healthz"; then
    READY=1
    break
  fi
  sleep 0.2
done
if [ "$READY" != "1" ]; then
  echo "测试实例启动失败，日志（$LOG_FILE）："
  tail -20 "$LOG_FILE" 2>/dev/null || true
  exit 1
fi

BASE_URL="http://127.0.0.1:$PORT"
echo "== smoke ($BASE_URL) =="
BASE_URL="$BASE_URL" node scripts/smoke.mjs

if [ "${SKIP_UI:-0}" != "1" ] && curl -s -m 2 http://127.0.0.1:9333/json/version > /dev/null 2>&1; then
  echo "== ui-e2e ($BASE_URL) =="
  CDP_HTTP="${CDP_HTTP:-http://127.0.0.1:9333}" BASE_URL="$BASE_URL" node scripts/ui-e2e.mjs
else
  echo "（跳过 ui-e2e：未检测到 9333 端口的无头 Chrome 或设置了 SKIP_UI=1）"
  echo "  启动无头 Chrome 的方式见 README「测试」一节。"
fi
echo "全部完成（临时数据目录已清理）。"
