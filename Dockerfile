# DefRM Signal Gateway
# Bun runtime + signal-cli (Java)
# Deploy on Railway with a persistent volume mounted at /data

FROM oven/bun:1

# Install Java (required by signal-cli), wget, and jq (for GitHub API parsing)
RUN apt-get update && apt-get install -y \
    openjdk-21-jre-headless \
    wget \
    jq \
    && rm -rf /var/lib/apt/lists/*

# Install latest signal-cli automatically from GitHub releases
RUN VERSION=$(wget -qO- "https://api.github.com/repos/AsamK/signal-cli/releases/latest" \
        | jq -r '.tag_name' | tr -d 'v') \
    && wget -q "https://github.com/AsamK/signal-cli/releases/download/v${VERSION}/signal-cli-${VERSION}-Linux.tar.gz" \
    && tar -xzf "signal-cli-${VERSION}-Linux.tar.gz" -C /opt/ \
    && ln -s "/opt/signal-cli-${VERSION}/bin/signal-cli" /usr/local/bin/signal-cli \
    && rm "signal-cli-${VERSION}-Linux.tar.gz"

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
