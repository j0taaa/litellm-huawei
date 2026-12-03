#!/usr/bin/env bash
# Sourced by install-release.sh. All settings written here belong to Better UI.
# shellcheck disable=SC2154

existing_download() {
  curl -fsSL --retry 3 -o "$download_dir/${2:-${1##*/}}" "$base_url/$1"
}

existing_confirm() {
  local answer
  IFS= read -r -p "$1 [y/N] " answer </dev/tty || return 1
  [[ ${answer,,} == y || ${answer,,} == yes ]]
}

existing_options() {
  local caller_dir=$1
  local selected=${LITELLM_CONTAINER:-}
  local db_url=${UI_DATABASE_URL:-${DATABASE_URL:-}}
  local master=${LITELLM_MASTER_KEY:-}
  local base=${LITELLM_BASE_URL:-}
  local net=${LITELLM_NETWORK:-}
  local ui_url=${LITELLM_UI_URL:-}
  local storage=${LITELLM_STORE_MODEL_IN_DB:-}
  local db_file=${UI_DATABASE_URL_FILE:-${DATABASE_URL_FILE:-}}
  local master_file=${LITELLM_MASTER_KEY_FILE:-}
  local primary_port=${UI_PORT:-3002}
  local tty=false
  local -a detected containers
  if ! "$non_interactive" && ( : </dev/tty ) 2>/dev/null; then tty=true; fi

  if [[ $db_file ]]; then
    [[ $db_file == /* ]] || db_file=$caller_dir/$db_file
    db_url=$(read_secret 'PostgreSQL URL' '' "$db_file")
  fi
  if [[ $master_file ]]; then
    [[ $master_file == /* ]] || master_file=$caller_dir/$master_file
    master=$(read_secret 'LiteLLM master key' '' "$master_file")
  fi

  if [[ $selected || ! $base ]]; then
    if ! command -v python3 >/dev/null; then
      apt-get update >&2
      apt_install python3 >&2
    fi
    existing_download scripts/existing-discover.py
    if [[ ! $selected ]]; then
      mapfile -t containers < <(python3 "$download_dir/existing-discover.py" '' '')
      if (( ${#containers[@]} == 1 )) && [[ ${containers[0]} ]]; then
        selected=${containers[0]}
      elif (( ${#containers[@]} > 1 )); then
        if ! $tty; then
          die 'Multiple LiteLLM containers found. Set LITELLM_CONTAINER, or supply connection settings explicitly.'
        fi
        printf 'LiteLLM containers found:\n'
        printf '  %s\n' "${containers[@]}"
        IFS= read -r -p 'Container name (Enter for manual settings): ' selected </dev/tty || die 'Could not read the container name.'
      fi
    fi
    if [[ $selected ]]; then
      mapfile -d '' -t detected < <(
        UI_DATABASE_URL=$db_url python3 "$download_dir/existing-discover.py" "$selected" "$net"
      )
      (( ${#detected[@]} == 7 )) || die 'Docker detection failed. Supply LITELLM_BASE_URL and the connection credentials explicitly.'
      if ! "$non_interactive" && ! $tty; then
        die 'Open a terminal to confirm the detected LiteLLM container, or add --non-interactive.'
      fi
      if "$non_interactive" || existing_confirm "Use Docker container ${detected[0]} on network ${detected[1]:-(none)}?"; then
        net=${detected[1]}
        base=${base:-${detected[2]}}
        master=${master:-${detected[3]}}
        db_url=${db_url:-${detected[4]}}
        ui_url=${ui_url:-${detected[5]}}
        storage=${storage:-${detected[6]}}
      fi
    fi
  fi

  if [[ ! $base ]]; then
    $tty || die 'Supply LITELLM_BASE_URL for the existing LiteLLM proxy.'
    IFS= read -r -p 'LiteLLM base URL (example http://127.0.0.1:4000): ' base </dev/tty || die 'Could not read the LiteLLM URL.'
  fi
  # Validate before reporting or persisting URLs. Credentials never go in the API URL.
  [[ $base =~ ^https?://[^/?#[:space:]@]+(/[^?#[:space:]]*)?$ ]] || die 'Supply an HTTP(S) LiteLLM base URL without credentials, query, or fragment.'
  [[ ! $ui_url || $ui_url =~ ^https?://[^/?#[:space:]@]+(/[^?#[:space:]]*)?$ ]] ||
    die 'LITELLM_UI_URL must be an HTTP(S) address without credentials, query, or fragment.'
  master=$(read_secret 'LiteLLM master key' "$master" '')
  db_url=$(read_secret 'PostgreSQL URL for this LiteLLM' "$db_url" '')
  if [[ ! $primary_port =~ ^[1-9][0-9]{0,4}$ ]] || ((primary_port > 65535)); then
    die 'UI_PORT must be a port from 1 to 65535.'
  fi
  if [[ ! $net ]]; then
    # Host networking reaches a host-only service bound to loopback. The UI
    # process also binds loopback in this mode, with no published Docker port.
    local localhost='(localhost[.]?|127([.][0-9]{1,3}){3}|\[::1\])(:[0-9]+)?(/|$)'
    if [[ ${base,,} =~ ^https?://$localhost || ${db_url##*@} =~ ^$localhost ]]; then
      net=host
    else
      net=bridge
    fi
  fi
  [[ $net =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ && $net != none ]] || die 'LITELLM_NETWORK must be a Docker network name, bridge or host.'
  engine network inspect "$net" >/dev/null 2>&1 || die 'The selected Docker network does not exist.'

  local secure=${UI_SECURE_COOKIES:-false}
  local origin=${UI_PUBLIC_ORIGIN:-}
  local proxy=${UI_TRUST_PROXY:-}
  if [[ $domain ]]; then
    origin=https://$domain
    secure=true
    proxy=127.0.0.1/32
  fi
  cat >"$download_dir/.env" <<CONFIG
INSTALL_MODE=existing
COMPOSE_PROJECT_NAME=litellm-better-ui-$(printf '%s' "$install_dir" | sha256sum | cut -c1-12)
LITELLM_BASE_URL=$(env_quote "$base")
LITELLM_MASTER_KEY=$(env_quote "$master")
UI_DATABASE_URL=$(env_quote "$db_url")
UI_SESSION_SECRET=$(random_secret)
LITELLM_UI_URL=$(env_quote "$ui_url")
LITELLM_NETWORK=$net
UI_HOST_PORT=$primary_port
UI_PUBLIC_ORIGIN=$(env_quote "$origin")
UI_SECURE_COOKIES=$(env_quote "$secure")
UI_TRUST_PROXY=$(env_quote "$proxy")
DETECTED_STORE_MODEL_IN_DB=$(env_quote "$storage")
CONFIG
  if [[ $domain ]]; then
    printf 'HTTPS_DOMAIN=%s\nHTTPS_EMAIL=%s\n' "$domain" "$email" >>"$download_dir/.env"
  fi
  if [[ ${BETTER_UI_IMAGE:-} ]]; then
    [[ $BETTER_UI_IMAGE =~ ^[A-Za-z0-9][A-Za-z0-9_.:/@-]*$ ]] || die 'Invalid BETTER_UI_IMAGE.'
    printf 'BETTER_UI_IMAGE=%s\n' "$BETTER_UI_IMAGE" >>"$download_dir/.env"
  fi
  if [[ ${IMAGE_TAG:-} ]]; then
    [[ $IMAGE_TAG =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]] || die 'Invalid IMAGE_TAG.'
    printf 'IMAGE_TAG=%s\n' "$IMAGE_TAG" >>"$download_dir/.env"
  fi
}

existing_overlay() {
  local net
  net=$(sed -n 's/^LITELLM_NETWORK=//p' "$download_dir/.env")
  [[ $net =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || die 'Invalid saved Docker network.'
  domain=$(sed -n 's/^HTTPS_DOMAIN=//p' "$download_dir/.env")
  cat >"$download_dir/docker-compose.override.yml" <<'YAML'
services:
  maas-ui:
    network_mode: ${LITELLM_NETWORK:?set LITELLM_NETWORK}
YAML
  if [[ $net == host ]]; then
    cat >>"$download_dir/docker-compose.override.yml" <<'YAML'
    environment:
      UI_HOST: 127.0.0.1
      UI_PORT: ${UI_HOST_PORT:-3002}
YAML
  else
    cat >>"$download_dir/docker-compose.override.yml" <<'YAML'
    ports:
      - "127.0.0.1:${UI_HOST_PORT:-3002}:3001"
YAML
  fi
  if [[ $domain ]]; then
    cat >>"$download_dir/docker-compose.override.yml" <<'YAML'
  caddy:
    image: caddy:2-alpine
    network_mode: host
    environment:
      HTTPS_DOMAIN: ${HTTPS_DOMAIN:?set HTTPS_DOMAIN}
      HTTPS_EMAIL: ${HTTPS_EMAIL:?set HTTPS_EMAIL}
      UI_HOST_PORT: ${UI_HOST_PORT:-3002}
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
      - caddy_config:/config
    restart: unless-stopped
volumes:
  caddy_data:
  caddy_config:
YAML
    cat >"$download_dir/Caddyfile" <<'CADDY'
{
  email {$HTTPS_EMAIL}
}
{$HTTPS_DOMAIN} {
  reverse_proxy 127.0.0.1:{$UI_HOST_PORT}
}
CADDY
    chmod 0644 "$download_dir/Caddyfile"
  fi
}

install_existing() {
  if [[ ! -f .env && ( -e docker-compose.yml || -e docker-compose.override.yml || -e Caddyfile ) ]]; then
    die 'Choose an empty install directory for Better UI.'
  fi
  if ! engine info >/dev/null 2>&1 || ! compose version >/dev/null 2>&1; then
    install_docker
  fi
  if [[ -f .env ]]; then
    cp -- .env "$download_dir/.env"
  else
    existing_options "$1"
  fi
  local persist_env=false
  if [[ ! -f .env ]]; then persist_env=true; fi

  # Seeding is an explicit action on every invocation. Supplying a key alone
  # has no effect. In non-interactive mode the flag is confirmation.
  if "$seed_huawei"; then
    if ! "$non_interactive"; then
      existing_confirm 'Add missing Huawei MaaS models to this LiteLLM database?' || die 'Model seeding cancelled. Run without --seed-huawei to install only the UI.'
    fi
    if [[ $maas_key_file || ${HUAWEI_MAAS_API_KEY:-} ]] || ! grep -q '^HUAWEI_MAAS_API_KEY=' "$download_dir/.env"; then
      local maas
      maas=$(read_secret 'Huawei MaaS API key' "${HUAWEI_MAAS_API_KEY:-}" "$maas_key_file")
      sed -i '/^HUAWEI_MAAS_API_KEY=/d' "$download_dir/.env"
      printf 'HUAWEI_MAAS_API_KEY=%s\n' "$(env_quote "$maas")" >>"$download_dir/.env"
      persist_env=true
    fi
  fi

  existing_download docker-compose.existing.yml docker-compose.yml
  existing_download scripts/existing-preflight.cjs
  chmod 0644 "$download_dir/existing-preflight.cjs"
  existing_overlay

  local pull_policy=missing
  if "$upgrade" || { [[ ! -f .env ]] && ! grep -Eq '^(IMAGE_TAG|BETTER_UI_IMAGE)=' "$download_dir/.env"; }; then pull_policy=always; fi
  local -a staged=(--project-directory "$install_dir/$download_dir" --env-file "$install_dir/$download_dir/.env")
  printf 'Checking the Better UI release and the existing connection.\n'
  compose "${staged[@]}" pull --quiet --policy "$pull_policy" ||
    die 'Image download failed. Check the registry connection and retry.'
  compose "${staged[@]}" run --no-deps --rm -T     --volume "$install_dir/$download_dir/existing-preflight.cjs:/app/existing-preflight.cjs:ro"     -e "BETTER_UI_SEED=$seed_huawei" -e "BETTER_UI_NETWORK=$(sed -n 's/^LITELLM_NETWORK=//p' "$download_dir/.env")" maas-ui node /app/existing-preflight.cjs >"$download_dir/model-inventory.json" ||
    die 'Better UI was not started. Correct the connection settings and try again.'

  if "$seed_huawei"; then
    existing_download docker-compose.existing-seed.yml
    compose "${staged[@]}" -f "$download_dir/docker-compose.yml" -f "$download_dir/docker-compose.existing-seed.yml"       run --no-deps --rm -T --volume "$install_dir/$download_dir/model-inventory.json:/model-inventory.json:ro" model-seed || die 'Model seeding stopped. Any models added so far will be skipped on retry.'
  fi

  local file
  for file in docker-compose.yml docker-compose.override.yml Caddyfile; do
    if [[ -f $download_dir/$file ]]; then mv -- "$download_dir/$file" "$file"; fi
  done
  if "$persist_env"; then mv -- "$download_dir/.env" .env; fi

  compose up -d --no-build --pull never --wait --wait-timeout 120 ||
    die "Better UI startup failed. Run sudo docker compose --project-directory '$install_dir' logs --tail=100"
  local port
  port=$(sed -n 's/^UI_HOST_PORT=//p' .env)
  curl -fsS --max-time 10 "http://127.0.0.1:$port/health" >/dev/null
  if [[ $domain ]]; then
    printf 'Better UI: https://%s\n' "$domain"
  else
    printf 'From your laptop, keep this SSH tunnel open:\n'
    printf '  ssh -L %s:127.0.0.1:%s %s@%s\n' "$port" "$port" "${SUDO_USER:-user}" "${vm_address:-VM_IP}"
    printf 'Better UI: http://localhost:%s\n' "$port"
  fi
  printf 'Sign in with your existing LiteLLM dashboard credentials.\n'
  printf 'Credentials: %s/.env (root only)\n' "$install_dir"
}
