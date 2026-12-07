#!/usr/bin/env bash
# A reconnect asks for events the buffer no longer holds (O3, O10).
#
# A dropped socket reconnects in about 250ms, too soon for the buffer to move
# past it, so a gap needs all three knobs: drop the socket, stay unreachable,
# and keep a tiny buffer. Restarts the simulator with them, runs the check, and
# puts it back however the check turns out.
set -euo pipefail
cd "$(dirname "$0")/.."

SIM=http://localhost:5002

curl -sf localhost:3000 >/dev/null || { echo "web is not up -- run: cd web && pnpm dev"; exit 1; }

restore() { docker compose up -d simulator >/dev/null 2>&1 || true; }
trap restore EXIT

echo "restarting the simulator with SOCKET_KILL_MS=2500 SOCKET_REJECT_MS=6000 REPLAY_BUFFER_SIZE=2"
SOCKET_KILL_MS=2500 SOCKET_REJECT_MS=6000 REPLAY_BUFFER_SIZE=2 \
  docker compose up -d simulator >/dev/null
for _ in $(seq 1 30); do curl -sf $SIM/health >/dev/null && break; sleep 0.5; done

cd web && pnpm exec playwright test e2e/gap.spec.ts
