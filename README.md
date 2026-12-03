# Huawei LiteLLM UI

Self-hosted LiteLLM environment and simpler management UI for Huawei Cloud MaaS. It fetches the MaaS model catalog from `https://catalog.hwctools.site/models`, generates LiteLLM model config, stores LiteLLM state in Postgres, and adds a custom callback that calculates Huawei token costs using the catalog.

## Quick Start

The [self-hosting tutorial](https://litellm.hwctools.site/) provides a source archive with LiteLLM v1.112.1. From a checkout, populate `.env` with your Huawei API key and independent API, encryption, database, and UI session secrets. Set the dashboard password before starting the stack:

```sh
chmod 600 .env
./scripts/set-admin-password.sh --prepare
docker compose up -d --build
```

Published containers use the image set built by GitHub Actions:

```sh
curl -fsSL https://raw.githubusercontent.com/j0taaa/litellm-huawei/main/scripts/install-release.sh | sh
cd huawei-litellm-ui

docker compose up -d
```

The installer asks for the Huawei MaaS API key and creates `.env` for you. It generates secure defaults for the LiteLLM master key, LiteLLM salt key, Postgres password, and UI session secret unless you provide them. It asks for a dashboard password of at least 12 characters using hidden input. For non-interactive installation, supply `HUAWEI_MAAS_API_KEY` and `UI_PASSWORD` in the environment.

LiteLLM will listen on `http://localhost:4000` by default. Huawei LiteLLM UI listens on `http://localhost:3002`.

```sh
curl -H "Authorization: Bearer $LITELLM_MASTER_KEY" http://localhost:4000/v1/models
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
