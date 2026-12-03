#!/usr/bin/env bash
# Run on an Ubuntu CI runner with Docker, curl and Python 3.
set -euo pipefail
root=$(git rev-parse --show-toplevel)
test_dir=$(mktemp -d)
proxy="$test_dir/proxy"
ui="$test_dir/ui"
assets="$test_dir/assets"
server_pid=
cleanup() {
  if [[ $server_pid ]]; then kill "$server_pid" 2>/dev/null || true; fi
  sudo docker compose --project-directory "$ui" down --volumes 2>/dev/null || true
  docker compose --project-directory "$proxy" down --volumes 2>/dev/null || true
  sudo rm -rf -- "$test_dir"
}
trap cleanup EXIT
mkdir -p "$assets/scripts" "$proxy"
cp "$root"/scripts/{install-release.sh,install-existing.sh,existing-discover.py,existing-preflight.cjs} "$assets/scripts/"
cp "$root/docker-compose.existing.yml" "$assets/"

cat >"$proxy/compose.yaml" <<'YAML'
services:
  db:
    image: postgres:16-alpine
    environment:
      POSTGRES_USER: litellm
      POSTGRES_PASSWORD: local-ci-fixture
      POSTGRES_DB: litellm
    healthcheck:
      test: [CMD, pg_isready, -U, litellm]
      interval: 2s
      retries: 15
  litellm:
    image: ghcr.io/berriai/litellm:v1.112.1
    depends_on:
      db: {condition: service_healthy}
    environment:
      DATABASE_URL: postgresql://litellm:local-ci-fixture@db:5432/litellm
      LITELLM_MASTER_KEY: sk-installer-ci-fixture
      UI_PASSWORD: installer-ci-dashboard
      STORE_MODEL_IN_DB: "True"
    ports: ["127.0.0.1:18786:4000"]
    volumes:
      - ./config.yaml:/app/config.yaml:ro
    command: [--config, /app/config.yaml, --host, 0.0.0.0, --port, "4000"]
    healthcheck:
      test: [CMD, python, -c, "import urllib.request; urllib.request.urlopen('http://127.0.0.1:4000/health/readiness')"]
      interval: 3s
      retries: 40
YAML
cat >"$proxy/config.yaml" <<'YAML'
model_list:
  - model_name: existing-ci-model
    litellm_params:
      model: openai/gpt-4o-mini
      api_key: local-ci-fixture
      mock_response: Hello from stock LiteLLM.
YAML

docker build -t ghcr.io/j0taaa/litellm-huawei-ui:installer-ci "$root/ui"
docker compose --project-directory "$proxy" up -d --wait --wait-timeout 180
team=$(curl -fsS http://127.0.0.1:18786/team/new -H 'Authorization: Bearer sk-installer-ci-fixture' \
  -H 'Content-Type: application/json' -d '{"team_alias":"Existing CI team"}' | python3 -c 'import json,sys; print(json.load(sys.stdin)["team_id"])')
python3 -m http.server 18785 --bind 127.0.0.1 --directory "$assets" >"$test_dir/http.log" 2>&1 &
server_pid=$!
container=$(docker compose --project-directory "$proxy" ps --quiet litellm)
for pass in install rerun; do
  curl -fsS --retry 5 --retry-connrefused http://127.0.0.1:18785/scripts/install-release.sh |
    sudo BASE_URL=http://127.0.0.1:18785 IMAGE_TAG=installer-ci UI_PORT=18787 LITELLM_CONTAINER="$container" \
      bash -s -- --existing --non-interactive --install-dir "$ui"
  printf 'Completed %s\n' "$pass"
done
python3 - "$team" <<'PY'
import http.cookiejar
import json
import sys
import urllib.request

base = "http://127.0.0.1:18787"
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))

def request(path, data=None):
    body = json.dumps(data).encode() if data is not None else None
    req = urllib.request.Request(base + path, data=body, headers={"Content-Type": "application/json", "Origin": base})
    with opener.open(req, timeout=15) as response:
        return json.load(response)

assert request("/api/login", {"username":"admin", "password":"installer-ci-dashboard"})["userRole"] == "proxy_admin"
assert request("/api/capabilities") == {"huaweiCallback":"inactive"}
assert any(team["team_id"] == sys.argv[1] for team in request("/api/teams"))
assert any(model["model_name"] == "existing-ci-model" for model in request("/api/models")["data"])
PY
sudo docker compose --project-directory "$ui" down --volumes
test "$(docker compose --project-directory "$proxy" ps --quiet litellm)" = "$container"
curl -fsS http://127.0.0.1:18786/health/readiness >/dev/null
