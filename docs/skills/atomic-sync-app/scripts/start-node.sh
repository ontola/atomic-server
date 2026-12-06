#!/bin/sh
# Starts a local AtomicServer on port 9883 as the always-on node for
# development, unless one already answers there. Data goes to ./.atomic-node.
# Uses the released binary for this platform, or Docker where there is none.
set -eu

PORT="${ATOMIC_PORT:-9883}"
DIR="${ATOMIC_NODE_DIR:-.atomic-node}"
URL="http://localhost:$PORT"

up() { [ "$(curl -s -o /dev/null -w '%{http_code}' -m 3 "$URL/" || true)" = "200" ]; }

if up; then
  echo "A node already answers at $URL"
  exit 0
fi

mkdir -p "$DIR"

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) ASSET="atomic-server-x86_64-unknown-linux-musl" ;;
  Linux-aarch64 | Linux-arm64) ASSET="atomic-server-aarch64-unknown-linux-musl" ;;
  Darwin-arm64) ASSET="atomic-server-aarch64-apple-darwin.tar.gz" ;;
  *) ASSET="" ;;
esac

if [ -n "$ASSET" ]; then
  BIN="$DIR/atomic-server"
  if [ ! -x "$BIN" ]; then
    echo "Downloading $ASSET"
    BASE="https://github.com/ontola/atomic-server/releases/latest/download"
    case "$ASSET" in
      *.tar.gz) curl -fsSL "$BASE/$ASSET" | tar -xz -C "$DIR" ;;
      *) curl -fsSL -o "$BIN" "$BASE/$ASSET" ;;
    esac
    chmod +x "$BIN"
  fi
  # ATOMIC_IP=0.0.0.0: some containers have no IPv6, which the default needs.
  ATOMIC_IP="${ATOMIC_IP:-0.0.0.0}" \
    ATOMIC_DATA_DIR="$DIR/data" ATOMIC_CONFIG_DIR="$DIR/config" \
    nohup "$BIN" --port "$PORT" >"$DIR/server.log" 2>&1 &
elif command -v docker >/dev/null 2>&1; then
  docker run -d --name atomic-node -p "$PORT:80" \
    -v atomic-storage:/atomic-storage ghcr.io/ontola/atomic-server >/dev/null
else
  echo "No released binary for this platform and no Docker." >&2
  echo "See https://docs.atomicdata.dev/atomicserver/installation.html" >&2
  exit 1
fi

# Wait for HTTP 200, not for the port: the server listens before it is ready.
i=0
while ! up; do
  i=$((i + 1))
  if [ "$i" -gt 60 ]; then
    echo "The node did not answer at $URL; see $DIR/server.log" >&2
    exit 1
  fi
  sleep 1
done
echo "Node running at $URL (data in $DIR)"
