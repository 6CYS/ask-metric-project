#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
# 仅用显式提供的真实问题发起一次问数并回读历史，不直接调用模型。
exec .venv/bin/python scripts/check.py chat
