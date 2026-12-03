from __future__ import annotations

import json
import math
import os
import urllib.request
from dataclasses import dataclass
from typing import Any


DEFAULT_CATALOG_URL = "https://catalog.hwctools.site/models"
DEFAULT_OPENAI_BASE = "https://api-ap-southeast-1.modelarts-maas.com/openai/v1"


@dataclass(frozen=True)
class CatalogSource:
    url: str = DEFAULT_CATALOG_URL
    timeout_seconds: float = 20

    def fetch(self) -> dict[str, Any]:
        with urllib.request.urlopen(self.url, timeout=self.timeout_seconds) as response:
            if response.status != 200:
                raise ValueError(f"catalog returned HTTP {response.status}")
            return json.loads(response.read().decode("utf-8"))


def load_catalog(path_or_url: str | None = None) -> dict[str, Any]:
    source = path_or_url or os.environ.get("CATALOG_URL", DEFAULT_CATALOG_URL)
    if source.startswith(("http://", "https://")):
        return CatalogSource(source).fetch()
    with open(source, "r", encoding="utf-8") as handle:
        return json.load(handle)


def validate_catalog(catalog: dict[str, Any]) -> None:
    if catalog.get("provider") != "Huawei Cloud":
        raise ValueError("catalog provider must be Huawei Cloud")
    if catalog.get("service") != "MaaS":
        raise ValueError("catalog service must be MaaS")

    endpoints = catalog.get("endpoints")
    if not isinstance(endpoints, dict) or not isinstance(endpoints.get("openaiCompatible"), str) or not endpoints["openaiCompatible"]:
        raise ValueError("catalog must include endpoints.openaiCompatible")

    models = catalog.get("models")
    if not isinstance(models, list) or not models:
        raise ValueError("catalog must include at least one model")

    seen_ids: set[str] = set()
    for index, model in enumerate(models):
        model_id = _require_str(model, "id", f"models[{index}]")
        if model_id in seen_ids:
            raise ValueError(f"duplicate model id: {model_id}")
        seen_ids.add(model_id)

        _require_str(model, "name", f"models[{index}]")
        pricing = _require_dict(model, "pricing", f"models[{index}]")
        validate_pricing(pricing, model_id)

        limits = _require_dict(model, "limits", f"models[{index}]")
        for key in ("contextWindowTokens", "maxInputTokens", "maxOutputTokens"):
            value = limits.get(key)
            if not _is_integer(value) or value <= 0:
                raise ValueError(f"{model_id}.limits.{key} must be a positive integer")


def validate_pricing(pricing: dict[str, Any], model_id: str) -> None:
    if not isinstance(pricing, dict):
        raise ValueError(f"{model_id}.pricing must be an object")
    _validate_ranges(pricing.get("input"), f"{model_id}.pricing.input")
    _validate_ranges(pricing.get("output"), f"{model_id}.pricing.output")
    if "cachedInput" in pricing:
        _validate_ranges(pricing["cachedInput"], f"{model_id}.pricing.cachedInput")
    if "offPeak" in pricing:
        label = f"{model_id}.pricing.offPeak"
        off_peak = _require_dict(pricing, "offPeak", f"{model_id}.pricing")
        for field in ("input", "output", "cachedInput"):
            _validate_ranges(off_peak.get(field), f"{label}.{field}")
        start, end, offset = (off_peak.get(field) for field in ("startHour", "endHour", "utcOffsetHours"))
        if not _is_integer(start) or not _is_integer(end) or not (0 <= start <= 23 and 0 <= end <= 23) or start == end:
            raise ValueError(f"{label} must have distinct hours in the range 0–23")
        if not _is_integer(offset) or not (-23 <= offset <= 23):
            raise ValueError(f"{label}.utcOffsetHours must be an integer in the range -23–23")


def openai_base_url(catalog: dict[str, Any]) -> str:
    endpoints = catalog.get("endpoints") or {}
    return endpoints.get("openaiCompatible") or DEFAULT_OPENAI_BASE


def _validate_ranges(ranges: Any, label: str) -> None:
    if not isinstance(ranges, list) or not ranges:
        raise ValueError(f"{label} must include at least one price range")

    expected_start = 0
    for index, price_range in enumerate(ranges):
        if not isinstance(price_range, dict):
            raise ValueError(f"{label}[{index}] must be an object")
        start = price_range.get("start")
        end = price_range.get("end")
        price = price_range.get("tokenPriceUsdPerMillion")
        if not _is_integer(start) or start < 0:
            raise ValueError(f"{label}[{index}].start must be a non-negative integer")
        if not _is_integer(end) or end < start:
            raise ValueError(f"{label}[{index}].end must be an integer >= start")
        if start < expected_start:
            raise ValueError(f"{label}[{index}] overlaps the previous range")
        if start > expected_start:
            raise ValueError(f"{label}[{index}] leaves a gap after the previous range")
        if type(price) not in (int, float) or not math.isfinite(price) or price <= 0:
            raise ValueError(f"{label}[{index}].tokenPriceUsdPerMillion must be positive")
        expected_start = end + 1


def _require_dict(value: dict[str, Any], key: str, label: str) -> dict[str, Any]:
    result = value.get(key)
    if not isinstance(result, dict):
        raise ValueError(f"{label}.{key} must be an object")
    return result


def _is_integer(value: Any) -> bool:
    return type(value) is int or (type(value) is float and value.is_integer())


def _require_str(value: dict[str, Any], key: str, label: str) -> str:
    result = value.get(key) if isinstance(value, dict) else None
    if not isinstance(result, str) or not result:
        raise ValueError(f"{label}.{key} must be a non-empty string")
    return result
