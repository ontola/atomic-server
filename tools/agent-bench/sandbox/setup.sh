#!/usr/bin/env bash
# Prepares the Docker sandbox for agent-bench's bash variant:
#   1. builds the image (Dockerfile next to this script);
#   2. creates an --internal bridge network: containers on it have no route
#      out of the subnet and no external DNS;
#   3. with --lock-port PORT (needs root, or sudo): firewalls the host side of
#      that bridge so a container reaches only PORT on the gateway address.
#      Without it a container can reach every host service that listens on
#      0.0.0.0, through the gateway address.
# Prints the gateway address; start the bench server on it (ATOMIC_IP).
#
#   tools/agent-bench/sandbox/setup.sh [--lock-port 9917]
#
# Env: ATOMIC_BENCH_SANDBOX_IMAGE (agent-bench-sandbox),
# ATOMIC_BENCH_SANDBOX_NETWORK (agent-bench), ATOMIC_BENCH_SANDBOX_SUBNET
# (172.31.250.0/24; the gateway is its .1).
set -euo pipefail

IMAGE=${ATOMIC_BENCH_SANDBOX_IMAGE:-agent-bench-sandbox}
NETWORK=${ATOMIC_BENCH_SANDBOX_NETWORK:-agent-bench}
SUBNET=${ATOMIC_BENCH_SANDBOX_SUBNET:-172.31.250.0/24}
GATEWAY=${SUBNET%.*}.1
BRIDGE=agentbench0
LOCK_PORT=

while [ $# -gt 0 ]; do
  case "$1" in
    --lock-port) LOCK_PORT=${2:?--lock-port needs a port}; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

docker build --quiet --tag "$IMAGE" "$HERE" >&2

if ! docker network inspect "$NETWORK" >/dev/null 2>&1; then
  docker network create --internal \
    --subnet "$SUBNET" --gateway "$GATEWAY" \
    --opt com.docker.network.bridge.name="$BRIDGE" \
    --opt com.docker.network.bridge.enable_icc=false \
    "$NETWORK" >&2
fi

if [ -n "$LOCK_PORT" ]; then
  SUDO=
  [ "$(id -u)" = 0 ] || SUDO=sudo
  # Idempotent: drop old copies of the two rules, then put ACCEPT before DROP.
  while $SUDO iptables -D INPUT -i "$BRIDGE" -p tcp --dport "$LOCK_PORT" -j ACCEPT 2>/dev/null; do :; done
  while $SUDO iptables -D INPUT -i "$BRIDGE" -j DROP 2>/dev/null; do :; done
  $SUDO iptables -I INPUT 1 -i "$BRIDGE" -j DROP
  $SUDO iptables -I INPUT 1 -i "$BRIDGE" -p tcp --dport "$LOCK_PORT" -j ACCEPT
  if command -v ip6tables >/dev/null; then
    while $SUDO ip6tables -D INPUT -i "$BRIDGE" -j DROP 2>/dev/null; do :; done
    $SUDO ip6tables -I INPUT 1 -i "$BRIDGE" -j DROP 2>/dev/null || true
  fi
fi

echo "$GATEWAY"
