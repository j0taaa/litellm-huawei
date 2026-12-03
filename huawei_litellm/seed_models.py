from __future__ import annotations

import argparse
import json
import os
import time
import urllib.error
import urllib.request
from urllib.parse import quote
from pathlib import Path
from typing import Any

from huawei_litellm.catalog import validate_pricing


def request_json(
    base_url: str,
    path: str,
    master_key: str,
    method: str = "GET",
    payload: Any | None = None,
    ignore_statuses: set[int] | None = None,
) -> Any:
    data = None
    headers = {
        "Authorization": f"Bearer {master_key}",
        "Content-Type": "application/json",
    }
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(base_url.rstrip("/") + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            raw = response.read().decode("utf-8")
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as exc:
        if ignore_statuses and exc.code in ignore_statuses:
            return None
        raise


def wait_for_ready(base_url: str, timeout_seconds: int) -> None:
    deadline = time.time() + timeout_seconds
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(base_url.rstrip("/") + "/health/readiness", timeout=5) as response:
                if response.status == 200:
                    return
        except (OSError, urllib.error.URLError):
            pass
        time.sleep(2)
    raise TimeoutError(f"LiteLLM did not become ready within {timeout_seconds} seconds")


def resolve_env_refs_for_litellm(payload: dict[str, Any]) -> dict[str, Any]:
    resolved = json.loads(json.dumps(payload))
    litellm_params = resolved.get("litellm_params")
    if not isinstance(litellm_params, dict):
        return resolved

    api_key = litellm_params.get("api_key")
    if isinstance(api_key, str) and api_key.startswith("os.environ/"):
        env_name = api_key.split("/", 1)[1]
        value = os.environ.get(env_name)
        if not value:
            raise RuntimeError(f"{env_name} is required to seed DB-backed LiteLLM models")
        litellm_params["api_key"] = value
    return resolved


def _can_adopt(existing: dict[str, Any], desired: dict[str, Any]) -> bool:
    info = existing.get("model_info") or {}
    params = existing.get("litellm_params") or {}
    candidate = desired["litellm_params"]
    name = desired["model_name"]
    return (
        info.get("db_model") is True
        and info.get("key") == name
        and (info.get("huawei_maas") or {}).get("id") == name
        and existing.get("model_name") == name
        and params.get("model") in (candidate["model"], "openai/" + candidate["model"])
        and params.get("custom_llm_provider") == candidate.get("custom_llm_provider")
        and params.get("api_base") == candidate.get("api_base")
    )


CATALOG_PRICES = {"input_cost_per_token", "output_cost_per_token", "cache_read_input_token_cost"}
CATALOG_PARAMS = CATALOG_PRICES | {"model", "api_base"}
CATALOG_MODEL_INFO = CATALOG_PRICES | {
    "key", "max_tokens", "max_input_tokens", "max_output_tokens", "supports_system_messages",
    "supports_function_calling", "supports_vision", "huawei_maas", "huawei_catalog_managed",
}


def seed_models(
    base_url: str, master_key: str, seed_path: Path, *, add_missing_only: bool = False,
    existing_inventory: Path | None = None,
) -> None:
    models = json.loads(seed_path.read_text(encoding="utf-8"))
    if not isinstance(models, list) or not models:
        raise ValueError("model seed must contain at least one model")
    desired = {}
    for source in models:
        model = source
        huawei = model["model_info"].get("huawei_maas", {})
        if "pricing" in huawei:
            validate_pricing(huawei["pricing"], model["model_name"])
        model_id = "huawei-maas-" + model["model_name"].replace(".", "-")
        if model_id in desired:
            raise ValueError(f"duplicate deployment ID: {model_id}")
        model["model_info"].update(id=model_id, db_model=True, huawei_catalog_managed=True)
        desired[model_id] = model

    info = request_json(base_url, "/model/info", master_key)
    if add_missing_only:
        existing_names = {item.get("model_name") for item in info["data"]}
        existing_ids = {(item.get("model_info") or {}).get("id") for item in info["data"]}
        if existing_inventory is not None:
            for row in json.loads(existing_inventory.read_text(encoding="utf-8")):
                existing_ids.add(row["model_id"])
                existing_names.update((row["model_name"], row.get("team_public_model_name")))
        for model_id, model in desired.items():
            name = model["model_name"]
            if name in existing_names or model_id in existing_ids:
                print(f"kept existing LiteLLM model {name}", flush=True)
                continue
            payload = resolve_env_refs_for_litellm(model)
            request_json(base_url, "/model/new", master_key, method="POST", payload=payload)
            print(f"seeded Huawei MaaS model {name}", flush=True)
        return

    existing = {
        item["model_info"]["id"]: item
        for item in info.get("data", [])
        if (item.get("model_info") or {}).get("id")
    }
    for model_id, model in desired.items():
        old = existing.get(model_id)
        if old and old["model_info"].get("huawei_catalog_managed") is not True and not _can_adopt(old, model):
            raise ValueError(f"a custom deployment uses catalog ID {model_id}")

    new_models = {
        model_id: resolve_env_refs_for_litellm(model)
        for model_id, model in desired.items() if model_id not in existing
    }
    for model_id, model in desired.items():
        if model_id in existing:
            model_info = {key: value for key, value in model["model_info"].items() if key in CATALOG_MODEL_INFO}
            params = {key: value for key, value in model["litellm_params"].items() if key in CATALOG_PARAMS}
            path = "/model/" + quote(model_id, safe="") + "/update"
            request_json(base_url, path, master_key, method="PATCH", payload={"model_info": model_info, "litellm_params": params})
        else:
            request_json(base_url, "/model/new", master_key, method="POST", payload=new_models[model_id])
        print(f"seeded Huawei MaaS model {model['model_name']}", flush=True)

    for model_id, model in existing.items():
        if model_id not in desired and model["model_info"].get("huawei_catalog_managed") is True:
            request_json(
                base_url, "/model/delete", master_key, method="POST",
                payload={"id": model_id}, ignore_statuses={404},
            )


def main() -> None:
    parser = argparse.ArgumentParser(description="Seed generated Huawei MaaS models into LiteLLM DB")
    parser.add_argument("--base-url", default=os.environ.get("LITELLM_BASE_URL", "http://litellm:4000"))
    parser.add_argument("--master-key", default=os.environ.get("LITELLM_MASTER_KEY", "sk-huawei-maas-local"))
    parser.add_argument("--seed-path", default=os.environ.get("MODEL_SEED_PATH", "/workspace/generated/model_seed.json"))
    parser.add_argument("--ready-timeout", type=int, default=120)
    parser.add_argument("--add-missing-only", action="store_true", help="Keep all existing deployments and aliases")
    parser.add_argument("--existing-inventory", type=Path, help="PostgreSQL deployment inventory from preflight")
    args = parser.parse_args()

    wait_for_ready(args.base_url, args.ready_timeout)
    seed_models(
        args.base_url, args.master_key, Path(args.seed_path),
        add_missing_only=args.add_missing_only, existing_inventory=args.existing_inventory,
    )


if __name__ == "__main__":
    main()
