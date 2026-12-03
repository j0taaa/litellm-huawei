import pytest

from huawei_litellm.seed_models import resolve_env_refs_for_litellm


def test_resolve_env_refs_for_litellm_replaces_api_key(monkeypatch):
    monkeypatch.setenv("HUAWEI_MAAS_API_KEY", "secret-value")
    payload = {"litellm_params": {"api_key": "os.environ/HUAWEI_MAAS_API_KEY"}}

    resolved = resolve_env_refs_for_litellm(payload)

    assert resolved["litellm_params"]["api_key"] == "secret-value"
    assert payload["litellm_params"]["api_key"] == "os.environ/HUAWEI_MAAS_API_KEY"


def test_resolve_env_refs_for_litellm_requires_api_key(monkeypatch):
    monkeypatch.delenv("HUAWEI_MAAS_API_KEY", raising=False)
    payload = {"litellm_params": {"api_key": "os.environ/HUAWEI_MAAS_API_KEY"}}

    with pytest.raises(RuntimeError, match="HUAWEI_MAAS_API_KEY is required"):
        resolve_env_refs_for_litellm(payload)


def test_seed_updates_owned_deployments_and_keeps_unmarked_models(monkeypatch, tmp_path):
    import json

    from huawei_litellm import seed_models

    existing = {
        "data": [
            {"model_name": "operator-alias", "model_info": {"id": "huawei-maas-catalog-model", "huawei_catalog_managed": True}},
            {"model_name": "retired", "model_info": {"id": "huawei-maas-retired", "huawei_catalog_managed": True}},
            {"model_name": "my-router", "model_info": {"id": "custom-router", "huawei_maas": {"id": "my-router"}}},
        ]
    }
    calls = []

    def request(_base, path, _key, method="GET", payload=None, **_kwargs):
        calls.append((method, path, payload))
        return existing if method == "GET" else {}

    seed = tmp_path / "seed.json"
    seed.write_text(json.dumps([{
        "model_name": "catalog-model",
        "litellm_params": {"model": "catalog-model", "api_key": "os.environ/HUAWEI_MAAS_API_KEY",
                           "litellm_credential_name": "catalog-default"},
        "model_info": {},
    }]))
    monkeypatch.setattr(seed_models, "request_json", request)

    seed_models.seed_models("http://example.test", "mock-key", seed)

    assert [(method, path) for method, path, _ in calls] == [
        ("GET", "/model/info"),
        ("PATCH", "/model/huawei-maas-catalog-model/update"),
        ("POST", "/model/delete"),
    ]
    assert calls[1][2]["model_info"]["huawei_catalog_managed"] is True
    assert "model_name" not in calls[1][2]
    assert calls[1][2]["litellm_params"] == {"model": "catalog-model"}
    assert calls[2][2] == {"id": "huawei-maas-retired"}


def test_seed_validates_every_new_credential_before_writing(monkeypatch, tmp_path):
    import json

    from huawei_litellm import seed_models

    seed = tmp_path / "seed.json"
    seed.write_text(json.dumps([{
        "model_name": "catalog-model",
        "litellm_params": {"model": "catalog-model", "api_key": "os.environ/HUAWEI_MAAS_API_KEY"},
        "model_info": {},
    }]))
    monkeypatch.delenv("HUAWEI_MAAS_API_KEY", raising=False)
    def request(_base, path, _key, method="GET", **_kwargs):
        assert (path, method) == ("/model/info", "GET")
        return {"data": []}

    monkeypatch.setattr(seed_models, "request_json", request)

    with pytest.raises(RuntimeError, match="HUAWEI_MAAS_API_KEY is required"):
        seed_models.seed_models("http://example.test", "mock-key", seed)


def test_add_missing_only_preserves_all_aliases_and_deployment_ids(monkeypatch, tmp_path):
    import json

    from huawei_litellm import seed_models

    seed = tmp_path / "seed.json"
    seed.write_text(json.dumps([
        {"model_name": name, "litellm_params": {"model": name}, "model_info": {}}
        for name in ("existing-alias", "existing-id", "stored-only", "new-model")
    ]))
    calls = []

    def request(_base, path, _key, method="GET", payload=None):
        if method == "GET":
            return {"data": [
                {"model_name": "existing-alias", "model_info": {"id": "user-model"}},
                {"model_name": "different", "model_info": {"id": "huawei-maas-existing-id", "huawei_catalog_managed": True}},
                {"model_name": "retired", "model_info": {"id": "huawei-maas-retired", "huawei_catalog_managed": True}},
            ]}
        calls.append((method, path, payload["model_name"]))
        return {}

    monkeypatch.setattr(seed_models, "request_json", request)
    stored = tmp_path / "model-inventory.json"
    stored.write_text(json.dumps([{"model_id": "not-loaded", "model_name": "stored-only"}]))
    seed_models.seed_models("http://example.test", "mock-key", seed, add_missing_only=True, existing_inventory=stored)
    assert calls == [("POST", "/model/new", "new-model")]
