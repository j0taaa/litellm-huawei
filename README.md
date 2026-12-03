# Huawei LiteLLM UI

Self-hosted LiteLLM environment and simpler management UI for Huawei Cloud MaaS. It fetches the MaaS model catalog from `https://catalog.hwctools.site/models`, generates LiteLLM model config, stores LiteLLM state in Postgres, and adds a custom callback that calculates Huawei token costs using the catalog.

## Quick Start

Create an x86_64 Ubuntu 22.04 or 24.04 LTS VM with SSH access, 2 vCPUs, at
least 2 GiB of RAM and 10 GiB of free disk. Have a Huawei Cloud MaaS API key
ready. If your Ubuntu image omits curl, install it with
`sudo apt-get update && sudo apt-get install -y curl`.

Run this on the VM:

```sh
curl -fsSL https://litellm.hwctools.site/install.sh | sudo bash
```

To inspect the script first:

```sh
curl -fsSLo install.sh https://litellm.hwctools.site/install.sh
cat install.sh
sudo bash install.sh
```

Enter the MaaS API key and confirm a unique admin password of at least
12 characters. The installer sets up Docker and Compose if needed,
creates `/opt/litellm-huawei/.env` with mode `0600`, pulls the release
images, waits for model seeding, and checks LiteLLM readiness, Better UI health,
and the authenticated model list.

From your laptop, run the printed SSH command with your VM's SSH username
and address, then keep the tunnel open:

```sh
ssh -L 4000:localhost:4000 -L 3002:localhost:3002 user@VM_IP
```

Open Better UI at <http://localhost:3002> or LiteLLM admin at
<http://localhost:4000/ui/> and sign in as `admin`. Open **Models** to confirm
the catalog loaded. The API base URL is `http://localhost:4000/v1`. Use the
master key from the root-only `.env` file or create a virtual key in the UI.

Use Better UI to test a model or re-run the installer with `--test-model` for
an optional `glm-5.3` request. If you get `ModelArts.81004`, enable the model
service in Huawei MaaS for your account and region.

### Optional HTTPS

Before the first install, point DNS for `litellm.example.com` and
`ui.litellm.example.com` at the VM and allow inbound TCP 80 and 443 in its
cloud firewall. Use a VM with those ports free. Caddy obtains certificates
for both hostnames and redirects HTTP to HTTPS. Make sure the proxy network
`172.31.242.0/29` is free on the VM.

```sh
curl -fsSL https://litellm.hwctools.site/install.sh | sudo bash -s -- \
  --domain litellm.example.com --email you@example.com
```

Open <https://ui.litellm.example.com> for Better UI and
<https://litellm.example.com/ui/> for LiteLLM admin. Use only your own
hostnames and a valid contact email.

### Automation and maintenance

Create private files with one line each for the API key and admin password.
Then run:

```sh
curl -fsSL https://litellm.hwctools.site/install.sh | sudo \
  HUAWEI_MAAS_API_KEY_FILE=/root/maas-key ADMIN_PASSWORD_FILE=/root/admin-password \
  bash -s -- --non-interactive
```

Automation that already passes secrets in the environment can use
`HUAWEI_MAAS_API_KEY` and `ADMIN_PASSWORD` instead. Once installed, rerun the
same installer to check or bring up services with the saved configuration.
Use `--upgrade` to refresh the release configuration and images. Back up
Postgres and the protected `.env` first. For installs in the old
`huawei-litellm-ui` directory, use `--upgrade --install-dir /absolute/path/to/huawei-litellm-ui`
the first time and keep passing that directory on later runs.

```sh
curl -fsSL https://litellm.hwctools.site/install.sh | sudo bash -s -- --upgrade
sudo docker compose --project-directory /opt/litellm-huawei logs --tail=100
```

Use `sudo docker compose --project-directory /opt/litellm-huawei down` to
remove containers while retaining data for a later restart. To permanently
erase the database and generated state, add `--volumes` to `down`, then
remove the install directory to erase local configuration and credentials.

