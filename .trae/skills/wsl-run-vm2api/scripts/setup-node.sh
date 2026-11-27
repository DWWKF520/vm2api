#!/usr/bin/env bash
# 安装 Node 24 到 $HOME/opt/node（WSL 原生盘），已安装则直接退出。
set -euo pipefail

NODE_BIN="$HOME/opt/node/bin/node"

if [ -x "$NODE_BIN" ]; then
  major=$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')
  if [ "$major" -ge 22 ]; then
    echo "node already installed: $("$NODE_BIN" -v)"
    exit 0
  fi
fi

mkdir -p "$HOME/opt"
cd "$HOME/opt"
pkg=$(curl -fsSL https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt | grep -o 'node-v[0-9.]*-linux-x64.tar.xz' | head -1)
echo "downloading $pkg"
curl -fsSL -o node.tar.xz "https://nodejs.org/dist/latest-v24.x/$pkg"
tar -xJf node.tar.xz
rm -rf node
mv "${pkg%.tar.xz}" node
rm -f node.tar.xz

"$NODE_BIN" -v
