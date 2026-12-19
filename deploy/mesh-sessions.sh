#!/bin/sh
# Start a mesh host with the HTTPS session API, core dumps off. For pm2 or a shell:
#   pm2 start deploy/mesh-sessions.sh --name mesh-sessions
# (systemd: use deploy/mesh-sessions.service, which sets LimitCORE=0 itself).
ulimit -c 0 || { echo "cannot turn core dumps off" >&2; exit 1; }
: "${MESH_SESSIONS:=127.0.0.1:8790}"
: "${MESH_SESSION_SCRATCH:=/dev/shm}"
export MESH_SESSIONS MESH_SESSION_SCRATCH
exec node "$(dirname "$0")/../host.mjs"
