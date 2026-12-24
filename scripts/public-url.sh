#!/usr/bin/env bash
# 打印 cpolar 当前分配的公网地址（读 cpolar 日志里最近一次隧道建立/重建结果）
# 免费版子域不固定：隧道重建后地址会变，启动服务后不确定就用这个查。
# 用法：bash scripts/public-url.sh
set -euo pipefail
LOG="${CPOLAR_LOG:-$HOME/.cpolar/logs/cpolar_service.log}"
if [ ! -r "$LOG" ]; then
  echo "未找到 cpolar 日志：$LOG" >&2
  exit 1
fi
# 1) 优先取 NewTunnel（服务端下发的新隧道地址）；2) 兜底取日志里出现的任意 cpolar 地址
url="$(grep 'NewTunnel' "$LOG" 2>/dev/null | grep -o 'https\?://[a-z0-9.]*cpolar\.top' | tail -1 || true)"
if [ -z "$url" ]; then
  url="$(grep -o 'https\?://[a-z0-9.]*cpolar\.top' "$LOG" 2>/dev/null | tail -1 || true)"
fi
if [ -z "$url" ]; then
  echo "未在 cpolar 日志里找到隧道地址（cpolar 可能没启动过隧道）" >&2
  exit 1
fi
url="${url/http:\/\//https:\/\/}"
# 日志 5 分钟没更新说明 cpolar 没在跑或隧道已断，地址可能已失效
# 注意 cpolar_service.log 是符号链接，要 stat -L 跟到真实日志的修改时间
LOG_MTIME="$(stat -L -c %Y "$LOG" 2>/dev/null || echo 0)"
NOW="$(date +%s)"
if [ "$LOG_MTIME" -gt 0 ] && [ $((NOW - LOG_MTIME)) -gt 300 ]; then
  echo "注意：cpolar 日志超过 5 分钟未更新，隧道可能未运行，该地址可能已失效（请确认 cpolar 服务在跑）" >&2
fi
echo "$url"
