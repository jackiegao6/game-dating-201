#!/usr/bin/env bash
# 本地开发试玩快捷入口（同 scripts/start.sh dev）。
set -euo pipefail
cd "$(dirname "$0")/.."
exec bash scripts/start.sh dev "$@"