### Manual install

For a source build or an existing LiteLLM deployment, use the corresponding
steps in the [self-hosting tutorial](https://litellm.hwctools.site/).
The Bash installer is also available directly from GitHub:

```sh
curl -fsSL https://raw.githubusercontent.com/j0taaa/litellm-huawei/main/scripts/install-release.sh | sudo bash
```

## Published Images

GitHub Actions publishes these images to GHCR on every push to `main`:

- `ghcr.io/j0taaa/litellm-huawei-litellm:latest`
- `ghcr.io/j0taaa/litellm-huawei-tools:latest`
- `ghcr.io/j0taaa/litellm-huawei-ui:latest`

The no-clone runtime files are:

- `docker-compose.release.yml`
- `.env.release.example`
- `scripts/install-release.sh`

Clone this repository only if you want to develop the project or build images locally.

## How It Works

- `config-sync` fetches the Huawei MaaS catalog and writes `generated/config.yaml`, `generated/huawei_catalog.json`, and `generated/model_seed.json`.
- `db` runs Postgres for LiteLLM keys, teams, budgets, usage, models, and admin state.
- `litellm` starts from a small custom image layered on `ghcr.io/berriai/litellm:v1.112.1`, adds the database client, regex timeout support, and local helper authentication, and runs with `STORE_MODEL_IN_DB=True`.
- `model-seed` waits for LiteLLM health, updates pricing, limits, capabilities, upstream model IDs, and API bases for managed deployments. Existing aliases and credentials are preserved. Deployments removed from the catalog are retired.
- `maas-ui` provides Huawei LiteLLM UI for LiteLLM login, key management, team management, model management, prompt policies, testing, and usage stats.
- Each Huawei model routes to the MaaS OpenAI-compatible endpoint with `model: <huawei-model-id>` and `custom_llm_provider: openai`.
- Static LiteLLM pricing is set from the first price range so standard LiteLLM metadata works.
- `custom_callbacks.py` prices catalog models using provider-reported cached input tokens and the rate in force when the request arrived. Off-peak schedules use the UTC offset specified in the catalog. Streaming and non-streaming requests use the same pricing logic. Models configured only in the dashboard use LiteLLM's configured native rates. Dashboard tier ranges for models absent from the catalog are stored for display and do not affect recorded spend.
- `custom_callbacks.py` enforces optional Huawei token quotas and access schedules stored on keys and teams. The web-search planner and image extractor use the original verified LiteLLM credential, so that credential must also allow the helper models and have enough budget. The helper credential and authentication header travel only to the loopback LiteLLM listener.
- Block and redact policies check user input before helper calls and check image extraction, generated search queries, and retrieved context. Append rules run on user input after helpers. Redact replacements are literal text, including backslashes. Use portable character classes, literals, plain or noncapturing groups, and repeats on individual characters or classes. Separate unbounded repeats with a literal delimiter excluded from both repeated elements. The proxy rejects invalid rules and regex evaluation that exceeds 25 ms per match or replacement.

## Configuration

Required:

- `HUAWEI_MAAS_API_KEY`: Huawei MaaS API key sent upstream.
- `LITELLM_SALT_KEY`: stable secret used by LiteLLM to protect credentials and by Huawei proxy workers to derive helper and token-reservation authentication keys. Configure the same value on all workers before adding models or keys.

- `LITELLM_MASTER_KEY`: key clients use when calling this LiteLLM proxy.
- `POSTGRES_PASSWORD`: strong Postgres password. Generate a URI-safe value with `openssl rand -hex 24`.
- `UI_SESSION_SECRET`: independent secret used to encrypt upstream bearer credentials in the dashboard session table with AES-256-GCM. Upgrading from plaintext sessions or rotating this secret requires users to sign in again.
- `UI_PASSWORD`: shared password for both dashboards. Set a password of at least 12 characters with `./scripts/set-admin-password.sh --prepare` before the first start. Omit `--prepare` to recreate the proxy after updating the password.

Optional:

- `HOST_BIND`: host address for both published ports, default `127.0.0.1`.
- `HOST_PORT`: local host port, default `4000`.
- `UI_USERNAME`: username for both dashboards, default `admin`.
- `CATALOG_URL`: catalog source, default `https://catalog.hwctools.site/models`.
- `LITELLM_LOG`: LiteLLM log level, default `INFO`.
- `HUAWEI_TOKEN_BUDGET_DEFAULT_COMPLETION_RESERVE`: estimated completion-token reservation when a request does not set `max_tokens`, default `4096`.
- `HUAWEI_TOKEN_BUDGET_RESERVATION_TTL_SECONDS`: cleanup age for stale in-flight token reservations, default `3600`.
- `POSTGRES_DB`, `POSTGRES_USER`: Postgres database/user names.
- `LITELLM_UI_URL`: public LiteLLM admin URL used by the dashboard link at runtime. A source build can also set `VITE_LITELLM_UI_URL` as a fallback.
- `UI_PUBLIC_ORIGIN`: public dashboard origin, such as `https://ui.example.test`. Set it if your reverse proxy rewrites the Host header.
- `UI_TRUST_PROXY`: comma-separated proxy CIDRs trusted for forwarding client IPs. The default is empty. For example, `192.0.2.0/24` represents a documentation network. Configure LiteLLM to trust the UI's connection separately if you want forwarded IPs used for its login limiter.
- `UI_PORT`, `UI_BODY_LIMIT_MB`, `UI_SECURE_COOKIES`: simple UI bind port, maximum JSON request size for image tests, and session cookie settings.

## Spend logs and exports

LiteLLM's `disable_pre_routing_error_logs` setting suppresses pre-routing rejection rows. LiteLLM can still record other non-inference requests. The dashboard hides non-inference rows by default and offers an option to include them.

The dashboard scopes non-admin usage to the LiteLLM user recorded on each spend row at request time. Team totals likewise use the team recorded on the row. Legacy rows without a recorded user are visible only to proxy administrators. Reassigning or deleting a key preserves the historical owner's access to their own rows. CSV exports cover every matching page within the selected timeframe, up to 50,000 requests per export.

## Key Access Schedules

The simple UI can create keys that are only usable on selected weekdays and, optionally, selected daily hours. The same restriction can be set through LiteLLM key metadata:

```json
{
  "huawei_time_access": {
    "timezone": "America/Sao_Paulo",
    "rules": [
      { "days": [1, 2, 3, 4, 5], "start": "09:00", "end": "17:00" }
    ]
  }
}
```

Days use ISO weekdays, where `1` is Monday and `7` is Sunday. If `start` and `end` are omitted, the key is available all day on the selected days.

Better UI serializes changes to prompt policy and skill assignments in PostgreSQL. If an upstream update needs to be undone, the UI re-reads the LiteLLM record immediately before restoring fields and reports any fields it skips because another writer changed them. LiteLLM has no conditional update, so an external writer can still race the restore between the read and the write.

## Development

For local development from a checkout:

```sh
cp .env.example .env
chmod 600 .env
# Populate .env with your API key and generated secrets.
./scripts/set-admin-password.sh --prepare
docker compose up -d --build
```

Generate config locally:

```sh
python -m huawei_litellm.sync
```

Run tests:

```sh
python -m pytest
```

Run a live smoke test after `docker compose up -d` with the real master key
exported as `LITELLM_MASTER_KEY`:

```sh
./scripts/smoke.sh
```

Run the simple UI checks:

```sh
cd ui
npm test
npm run build
npx playwright test --config playwright.config.ts
```

Keep secrets in `.env`; the generated config references `os.environ/HUAWEI_MAAS_API_KEY` and does not write the MaaS API key to disk.
