#!/usr/bin/env bash
# Starts the Dagger engine of a self-hosted CI machine and points the rest of
# the job at it.
#
# The engine that the Dagger CLI starts by itself keeps the cache volumes
# (Cargo's `target/` directories) in the same store as its image layers, and
# empties that store when less than 20% of the disk is free. On the Hetzner
# machines (300 GB, shared with atomic-saas) that is 61 GB, which nearly every
# run crossed: on 2027-01-01 one sweep threw away 40 GB, and the next run
# compiled all Rust dependencies again. It also starts empty after every Dagger
# upgrade. Here the cache volumes live in a Docker volume of their own, with
# their own limit, and survive both.
set -euo pipefail

version=${1:?usage: ci-dagger-engine.sh <dagger version>}
name=atomic-ci-engine
image=registry.dagger.io/engine:v$version

# capacityBytes: Dagger keeps the cache volumes under 80% of it, so 72 GB, and
# drops the least recently used volume first.
# The mirror is the one the Dagger CLI configures: Docker Hub limits pulls.
config='{
  "gc": { "maxUsedSpace": "35GB", "minFreeSpace": "15GB", "reservedSpace": "10GB" },
  "cacheVolumes": { "dir": "/cache-volumes", "capacityBytes": 90000000000 },
  "registries": { "docker.io": { "mirrors": ["mirror.gcr.io"] } }
}'
wanted=$(printf '%s' "$image$config" | sha256sum | cut -c1-16)

# Two runners can share a machine: one of them starts the engine. Replacing it
# after a change here or a new version breaks a job the other one is running.
exec 9>"/tmp/$name.lock"
chmod a+rw "/tmp/$name.lock" 2>/dev/null || true
flock -w 300 9

running=$(docker inspect "$name" --format '{{.State.Running}} {{index .Config.Labels "atomic.config"}}' 2>/dev/null || true)
if [ "$running" != "true $wanted" ]; then
  docker rm -f "$name" >/dev/null 2>&1 || true
  # The image layers start empty with a new version; the cache volumes stay.
  docker volume ls -q --filter "name=^$name-state-" | grep -vx "$name-state-v$version" |
    xargs -r docker volume rm >/dev/null || true
  docker create --name "$name" --restart always --privileged \
    --label "atomic.config=$wanted" \
    -v "$name-state-v$version:/var/lib/dagger" -v "$name-cache-volumes:/cache-volumes" \
    "$image" --debug >/dev/null
  # Copied in, not mounted: the checkout it would come from is replaced by jobs.
  tmp=$(mktemp -d)
  printf '%s\n' "$config" > "$tmp/engine.json"
  chmod 644 "$tmp/engine.json"
  docker cp -q "$tmp/engine.json" "$name:/etc/dagger/engine.json"
  rm -rf "$tmp"
  docker start "$name" >/dev/null
fi

docker exec "$name" df -h /cache-volumes | tail -1
echo "_EXPERIMENTAL_DAGGER_RUNNER_HOST=docker-container://$name" >> "$GITHUB_ENV"
