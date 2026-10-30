#!/bin/bash

# Development-first startup script for the Tailscale Network Dashboard.
#
# Unlike docker-start.sh (which bakes code into an image), this runs the
# repo live inside the container:
#   - ./client, ./server, ./shared ... are bind-mounted, so edits apply
#     immediately (Vite HMR in the browser, tsx --watch restart for the
#     backend) with NO `docker compose build` step;
#   - node_modules lives in a named volume (container-native binaries);
#   - browser-entered Tailscale credentials are persisted (0600) into the
#     dev-app-data volume, so code changes, backend restarts, and even
#     `docker compose down` never log you out.
#
# If hot-reload ever stops picking up host file changes, re-run with
# VITE_FILE_POLL=1 (falls back to polling instead of fs events).

set -e

# Check if Docker is available
if ! command -v docker &> /dev/null; then
    echo "❌ Docker not found. Please install Docker first."
    exit 1
fi

# --- Find a free host port, incrementing until one is available ---
DEFAULT_HOST_PORT="${HOST_PORT:-5000}"
MAX_PORT_ATTEMPTS=100

# Guard against non-numeric HOST_PORT values (would break arithmetic below)
if ! [[ "$DEFAULT_HOST_PORT" =~ ^[0-9]+$ ]]; then
    echo "⚠️  Ignoring non-numeric HOST_PORT='$DEFAULT_HOST_PORT', using 5000."
    DEFAULT_HOST_PORT=5000
fi

port_in_use() {
    local port="$1"
    if command -v python3 &> /dev/null; then
        python3 -c "import socket,sys; sys.exit(0 if socket.socket().connect_ex(('127.0.0.1', $port)) == 0 else 1)" 2>/dev/null
        return $?
    else
        # bash /dev/tcp fallback (no external dependencies)
        (echo > "/dev/tcp/127.0.0.1/$port") 2>/dev/null
        return $?
    fi
}

HOST_PORT="$DEFAULT_HOST_PORT"
attempts=0
while port_in_use "$HOST_PORT"; do
    echo "⚠️  Port $HOST_PORT is already occupied, trying $((HOST_PORT + 1))..."
    HOST_PORT=$((HOST_PORT + 1))
    attempts=$((attempts + 1))
    if [ "$attempts" -ge "$MAX_PORT_ATTEMPTS" ]; then
        echo "❌ No free port found after $MAX_PORT_ATTEMPTS attempts starting from $DEFAULT_HOST_PORT."
        exit 1
    fi
done
export HOST_PORT

echo "🛠️  Starting Tailscale Network Dashboard (DEV MODE) on port $HOST_PORT"
echo "================================================="

# Create .env file if it doesn't exist
if [ ! -f .env ]; then
    echo "📄 Creating .env file from template..."
    cp .env.example .env
    echo "✅ Created .env file"
    echo ""
fi

echo "🚀 Starting container (live source, no image build)..."
docker compose -p tailscalevisualizer-dev -f docker-compose.dev.yml up -d

if [ $? -eq 0 ]; then
    echo ""
    echo "✅ Dashboard is running in DEV MODE!"
    echo "🌐 Access at: http://localhost:$HOST_PORT"
    echo "📊 Metrics at: http://localhost:$HOST_PORT/metrics"
    echo ""
    echo "💡 Edit files locally — the browser hot-reloads, the backend auto-restarts."
    echo "   Browser-entered Tailscale credentials persist across restarts."
    echo ""
    echo "📋 Commands:"
    echo "   Stop:     docker compose -p tailscalevisualizer-dev -f docker-compose.dev.yml down"
    echo "   Logs:     docker compose -p tailscalevisualizer-dev -f docker-compose.dev.yml logs -f"
    echo "   Restart:  docker compose -p tailscalevisualizer-dev -f docker-compose.dev.yml restart"
    echo "   Wipe dev data (incl. saved credentials): docker volume rm tailscalevisualizer-dev_dev-app-data"
    echo "   Rebuild:  not needed for code changes (bind-mounted). Run only after Dockerfile/dev image changes."
else
    echo "❌ Failed to start container"
    exit 1
fi
