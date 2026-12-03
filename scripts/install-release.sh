#!/usr/bin/env bash
set -euo pipefail
umask 077

install_dir=
caller_dir=$PWD
base_url=${BASE_URL:-https://raw.githubusercontent.com/j0taaa/litellm-huawei/main}
domain=
email=
upgrade=false
existing=false
seed_huawei=false
test_model=false
non_interactive=false
download_dir=

usage() {
  cat <<'HELP'
Usage: install-release.sh [--existing] [--upgrade] [--test-model] [--non-interactive]
                          [--domain DOMAIN --email EMAIL] [--install-dir PATH]

Set HUAWEI_MAAS_API_KEY_FILE and ADMIN_PASSWORD_FILE to paths to private
files for automation, or supply HUAWEI_MAAS_API_KEY and ADMIN_PASSWORD
in the environment. Existing installations use their saved credentials.

--existing installs Better UI for LiteLLM 1.112.1+ with Postgres.
Supply LITELLM_BASE_URL, LITELLM_MASTER_KEY_FILE and UI_DATABASE_URL_FILE
to select a proxy manually. LITELLM_NETWORK selects its Docker network.
Add --seed-huawei to optionally add missing MaaS models with a MaaS key.
HELP
}

die() {
  printf '%s\n' "$*" >&2
  exit 1
}

while (( $# )); do
  case "$1" in
    --existing) existing=true; shift ;;
    --seed-huawei) seed_huawei=true; shift ;;
    --upgrade) upgrade=true; shift ;;
    --test-model) test_model=true; shift ;;
    --non-interactive) non_interactive=true; shift ;;
    --domain|--email|--install-dir)
      [[ ${2:-} && $2 != --* ]] || die "$1 requires a value."
      case "$1" in
        --domain) domain=$2 ;;
        --email) email=$2 ;;
        --install-dir) install_dir=$2 ;;
      esac
      shift 2
      ;;
    -h|--help) usage; exit 0 ;;
    *) die "Unknown argument $1. See --help." ;;
  esac
done

if $existing; then
  install_dir=${install_dir:-/opt/litellm-better-ui}
  $test_model && die '--test-model is for fresh proxy installs. Use the Better UI playground.'
else
  install_dir=${install_dir:-/opt/litellm-huawei}
  $seed_huawei && die '--seed-huawei requires --existing.'
fi

[[ $EUID == 0 ]] || die 'Run the installer with sudo or as root.'
# shellcheck source=/dev/null
. /etc/os-release
[[ $ID == ubuntu && ( $VERSION_ID == 22.04 || $VERSION_ID == 24.04 ) ]] ||
  die 'This installer supports Ubuntu 22.04 and 24.04 LTS.'
[[ $(dpkg --print-architecture) == amd64 ]] || die 'The release images require x86_64 (amd64).'

