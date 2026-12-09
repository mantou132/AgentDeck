FROM debian:trixie-slim

ARG TARGETARCH
ARG AGENTDECKD_VERSION=latest

ENV DEBIAN_FRONTEND=noninteractive
ENV DISPLAY=:99
ENV ENABLE_BROWSER=1
ENV B4A_MAX_TABS=5
ENV AGENTS=free
ENV HOME=/home/sandbox
ENV PATH="/home/sandbox/.local/bin:${PATH}"

# Core tools, Xvfb virtual screen, Chromium, CJK fonts, Python, Node.js 22, and agentdeckd
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    ffmpeg \
    fonts-noto-cjk \
    fonts-wqy-zenhei \
    gh \
    git \
    imagemagick \
    jq \
    pandoc \
    poppler-utils \
    procps \
    python3 \
    python3-pip \
    unzip \
    wget \
    xvfb \
    zip \
    chromium \
    && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && npm install -g "agentdeckd@${AGENTDECKD_VERSION}" \
    && npm cache clean --force \
    && rm -rf /var/lib/apt/lists/*

# Install browser4agent CLI + Chrome extension (matching target arch)
# Restore the public extension key stripped for Chrome Web Store packaging so
# `--load-extension` keeps the deterministic ID allowed by Native Messaging.
RUN set -eu; \
    B4A_PUBKEY="MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAmf/ivxXaTn26G0cUSJRIkrryI6guRbdZx8AFSbm3BAMfkYT6snslh+sCO9jTedmnfHSgtQr/3pfMK/9CEVuuH4vFhqb5kN3KQHHtrQZBPIKmb0ukSL/62bn2CW1B02BFRA0q/1yKeHG00cZFOoZPfaOE+YRWwc7Krf4k1/IKS330SoatdSOnuISvNJoVCClGEJg8vXWrrKCC4kx8sJxyUH5vBVlpYbWiTQsXxMana7BVB7L+r7VLZ6kjpX0n6SoW+eBgZOLBj220H2qCvlyjUqeueUZK18DNG1Y0JO8iMSjuL6NV1VE1vcXYrT3GueMKYe8lOiTWmb+YOCvkljVZtwIDAQAB"; \
    case "${TARGETARCH}" in \
      amd64) B4A_ARCH="x86_64-unknown-linux-gnu" ;; \
      arm64) B4A_ARCH="aarch64-unknown-linux-gnu" ;; \
      *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    mkdir -p /opt/browser4agent-ext /etc/chromium/native-messaging-hosts; \
    curl -fsSL "https://github.com/mantou132/browser4agent/releases/latest/download/browser4agent-${B4A_ARCH}.tar.gz" \
      | tar -xz -C /usr/local/bin; \
    chmod +x /usr/local/bin/browser4agent; \
    curl -fsSL "https://github.com/mantou132/browser4agent/releases/latest/download/extension-chrome.zip" \
      -o /tmp/extension-chrome.zip; \
    unzip -q /tmp/extension-chrome.zip -d /opt/browser4agent-ext; \
    rm -f /tmp/extension-chrome.zip; \
    jq --arg key "${B4A_PUBKEY}" '.key = $key' /opt/browser4agent-ext/manifest.json \
      > /opt/browser4agent-ext/manifest.json.tmp; \
    mv /opt/browser4agent-ext/manifest.json.tmp /opt/browser4agent-ext/manifest.json; \
    cat <<'EOF' > /etc/chromium/native-messaging-hosts/browser4agent.json
{
  "name": "browser4agent",
  "description": "Browser for AI Agent",
  "path": "/usr/local/bin/browser4agent",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://kaanjpgabaklepokebpdojepkccmbpng/",
    "chrome-extension://cddjomjjojijahpjngcfebapepdecaff/",
    "chrome-extension://kgofhkkibnooojbchfppjblmajdcboib/"
  ]
}
EOF

# Unprivileged sandbox user and default workspace template
RUN useradd -m -u 1000 -s /bin/bash sandbox \
    && mkdir -p /workspace /opt/playground /opt/agentdeck-prebuilt \
    && chown -R sandbox:sandbox /workspace /home/sandbox /opt/agentdeck-prebuilt

COPY AGENTS.md /opt/playground/AGENTS.md
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

USER sandbox
WORKDIR /workspace

# Pre-install the built-in `free` agent (managed opencode binary) into /opt/agentdeck-prebuilt
# so it survives a fresh tmpfs /home/sandbox at runtime without re-downloading.
RUN agentdeckd agent open free --version \
    && mkdir -p /opt/agentdeck-prebuilt/agents/opencode \
    && mv /home/sandbox/.local/share/agentdeck/agents/opencode/install /opt/agentdeck-prebuilt/agents/opencode/install \
    && if [ -f /home/sandbox/.local/share/agentdeck/registry.json ]; then \
         mv /home/sandbox/.local/share/agentdeck/registry.json /opt/agentdeck-prebuilt/registry.json; \
       fi \
    && rm -rf /home/sandbox/.local/share/agentdeck

ENTRYPOINT ["/entrypoint.sh"]
