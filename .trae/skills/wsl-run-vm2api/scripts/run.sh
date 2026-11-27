#!/usr/bin/env bash
# 在 WSL 中原生盘运行 vm2api 控制面（默认 SQLite，无需 PostgreSQL/Redis）。
set -euo pipefail

export PATH="$HOME/opt/node/bin:$PATH"
# DrvFs(/mnt/c) 不支持 unix socket，DB 与 api-kernel 的 socket/token 放 WSL 原生盘。
# 需要沿用已有数据目录时，在调用前设置 KIN_DATA_DIR 即可覆盖默认值。
export KIN_DATA_DIR="${KIN_DATA_DIR:-$HOME/.vm2api/data}"
export KIN_API_KERNEL_SOCK="${KIN_API_KERNEL_SOCK:-$HOME/.vm2api/run/api-kernel.sock}"
export KIN_API_KERNEL_TOKEN="${KIN_API_KERNEL_TOKEN:-$HOME/.vm2api/run/api-kernel.token}"
mkdir -p "$KIN_DATA_DIR" "$(dirname "$KIN_API_KERNEL_SOCK")"

repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)
cd "$repo"
exec node --env-file=.env src/server.mjs
