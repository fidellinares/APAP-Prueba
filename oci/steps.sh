#!/usr/bin/env bash
set -euo pipefail

run_id="${OCI_BUILD_RUN_ID:-${QA_RUN_ID:?Set QA_RUN_ID for a self-hosted run}}"
run_key="$(printf '%s' "$run_id" | sha256sum | cut -c1-16)"
export COMPOSE_PROJECT_NAME="apap-${run_key}"
export QA_HOST_REPORT_DIR="./reports/oci-${run_key}"
mkdir -p "$QA_HOST_REPORT_DIR"

# Compose interpolation also runs for client-only commands and teardown.
if [[ "${1:-}" == failure || "${1:-}" == publish ]]; then
  export QA_PASSWORD="${QA_PASSWORD:-unused-until-cleanup}"
  export QA_JWT_SECRET="${QA_JWT_SECRET:-unused-until-cleanup}"
else
  : "${QA_PASSWORD:?Inject the synthetic password from Vault}"
  : "${QA_JWT_SECRET:?Inject the ephemeral signing key from Vault}"
fi

bundle() {
  tar -C "$QA_HOST_REPORT_DIR" -czf qa-reports.tgz .
}

upload() {
  local outcome="$1"
  : "${OCI_REPORT_BUCKET:?Configure a private Object Storage bucket}"
  oci --auth "${OCI_CLI_QA_AUTH:-instance_principal}" os object put \
    --bucket-name "$OCI_REPORT_BUCKET" --file qa-reports.tgz \
    --name "qa/${run_key}/${outcome}.tar.gz" --force
}

case "${1:-}" in
  static) docker compose run --build --rm --no-deps static ;;
  start)
    docker compose build sut
    docker compose up --wait --wait-timeout 35 sut
    ;;
  playwright|locust) docker compose run --rm --no-deps "$1" ;;
  ai)
    status=0
    for service in harness evals mcp; do docker compose run --rm --no-deps "$service" || status=1; done
    exit "$status"
    ;;
  publish)
    bundle
    upload success
    docker compose down --volumes --remove-orphans
    ;;
  failure)
    if ! docker compose logs --no-color sut >"$QA_HOST_REPORT_DIR/compose-sut.log" 2>&1; then
      echo "SUT logs unavailable; preserving the compose diagnostic." >&2
    fi
    if bundle; then upload failure || echo "Upload failed; archive remains in the workspace." >&2; fi
    docker compose down --volumes --remove-orphans
    ;;
  *) echo "Use: oci/steps.sh static|start|playwright|locust|ai|publish|failure" >&2; exit 2 ;;
esac
