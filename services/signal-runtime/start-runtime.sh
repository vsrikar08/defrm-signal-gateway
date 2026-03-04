#!/usr/bin/env bash

set -euo pipefail

SIGNAL_CLI_BIN="${SIGNAL_CLI_BIN:-signal-cli}"
SIGNAL_CLI_CONFIG_DIR="${SIGNAL_CLI_CONFIG_DIR:-/var/lib/signal-cli}"
SIGNAL_CLI_HTTP_BIND="${SIGNAL_CLI_HTTP_BIND:-0.0.0.0}"
SIGNAL_CLI_HTTP_PORT="${SIGNAL_CLI_HTTP_PORT:-8080}"
SIGNAL_CLI_EXTRA_ARGS="${SIGNAL_CLI_EXTRA_ARGS:-}"

mkdir -p "${SIGNAL_CLI_CONFIG_DIR}"

args=(
  "--config=${SIGNAL_CLI_CONFIG_DIR}"
  "daemon"
  "--http=${SIGNAL_CLI_HTTP_BIND}:${SIGNAL_CLI_HTTP_PORT}"
)

if [[ -n "${SIGNAL_CLI_EXTRA_ARGS}" ]]; then
  # shellcheck disable=SC2206
  extra_args=( ${SIGNAL_CLI_EXTRA_ARGS} )
  args+=( "${extra_args[@]}" )
fi

exec "${SIGNAL_CLI_BIN}" "${args[@]}"
