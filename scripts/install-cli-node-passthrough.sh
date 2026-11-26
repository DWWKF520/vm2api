#!/bin/sh
# Install a passthrough-patched cli-node into one slot.
#
#   SLOT=kin-ccmax20 MODE=thinking sh scripts/install-cli-node-passthrough.sh
#   SLOT=kin-ccmax20 MODE=thinking PIN=<stock-sha256> sh scripts/install-cli-node-passthrough.sh
#
# Keeps the stock artifact as cli-node.stock in the slot's cli-home and writes the
# patched one in its place, then restarts the slot. Roll back with:
#   SLOT=kin-ccmax20 sh scripts/install-cli-node-passthrough.sh --rollback
set -eu

SLOT=${SLOT:?set SLOT (for example kin-ccmax20)}
MODE=${MODE:-thinking}
PIN=${PIN:-}
VM=${SLOT#kin-}
K=/home/kincli/.kin
HOSTHOME=${HOSTHOME:-/opt/vm2api/vms/$VM/cli-home/.kin}
HERE=$(cd "$(dirname "$0")" && pwd)

if [ "${1:-}" = "--rollback" ]; then
  [ -f "$HOSTHOME/cli-node.stock" ] || { echo "no stock copy at $HOSTHOME/cli-node.stock"; exit 1; }
  cp -f "$HOSTHOME/cli-node.stock" "$HOSTHOME/cli-node"
  chown 10001:987 "$HOSTHOME/cli-node"
  chmod 755 "$HOSTHOME/cli-node"
  docker restart "$SLOT" >/dev/null
  echo "rolled back $SLOT to stock: $(sha256sum "$HOSTHOME/cli-node" | cut -d' ' -f1)"
  exit 0
fi

[ -f "$HOSTHOME/cli-node.stock" ] || {
  echo "missing $HOSTHOME/cli-node.stock"
  echo "keep a stock copy first: cp -a $HOSTHOME/cli-node $HOSTHOME/cli-node.stock"
  exit 1
}

have=$(sha256sum "$HOSTHOME/cli-node.stock" | cut -d' ' -f1)
if [ -n "$PIN" ] && [ "$have" != "$PIN" ]; then
  echo "pin mismatch: stock is $have, expected $PIN"
  exit 2
fi

python3 "$HERE/patch-cli-node-passthrough.py" --input "$HOSTHOME/cli-node.stock" \
  --mode "$MODE" --output /tmp/cli-node.patched

docker cp /tmp/cli-node.patched "$SLOT:$K/cli-node"
# docker cp writes as root; the slot runs as 10001 and must keep that ownership.
chown 10001:987 "$HOSTHOME/cli-node"
chmod 755 "$HOSTHOME/cli-node"
docker restart "$SLOT" >/dev/null

echo "installed $MODE patch on $SLOT: $(sha256sum "$HOSTHOME/cli-node" | cut -d' ' -f1)"
