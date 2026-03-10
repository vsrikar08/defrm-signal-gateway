FROM ghcr.io/asamk/signal-cli:latest

ENTRYPOINT []

USER root

RUN mkdir -p /var/lib/apt/lists/partial \
  && apt-get update \
  && apt-get install -y --no-install-recommends python3 ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY runtime_server.py /app/runtime_server.py

ENV SIGNAL_CLI_BIN=/opt/signal-cli/bin/signal-cli
ENV SIGNAL_CLI_CONFIG_DIR=/var/lib/signal-cli
ENV PORT=8080
ENV PYTHONDONTWRITEBYTECODE=1

EXPOSE 8080

CMD ["python3", "/app/runtime_server.py"]
