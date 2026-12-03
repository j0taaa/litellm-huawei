# Better UI deployment

The UI reads `LITELLM_UI_URL` from its container environment. For a release Compose install, add it under `services.maas-ui.environment` in a local override. `VITE_LITELLM_UI_URL` remains a fallback for existing builds.

Set `UI_SECURE_COOKIES=true` behind HTTPS and set `UI_PUBLIC_ORIGIN` to the public origin if the proxy rewrites Host. `UI_TRUST_PROXY` accepts comma-separated proxy CIDRs. It defaults to an empty list, including in secure-cookie mode. Set the CIDR of your reverse proxy explicitly, for example `192.0.2.0/24` on a documentation network. Set `LITELLM_UI_URL` to the public admin URL. LiteLLM must also trust the network through which the UI connects for the forwarded login IP to reach its limiter.

The container runs as UID 1000. Give that UID write access to the mounted generated directory if operators use Sync catalog. Existing generated files are replaced with mode 0644. Set `HUAWEI_MAAS_API_KEY` in the UI container if it manages the catalog.

Back up PostgreSQL before deploying. The UI creates `maas_ui_sessions` on startup. Existing browser sessions require sign-in after the upgrade. The retired image support settings table is left in place for existing databases. The catalog sync and Python seeder recognize `model_info.huawei_catalog_managed: true`. They adopt matching legacy catalog deployments in place and preserve unmarked deployments that cannot be verified against the current catalog. Run only one seeder at a time against a given LiteLLM installation.

Run `npm run typecheck`, `npm test`, and `npm run build` from this directory. The PostgreSQL integration tests use `UI_ISOLATED_DATABASE_URL`. Point `UI_BASE_URL` and `UI_TEST_PASSWORD` at an isolated deployment before running `npm run test:ui`. The forced-password test also uses the isolated proxy's `PROXY_TEST_URL` and `TEST_MASTER`.
