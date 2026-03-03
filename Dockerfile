# DefRM Signal Gateway
# Bun runtime + signal-cli (Java)
# Deploy on Railway with a persistent volume mounted at /data

FROM oven/bun:1

# Install Java, curl, and jq
RUN apt-get update && apt-get install -y \
    openjdk-21-jre-headless \
    curl \
    jq \
    && rm -rf /var/lib/apt/lists/*

# Install latest signal-cli — get actual download URL from GitHub API assets
RUN DOWNLOAD_URL=$(curl -fsSL \
        -H "Accept: application/vnd.github+json" \
        "https://api.github.com/repos/AsamK/signal-cli/releases/latest" \
        | jq -r '.assets[] | select(.name | (contains("Linux") and endswith(".tar.gz"))) | .browser_download_url' \
        | head -1) \
    && echo "Downloading: ${DOWNLOAD_URL}" \
    && curl -fsSL -o signal-cli.tar.gz "${DOWNLOAD_URL}" \
    && tar -xzf signal-cli.tar.gz -C /opt/ \
    && SIGNAL_DIR=$(ls /opt/ | grep signal-cli | head -1) \
    && ln -s "/opt/${SIGNAL_DIR}/bin/signal-cli" /usr/local/bin/signal-cli \
    && rm signal-cli.tar.gz

WORKDIR /app

COPY gateway.ts .

# /data is where Signal keys live — mount a Railway volume here
# so keys survive deployments and restarts
ENV SIGNAL_DATA_DIR=/data
ENV SIGNAL_CLI_PATH=/usr/local/bin/signal-cli
ENV PORT=9999

EXPOSE 9999

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD wget -qO- http://localhost:9999/status >/dev/null || exit 1

CMD ["bun", "run", "gateway.ts"]
