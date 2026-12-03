# Persisted pricing checks

Run these checks against a disposable Compose project with its own Postgres database. Bind its proxy and UI to unused loopback ports and omit Traefik labels.

- Run `pricing_catalog.py` to create `catalog.json`. Mount it beside `mock_provider.py` at `/mock` in a Python container on the project network. Start the provider with `python /mock/mock_provider.py` and the service name `mock`.
- Set the stack's `CATALOG_URL` to `http://mock:8080/models`. Run config-sync and the Python model-seed service.
- On the project network, run `pytest tests/test_persisted_pricing.py` with `HUAWEI_TEST_PRICING_CATALOG` pointing to the fixture and `HUAWEI_TEST_PROXY=http://litellm:4000`. Use the disposable stack's `LITELLM_MASTER_KEY` and `POSTGRES_PASSWORD`. The test connects to `db` as `litellm`, using the default database name.
- Delete the two fixture deployments in the disposable stack, run **Models → Sync catalog** in Better UI and confirm it creates both deployments, then rerun the same matrix. Each case polls Postgres by the returned response ID.
- Remove the test Compose project and its volumes when finished.
