#!/usr/bin/env sh
set -eu

base_url="${LITELLM_BASE_URL:-http://127.0.0.1:${HOST_PORT:-4000}}"
master_key="${LITELLM_MASTER_KEY:?set LITELLM_MASTER_KEY before running the smoke test}"
python_bin="${PYTHON_BIN:-python3}"

authenticated_request() {
  printf 'Authorization: Bearer %s\n' "$master_key" | curl -fsS -H @- "$@"
}

curl -fsS "$base_url/health/readiness" >/dev/null

models="$(authenticated_request "$base_url/v1/models")"
printf '%s\n' "$models" | "$python_bin" -c '
import json, sys
if not any(model["id"] == "glm-5.3" for model in json.load(sys.stdin)["data"]):
    sys.exit("glm-5.3 is missing from /v1/models")
'

completion="$(authenticated_request \
  -H "Content-Type: application/json" \
  "$base_url/v1/chat/completions" \
  -d '{
    "model": "glm-5.3",
    "messages": [{"role": "user", "content": "Reply with only the word ok."}],
    "max_tokens": 64,
    "temperature": 0
  }')"
printf '%s\n' "$completion" | "$python_bin" -c '
import json, sys
if not json.load(sys.stdin).get("choices"):
    sys.exit("glm-5.3 returned no completion choices")
'

printf 'smoke checks passed\n'