if [[ $domain || $email ]]; then
  dns_label='[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?'
  [[ ${#domain} -le 250 && $domain =~ ^($dns_label\.)+$dns_label$ && $domain =~ [a-zA-Z] ]] ||
    die 'Use a fully qualified DNS hostname with --domain.'
  [[ $email =~ ^[a-zA-Z0-9_.%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}$ ]] ||
    die 'Provide a certificate contact address with --email.'
  domain=${domain,,}
fi

vm_address=
if command -v ip >/dev/null; then
  vm_address=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '
    { for (i = 1; i < NF; i++) if ($i == "src") { print $(i + 1); exit } }
  ') || vm_address=
fi
if [[ ! $vm_address ]]; then
  read -ra addresses <<<"$(hostname -I)"
  if (( ${#addresses[@]} == 1 )); then
    vm_address=${addresses[0]}
  fi
fi
maas_key_file=${HUAWEI_MAAS_API_KEY_FILE:-}
password_file=${ADMIN_PASSWORD_FILE:-}
if [[ $maas_key_file && $maas_key_file != /* ]]; then
  maas_key_file=$PWD/$maas_key_file
fi
if [[ $password_file && $password_file != /* ]]; then
  password_file=$PWD/$password_file
fi

[[ $install_dir != / && ! -L $install_dir ]] || die 'Use a dedicated install directory.'
mkdir -p -- "$install_dir"
cd -P -- "$install_dir"
install_dir=$PWD
[[ $install_dir != / && -O . && ! -L .env && ! -L .install.lock ]] || die 'Use a root-owned install directory and regular files.'
[[ ! -e .env || -f .env ]] || die 'Expected .env to be a regular file.'
if (( 8#$(stat -c '%a' .) & 022 )); then
  die 'The install directory must be writable only by root.'
fi
exec 9>.install.lock
flock -n 9 || die 'Another installer is running in this directory.'

if [[ -f .env ]]; then
  if $existing; then
    grep -qx 'INSTALL_MODE=existing' .env || die 'Choose a directory dedicated to the Better UI-only installation.'
  else
    if grep -qx 'INSTALL_MODE=existing' .env; then
      die 'This directory has a Better UI-only installation. Add --existing.'
    fi
  fi
  chmod 0600 .env
  [[ ! $domain ]] || die 'This installation already exists. Re-run without --domain and --email to retain its settings.'
elif $upgrade; then
  die "No installation found in $install_dir."
fi

cleanup() {
  if [[ $download_dir ]]; then
    rm -rf -- "$download_dir"
  fi
}
trap cleanup EXIT

engine() {
  env -i PATH="$PATH" HOME=/root docker --host unix:///var/run/docker.sock "$@"
}

compose() {
  engine compose --ansi never "$@"
}

apt_install() {
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$@"
}

install_docker() {
  if ! command -v docker >/dev/null || ! engine compose version >/dev/null 2>&1; then
    printf '%s\n' 'Installing Docker Engine and Compose from the Docker apt repository.'
    apt-get update
    apt_install ca-certificates curl
    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL --retry 3 -o /etc/apt/keyrings/docker.asc https://download.docker.com/linux/ubuntu/gpg
    chmod 0644 /etc/apt/keyrings/docker.asc
    cat >/etc/apt/sources.list.d/docker.sources <<APT
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: $VERSION_CODENAME
Components: stable
Architectures: amd64
Signed-By: /etc/apt/keyrings/docker.asc
APT
    apt-get update
    apt_install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  fi

  if [[ -d /run/systemd/system ]]; then
    systemctl enable --now docker
  elif ! engine info >/dev/null 2>&1; then
    service docker start
  fi
  engine info >/dev/null
}

read_secret() {
  local label=$1 value=$2 file=$3
  if [[ $file ]]; then
    [[ -r $file ]] || die "Cannot read $label file."
    value=$(<"$file")
  elif [[ ! $value ]]; then
    if "$non_interactive" || ! ( : </dev/tty ) 2>/dev/null; then
      die "Supply $label via a private file or environment variable."
    fi
    IFS= read -rs -p "$label: " value </dev/tty || die "Could not read $label."
    printf '\n' >/dev/tty
  fi
  [[ $value && ! $value =~ [[:cntrl:]] ]] || die "$label must be a nonempty single line."
  printf '%s' "$value"
}

# Protect literal dollar signs, backslashes, and quotes in Compose dotenv.
env_quote() {
  local value=$1
  value=${value//\\/\\\\}
  value=${value//\"/\\\"}
  value=${value//\$/\$\$}
  printf '"%s"' "$value"
}

random_secret() {
  od -An -N32 -tx1 /dev/urandom | tr -d ' \n'
}

if $existing; then
  download_dir=$(mktemp -d .install.XXXXXXXX)
  curl -fsSL --retry 3 -o "$download_dir/install-existing.sh" "$base_url/scripts/install-existing.sh"
  # shellcheck source=scripts/install-existing.sh
  . "$download_dir/install-existing.sh"
  install_existing "$caller_dir"
  exit
fi

if [[ ! -f .env ]]; then
  maas_key=$(read_secret 'Huawei MaaS API key' "${HUAWEI_MAAS_API_KEY:-}" "$maas_key_file")
  admin_password=$(read_secret 'Dashboard admin password' "${ADMIN_PASSWORD:-${UI_PASSWORD:-}}" "$password_file")
  [[ ${#admin_password} -ge 12 ]] || die 'The dashboard password must be at least 12 characters.'
  if [[ ! ${ADMIN_PASSWORD_FILE:-${ADMIN_PASSWORD:-${UI_PASSWORD:-}}} ]]; then
    confirm=$(read_secret 'Confirm admin password' '' '')
    [[ $admin_password == "$confirm" ]] || die 'Passwords do not match. Run the installer again.'
    unset confirm
  fi
fi

install_docker
download_dir=$(mktemp -d .install.XXXXXXXX)
if [[ ! -f docker-compose.yml ]] || $upgrade; then
  curl -fsSL --retry 3 -o "$download_dir/docker-compose.yml" "$base_url/docker-compose.release.yml"
fi
if [[ $domain ]] || { "$upgrade" && grep -q "^HTTPS_DOMAIN=" .env; }; then
  curl -fsSL --retry 3 -o "$download_dir/docker-compose.override.yml" "$base_url/docker-compose.https.yml"
  curl -fsSL --retry 3 -o "$download_dir/Caddyfile" "$base_url/Caddyfile"
fi

if [[ ! -f .env ]]; then
  cat >"$download_dir/.env" <<CONFIG
HUAWEI_MAAS_API_KEY=$(env_quote "$maas_key")
UI_PASSWORD=$(env_quote "$admin_password")
LITELLM_MASTER_KEY=sk-$(random_secret)
LITELLM_SALT_KEY=sk-$(random_secret)
POSTGRES_PASSWORD=$(random_secret)
UI_SESSION_SECRET=$(random_secret)
CONFIG
  if [[ $domain ]]; then
    printf 'HTTPS_DOMAIN=%s\nHTTPS_EMAIL=%s\n' "$domain" "$email" >>"$download_dir/.env"
  fi
fi

for file in docker-compose.yml docker-compose.override.yml Caddyfile; do
  if [[ -f $download_dir/$file ]]; then
    mv -- "$download_dir/$file" "$file"
  fi
done
if [[ -f $download_dir/.env ]]; then
  mv -- "$download_dir/.env" .env
  unset maas_key admin_password
fi

pull_policy=missing
if $upgrade; then
  pull_policy=always
fi
printf '%s\n' 'Checking release images.'
for attempt in 1 2 3; do
  if compose --parallel 2 pull --quiet --policy "$pull_policy"; then
    break
  fi
  (( attempt < 3 )) || die 'Image download failed. Re-run the installer to retry.'
  sleep 3
done

if ! compose up -d --no-build --pull never --wait --wait-timeout 420; then
  die "Startup failed. Inspect the services with sudo docker compose --project-directory '$install_dir' logs --tail=100"
fi

# Compose versions differ in how they handle wait after a job has exited.
seed_container=$(compose ps --all --quiet model-seed)
if [[ ! $seed_container ]] || [[ $(engine wait "$seed_container" </dev/null) != 0 ]]; then
  die "Model seeding failed. Inspect it with sudo docker compose --project-directory '$install_dir' logs model-seed"
fi

proxy_port=$(compose port litellm 4000)
ui_port=$(compose port maas-ui 3001)
curl -fsS --max-time 10 "http://$proxy_port/health/readiness" >/dev/null
curl -fsS --max-time 10 "http://$ui_port/health" >/dev/null
compose exec -T litellm python - "$test_model" <<'PY'
import json
import os
import sys
import urllib.error
import urllib.request

base_url = "http://127.0.0.1:4000"
headers = {"Authorization": f"Bearer {os.environ['LITELLM_MASTER_KEY']}"}
with urllib.request.urlopen(urllib.request.Request(f"{base_url}/v1/models", headers=headers), timeout=15) as response:
    models = {model["id"] for model in json.load(response)["data"]}
if not models:
    sys.exit("No models returned by /v1/models.")

print(f"LiteLLM and Better UI are healthy. Loaded {len(models)} models.", flush=True)
if sys.argv[1] == "true":
    if "glm-5.3" not in models:
        print("Warning: glm-5.3 is missing from the model catalog.", file=sys.stderr)
    else:
        payload = json.dumps({
            "model": "glm-5.3",
            "messages": [{"role": "user", "content": "Reply with only the word OK."}],
            "max_tokens": 128,
        }).encode()
        request = urllib.request.Request(
            f"{base_url}/v1/chat/completions",
            data=payload,
            headers={**headers, "Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(request, timeout=90) as response:
                choices = json.load(response).get("choices")
                if not choices:
                    raise ValueError("No completion choices")
            print("glm-5.3 returned a completion.")
        except urllib.error.HTTPError as error:
            if b"ModelArts.81004" in error.read():
                print("Warning: ModelArts.81004. Enable glm-5.3 in your Huawei MaaS region.", file=sys.stderr)
            else:
                print(f"Warning: glm-5.3 returned HTTP {error.code}. Check your MaaS key and model access.", file=sys.stderr)
        except (OSError, ValueError):
            print("Warning: glm-5.3 did not return a completion. Check your MaaS key and model access.", file=sys.stderr)
PY

domain=$(sed -n 's/^HTTPS_DOMAIN=//p' .env)
printf '\n'
if [[ $domain ]]; then
  printf 'Better UI: https://ui.%s\nLiteLLM admin UI: https://%s/ui/\nLiteLLM API: https://%s\n' "$domain" "$domain" "$domain"
else
  proxy_port=${proxy_port##*:}
  ui_port=${ui_port##*:}
  printf 'From your laptop, keep this SSH tunnel open (use your VM SSH address):\n'
  printf '  ssh -L %s:localhost:%s -L %s:localhost:%s %s@%s\n' "$proxy_port" "$proxy_port" "$ui_port" "$ui_port" "${SUDO_USER:-user}" "${vm_address:-VM_IP}"
  printf 'Better UI: http://localhost:%s\nLiteLLM admin UI: http://localhost:%s/ui/\nLiteLLM API: http://localhost:%s\n' "$ui_port" "$proxy_port" "$proxy_port"
fi
printf 'Username: %s\n' "$(compose exec -T litellm printenv UI_USERNAME </dev/null)"
printf 'Credentials: %s/.env (root only)\n' "$install_dir"
printf 'Read the API master key: sudo grep "^LITELLM_MASTER_KEY=" %q/.env\n' "$install_dir"
