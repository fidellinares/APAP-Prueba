#!/usr/bin/env bash
set -euo pipefail

export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-apap-$(python -c 'import secrets; print(secrets.token_hex(5))')}"
export QA_PASSWORD="${QA_PASSWORD:-$(python -c 'import secrets; print(secrets.token_urlsafe(24))')}"
export QA_JWT_SECRET="${QA_JWT_SECRET:-$(python -c 'import secrets; print(secrets.token_hex(32))')}"
export QA_HOST_REPORT_DIR="${QA_HOST_REPORT_DIR:-./reports}"
mkdir -p "$QA_HOST_REPORT_DIR"

cleanup() {
  local status=$?
  trap - EXIT
  if (( status != 0 )); then docker compose logs sut >"$QA_HOST_REPORT_DIR/compose-sut.log" || true; fi
  docker compose down --volumes --remove-orphans || { if (( status == 0 )); then status=1; fi; }
  exit "$status"
}
trap cleanup EXIT

docker compose build sut static
docker compose run --rm --no-deps static
docker compose up --wait --wait-timeout 35 sut

status=0
docker compose run --rm --no-deps playwright || status=1
docker compose run --rm --no-deps locust || status=1
docker compose run --rm --no-deps harness || status=1
docker compose run --rm --no-deps evals || status=1
docker compose run --rm --no-deps mcp || status=1
exit "$status"
