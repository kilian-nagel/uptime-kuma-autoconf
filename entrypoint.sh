#!/usr/bin/env sh

set -e

PORT="${UPTIME_KUMA_PORT:-${PORT:-3001}}"

# Start the real uptime-kuma server in the background.
node server/server.js &
SERVER_PID=$!

# Forward termination signals to the uptime-kuma process.
trap 'kill -TERM "$SERVER_PID" 2>/dev/null' TERM INT

# Wait until the uptime-kuma server starts then we execute autosetup of the app (database, admin user and probes)
(
  echo "[entrypoint] Waiting for Uptime Kuma to listen on :${PORT} ..."
  i=0
  until node -e "require('net').connect(${PORT}, '127.0.0.1').on('connect', () => process.exit(0)).on('error', () => process.exit(1))" 2>/dev/null; do
    i=$((i + 1))
    if [ "$i" -ge 120 ]; then
      echo "[entrypoint] Server did not come up in time, skipping auto-setup."
      exit 0
    fi
    sleep 1
  done
  echo "[entrypoint] Server is up, running auto-setup ..."
  node /app/setup.js || echo "[entrypoint] auto-setup failed (see errors above); server left running."
) &

wait "$SERVER_PID"
