#!/usr/bin/env bash
set -euo pipefail

mkdir -p /workspace /home/sandbox/.config /home/sandbox/.local/share

# Link pre-installed `free` agent runtime (opencode) into $HOME so fresh tmpfs starts instantly.
# Keep the `install` directory itself writable on tmpfs so future runtime upgrades still succeed.
AGENTDECK_DATA="${HOME}/.local/share/agentdeck"
mkdir -p "${AGENTDECK_DATA}/agents/opencode/install"
if [ -d /opt/agentdeck-prebuilt/agents/opencode/install ]; then
  for entry in /opt/agentdeck-prebuilt/agents/opencode/install/*; do
    [ -e "${entry}" ] || continue
    target="${AGENTDECK_DATA}/agents/opencode/install/$(basename "${entry}")"
    rm -rf "${target}"
    ln -s "${entry}" "${target}"
  done
fi
if [ ! -e "${AGENTDECK_DATA}/registry.json" ] && [ -f /opt/agentdeck-prebuilt/registry.json ]; then
  cp /opt/agentdeck-prebuilt/registry.json "${AGENTDECK_DATA}/registry.json"
fi

# Seed default workspace instructions when /workspace is a fresh tmpfs
if [ ! -f /workspace/AGENTS.md ] && [ -f /opt/playground/AGENTS.md ]; then
  cp /opt/playground/AGENTS.md /workspace/AGENTS.md
fi

# Register user-level Native Messaging Host and agent skills (needed when $HOME is a fresh tmpfs)
browser4agent --setup skills >/tmp/browser4agent-setup.log 2>&1 || true

XVFB_PID=""
CHROME_PID=""

cleanup() {
  [ -n "${CHROME_PID}" ] && kill "${CHROME_PID}" 2>/dev/null || true
  [ -n "${XVFB_PID}" ] && kill "${XVFB_PID}" 2>/dev/null || true
}
trap cleanup EXIT TERM INT

if [ "${ENABLE_BROWSER:-1}" = "1" ]; then
  export DISPLAY="${DISPLAY:-:99}"
  SCREEN_RES="${SCREEN_RES:-1280x800x24}"

  Xvfb "${DISPLAY}" -screen 0 "${SCREEN_RES}" -nolisten tcp >/tmp/xvfb.log 2>&1 &
  XVFB_PID=$!

  # Wait briefly for Xvfb socket
  for _ in $(seq 1 30); do
    if [ -S "/tmp/.X11-unix/X${DISPLAY#:}" ]; then
      break
    fi
    sleep 0.1
  done

  mkdir -p /workspace/.chrome-profile
  chromium \
    --no-sandbox \
    --disable-gpu \
    --disable-dev-shm-usage \
    --disable-software-rasterizer \
    --window-size=1280,800 \
    --remote-debugging-port=9222 \
    --user-data-dir=/workspace/.chrome-profile \
    --load-extension=/opt/browser4agent-ext \
    --no-first-run \
    --no-default-browser-check \
    about:blank >/tmp/chromium.log 2>&1 &
  CHROME_PID=$!
fi

ARGS=()
[ -n "${PAIRING_ID:-}" ] && ARGS+=(--pairing-id "${PAIRING_ID}")
[ -n "${RELAY_URL:-}" ] && ARGS+=(--relay-url "${RELAY_URL}")
[ -n "${FEATURES:-}" ] && ARGS+=(--features "${FEATURES}")
[ -n "${AGENTS:-}" ] && ARGS+=(--agents "${AGENTS}")

exec agentdeckd run "${ARGS[@]}"
