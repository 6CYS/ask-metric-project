#!/usr/bin/env bash
set -euo pipefail
# 只管理已安装的独立场景单元，不查杀指定端口或其他 Python 进程。
exec systemctl restart ask-metric-scene.service
