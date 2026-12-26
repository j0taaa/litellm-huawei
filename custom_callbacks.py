from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import os
import sys
import uuid
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from fastapi import HTTPException
from litellm.integrations.custom_logger import CustomLogger

sys.path.insert(0, str(Path(__file__).resolve().parent))

import huawei_proxy_transport
from huawei_proxy_transport import authenticated_bearer, is_internal_helper, proxy_metadata, proxy_secret, strip_reserved_metadata
from huawei_litellm.pricing import find_model, model_cost_usd
from huawei_litellm.image_support import (
    DEFAULT_EXTRACTION_PROMPT, ImageSupportConfig, ImageSupportError,
    apply_image_support, image_support_config_from_row, iter_image_parts,
)
from huawei_litellm.prompt_policies import PromptPolicyBlocked, apply_prompt_policies, apply_helper_text_policies
from huawei_litellm.prompt_skills import apply_prompt_skills
from huawei_litellm.time_access import is_time_access_allowed, time_access_from_metadata
from huawei_litellm.token_budget import estimate_request_tokens, parse_duration, token_budget_from_metadata
from huawei_litellm.web_search import WebSearchError, apply_web_search


logger = logging.getLogger(__name__)
_RESERVATION_SECRET = proxy_secret("token-reservation")


class HuaweiMaaSCostLogger(CustomLogger):
    def __init__(self) -> None:
        self.catalog_path = Path(os.environ.get("HUAWEI_MAAS_CATALOG_PATH", "/app/generated/huawei_catalog.json"))
        self._catalog: dict[str, Any] | None = None
        self._mtime_ns: int | None = None
        self._pool = None
        self._pool_lock = asyncio.Lock()
        self.default_completion_reserve = int(os.environ.get("HUAWEI_TOKEN_BUDGET_DEFAULT_COMPLETION_RESERVE", "4096"))
        self.reservation_ttl_seconds = int(os.environ.get("HUAWEI_TOKEN_BUDGET_RESERVATION_TTL_SECONDS", "3600"))

    async def async_pre_call_hook(self, user_api_key_dict, cache, data: dict, call_type: str):
        _strip_reserved_metadata(data)
        auth_metadata = _auth_metadata(user_api_key_dict)
        team_id = _team_identifier(user_api_key_dict)
        team_metadata = await self._team_metadata(team_id)
        key_id = _key_identifier(user_api_key_dict)
        try:
            team_time_access = time_access_from_metadata(team_metadata)
            key_time_access = time_access_from_metadata(auth_metadata)
        except ValueError as exc:
            raise HTTPException(
                status_code=403,
                detail={"error": "time_access_invalid_config", "message": str(exc)},
            ) from exc
        for source, time_access in (("team", team_time_access), ("key", key_time_access)):
            if time_access is not None and not is_time_access_allowed(time_access):
                raise HTTPException(
                    status_code=403,
                    detail={"error": "time_access_denied", "source": source, "timezone": time_access.timezone},
                )

        if not is_internal_helper():
            try:
                data = apply_prompt_policies(data, auth_metadata, stage="inspect").data
                data = await self._augment_request(data, team_metadata, auth_metadata, user_api_key_dict)
                data = apply_prompt_policies(data, auth_metadata, stage="append").data
            except PromptPolicyBlocked as exc:
                raise HTTPException(
                    status_code=403,
                    detail={"error": "prompt_policy_blocked", **exc.match},
                ) from exc
            except ValueError as exc:
                raise HTTPException(
                    status_code=403,
                    detail={"error": "prompt_policy_invalid_config", "message": str(exc)},
                ) from exc
            data = apply_prompt_skills(data, auth_metadata)

        team_budget = token_budget_from_metadata(team_metadata)
        key_budget = token_budget_from_metadata(auth_metadata)
        if team_budget is None and key_budget is None:
            return data

        if key_budget is not None and not key_id:
            raise HTTPException(status_code=429, detail={"error": "token_budget_key_missing"})
        if team_budget is not None and not team_id:
            raise HTTPException(status_code=429, detail={"error": "token_budget_team_missing"})

        model_id = _request_model_id(data)
        model_max_output_tokens = self._model_max_output_tokens(model_id)
        estimated_tokens = estimate_request_tokens(
            data,
            default_completion_reserve=self.default_completion_reserve,
            model_max_output_tokens=model_max_output_tokens,
        )
        reservations: list[dict[str, Any]] = []
        try:
            for source, budget_key, budget in (
                ("team", f"team:{team_id}" if team_budget is not None else None, team_budget),
                ("key", key_id, key_budget),
            ):
                if budget is None or not budget_key:
                    continue
                reservation = {
                    "reservation_id": str(uuid.uuid4()),
                    "key_id": budget_key,
                    "source": source,
                    "estimated_tokens": estimated_tokens,
                }
                reservation["signature"] = _reservation_signature(reservation)
                reservations.append(reservation)
                await self._reserve_tokens(
                    key_id=budget_key,
                    reservation_id=reservation["reservation_id"],
                    estimated_tokens=estimated_tokens,
                    max_tokens=budget.max_tokens,
                    reset_duration=budget.reset_duration,
                )
        except BaseException as exc:
            # A database exception or cancellation can occur after an insert commits.
            # A rejected quota check has already rolled back the current reservation.
            if isinstance(exc, HTTPException):
                reservations.pop()
            await self._settle_reservations(reservations)
            raise

        metadata = proxy_metadata(data)
        metadata["huawei_token_budget_reservations"] = reservations
        if len(reservations) == 1:
            metadata["huawei_token_budget_reservation"] = reservations[0]
        return data

    async def _augment_request(self, data, team_metadata, auth_metadata, auth):
        request_api_key = _request_api_key(auth)

        def inspect_text(value):
            return apply_helper_text_policies(value, auth_metadata)

        image_support_metadata = _image_support_metadata(team_metadata, auth_metadata)
        if image_support_metadata and any(iter_image_parts(data)):
            try:
                supports_vision = await self._model_supports_vision(_request_model_id(data))
                data = await apply_image_support(
                    data,
                    config=None if supports_vision else _image_support_config_for_metadata(
                        await self._image_support_config(), image_support_metadata,
                    ),
                    supports_vision=supports_vision,
                    api_key=request_api_key,
                    inspect_text=inspect_text,
                )
            except ImageSupportError as exc:
                raise HTTPException(
                    status_code=exc.status_code or (502 if str(exc).startswith("image_extraction_failed") else 400),
                    detail={"error": str(exc)},
                ) from exc

        try:
            return await apply_web_search(
                data,
                team_metadata=team_metadata,
                key_metadata=auth_metadata,
                api_key=request_api_key,
                inspect_text=inspect_text,
            )
        except WebSearchError as exc:
            raise HTTPException(
                status_code=exc.status_code or 502,
                detail={"error": "web_search_failed", "message": str(exc)},
            ) from exc

    async def _settle_reservations(self, reservations, *, actual_tokens=0):
        # Try every reservation even when settling one fails.
        results = await asyncio.gather(
            *(self._reconcile_reservation(reservation, actual_tokens=actual_tokens) if actual_tokens
              else self._release_reservation(reservation) for reservation in reservations),
            return_exceptions=True,
        )
        for result in results:
            if isinstance(result, BaseException):
                logger.error("Huawei token reservation settlement failed (%s); stale cleanup will retry", type(result).__name__)

    async def async_log_success_event(self, kwargs, response_obj, start_time, end_time):
        usage = _usage(response_obj)
        reservations = _trusted_reservations(kwargs)
        if reservations:
            actual_tokens = _actual_total_tokens(usage) if usage else 0
            await self._settle_reservations(reservations, actual_tokens=max(1, actual_tokens))

        if not usage:
            return

        model_id = _configured_model(kwargs)
        if not model_id:
            return

        cost = self._set_huawei_response_cost(model_id, response_obj, usage, at=_request_started_at(kwargs) or start_time)
        if cost is None:
            return

        print(
            (
                "huawei_maas_cost "
                f"model={model_id} "
                f"prompt_tokens={cost['prompt_tokens']} "
                f"completion_tokens={cost['completion_tokens']} "
                f"exact_cost_usd={cost['exact_cost']:.12f}"
            ),
            flush=True,
        )

    async def async_post_call_failure_hook(self, request_data, original_exception, user_api_key_dict, traceback_str=None):
        # Settle on terminal proxy failure. A failed deployment may still be retried by the router.
        await self._settle_reservations(_trusted_reservations(request_data))

    async def async_post_call_success_deployment_hook(self, request_data: dict, response, call_type):
        # Price the deployment response before LiteLLM builds its spend log payload.
        model_id = _configured_model(request_data) or _request_model_id(request_data)
        if model_id and hasattr(response, "_hidden_params"):
            self._set_huawei_response_cost(model_id, response, at=_request_started_at(request_data))
        return response

    async def async_post_call_success_hook(self, data: dict, user_api_key_dict, response):
        model_id = _request_model_id(data)
        if model_id:
            self._set_huawei_response_cost(model_id, response, at=_request_started_at(data))
        return response

    def price_stream_response(self, response, details, start_time):
        model = _configured_model(details)
        if model and hasattr(response, "_hidden_params"):
            self._set_huawei_response_cost(model, response, at=_request_started_at(details) or start_time)

    def _load_catalog(self) -> dict[str, Any]:
        stat = self.catalog_path.stat()
        if self._catalog is None or self._mtime_ns != stat.st_mtime_ns:
            with self.catalog_path.open("r", encoding="utf-8") as handle:
                self._catalog = json.load(handle)
            self._mtime_ns = stat.st_mtime_ns
        return self._catalog

    def _model_max_output_tokens(self, model_id: str | None) -> int | None:
        if not model_id:
            return None
        model = find_model(self._load_catalog(), model_id)
        if not model:
            return None
        limits = model.get("limits") if isinstance(model, dict) else None
        value = limits.get("maxOutputTokens") if isinstance(limits, dict) else None
        return value if isinstance(value, int) else None

    def _set_huawei_response_cost(self, model_id: str, response_obj, usage: dict[str, Any] | None = None,
                                  *, at: datetime | None = None) -> dict[str, Any] | None:
        usage = usage or _usage(response_obj)
        if not usage:
            return None

        model = find_model(self._load_catalog(), model_id)
        if not model:
            return None

        prompt_tokens = int(usage.get("prompt_tokens") or usage.get("input_tokens") or 0)
        completion_tokens = int(usage.get("completion_tokens") or usage.get("output_tokens") or 0)
        details = usage.get("prompt_tokens_details") or usage.get("input_tokens_details") or {}
        cached_tokens = details.get("cached_tokens", 0) if isinstance(details, dict) else 0
        exact_cost = model_cost_usd(
            model, prompt_tokens, completion_tokens, cached_tokens=int(cached_tokens or 0), at=at,
        )

        hidden_params = getattr(response_obj, "_hidden_params", None) or {}
        if not isinstance(hidden_params, dict):
            hidden_params = hidden_params.model_dump() if hasattr(hidden_params, "model_dump") else {}
        hidden_params["response_cost"] = exact_cost
        hidden_params["huawei_maas_response_cost"] = exact_cost
        hidden_params["huawei_maas_prompt_tokens"] = prompt_tokens
        hidden_params["huawei_maas_completion_tokens"] = completion_tokens
        additional_headers = hidden_params.get("additional_headers")
        if not isinstance(additional_headers, dict):
            additional_headers = {}
        additional_headers["llm_provider-x-litellm-response-cost"] = str(exact_cost)
        hidden_params["additional_headers"] = additional_headers
        response_obj._hidden_params = hidden_params
        return {"exact_cost": exact_cost, "prompt_tokens": prompt_tokens, "completion_tokens": completion_tokens}

    async def _reserve_tokens(
        self,
        *,
        key_id: str,
        reservation_id: str,
        estimated_tokens: int,
        max_tokens: int,
        reset_duration: str | None,
    ) -> None:
        pool = await self._db_pool()
        async with pool.acquire() as conn:
            async with conn.transaction():
                now = datetime.now(timezone.utc)
                window_start, window_end = _window_bounds(now, reset_duration)
                await conn.execute(
                    """
                    INSERT INTO huawei_token_budget_windows
                      (key_id, window_start, window_end, reset_duration, max_tokens)
                    VALUES ($1, $2, $3, $4, $5)
                    ON CONFLICT (key_id) DO NOTHING
                    """,
                    key_id, window_start, window_end, reset_duration, max_tokens,
                )
                row = await conn.fetchrow(
                    "SELECT * FROM huawei_token_budget_windows WHERE key_id = $1 FOR UPDATE",
                    key_id,
                )
                now = datetime.now(timezone.utc)
                if _window_expired(row["window_end"], now) or row["reset_duration"] != reset_duration:
                    window_start, window_end = _window_bounds(now, reset_duration)
                    used_tokens = reserved_tokens = 0
                    await conn.execute("DELETE FROM huawei_token_budget_reservations WHERE key_id = $1", key_id)
                else:
                    window_start, window_end = row["window_start"], row["window_end"]
                    used_tokens = row["used_tokens"]
                    reserved_tokens = max(0, row["reserved_tokens"] - await self._cleanup_stale_reservations(conn, key_id))

                if used_tokens + reserved_tokens + estimated_tokens > max_tokens:
                    raise HTTPException(
                        status_code=429,
                        detail={
                            "error": "token_budget_exceeded",
                            "max_tokens": max_tokens,
                            "used_tokens": used_tokens,
                            "reserved_tokens": reserved_tokens,
                            "requested_tokens": estimated_tokens,
                        },
                    )

                await conn.execute(
                    """
                    UPDATE huawei_token_budget_windows SET
                      window_start = $2, window_end = $3, reset_duration = $4, max_tokens = $5,
                      used_tokens = $6, reserved_tokens = $7, updated_at = now()
                    WHERE key_id = $1
                    """,
                    key_id,
                    window_start,
                    window_end,
                    reset_duration,
                    max_tokens,
                    used_tokens,
                    reserved_tokens + estimated_tokens,
                )
                await conn.execute(
                    """
                    INSERT INTO huawei_token_budget_reservations (reservation_id, key_id, estimated_tokens, created_at)
                    VALUES ($1, $2, $3, now())
                    """,
                    reservation_id,
                    key_id,
                    estimated_tokens,
                )

    async def _reconcile_reservation(self, reservation: dict[str, Any], *, actual_tokens: int) -> None:
        pool = await self._db_pool()
        async with pool.acquire() as conn:
            async with conn.transaction():
                # All operations lock the window before touching its reservations.
                await conn.fetchval(
                    "SELECT key_id FROM huawei_token_budget_windows WHERE key_id = $1 FOR UPDATE",
                    reservation["key_id"],
                )
                estimate = await conn.fetchval(
                    """
                    DELETE FROM huawei_token_budget_reservations
                    WHERE reservation_id = $1 AND key_id = $2 RETURNING estimated_tokens
                    """,
                    reservation["reservation_id"], reservation["key_id"],
                )
                if estimate is not None:
                    await conn.execute(
                        """
                        UPDATE huawei_token_budget_windows
                        SET used_tokens = used_tokens + $2,
                            reserved_tokens = GREATEST(0, reserved_tokens - $3),
                            updated_at = now()
                        WHERE key_id = $1
                        """,
                        reservation["key_id"], actual_tokens, estimate,
                    )

    async def _release_reservation(self, reservation: dict[str, Any]) -> None:
        await self._reconcile_reservation(reservation, actual_tokens=0)

    async def _cleanup_stale_reservations(self, conn, key_id: str) -> int:
        return await conn.fetchval(
            """
            WITH stale AS (
                DELETE FROM huawei_token_budget_reservations
                WHERE key_id = $1 AND created_at < now() - $2::interval
                RETURNING estimated_tokens
            )
            SELECT COALESCE(sum(estimated_tokens), 0)::bigint FROM stale
            """,
            key_id, timedelta(seconds=self.reservation_ttl_seconds),
        )

    async def _team_metadata(self, team_id: str | None) -> dict[str, Any] | None:
        if not team_id:
            return None
        pool = await self._db_pool()
        async with pool.acquire() as conn:
            row = await conn.fetchrow('SELECT metadata FROM "LiteLLM_TeamTable" WHERE team_id = $1', team_id)
        if not row:
            return None
        return _json_object(row["metadata"])

    async def _image_support_config(self):
        pool = await self._db_pool()
        async with pool.acquire() as conn:
            row = await conn.fetchrow("SELECT * FROM image_support_settings WHERE id = 'global'")
        return image_support_config_from_row(row)

    async def _model_supports_vision(self, model_id: str | None) -> bool:
        if not model_id:
            return False
        pool = await self._db_pool()
        async with pool.acquire() as conn:
            row = await conn.fetchrow('SELECT model_info FROM "LiteLLM_ProxyModelTable" WHERE model_name = $1', model_id)
        if not row:
            return False
        model_info = _json_object(row["model_info"])
        if model_info is None:
            return False
        huawei_maas = model_info.get("huawei_maas")
        if isinstance(huawei_maas, dict) and isinstance(huawei_maas.get("supports_vision"), bool):
            return bool(huawei_maas["supports_vision"])
        return bool(model_info.get("supports_vision"))

    async def _db_pool(self):
        if self._pool is not None:
            return self._pool

        async with self._pool_lock:
            if self._pool is None:
                import asyncpg

                database_url = os.environ.get("DATABASE_URL")
                if not database_url:
                    raise HTTPException(status_code=500, detail={"error": "token_budget_database_url_missing"})
                pool = await asyncpg.create_pool(
                    _asyncpg_database_url(database_url), init=_init_db_connection, min_size=1, max_size=4,
                )
                try:
                    await self._prepare_db_schema(pool)
                except BaseException:
                    await pool.close()
                    raise
                self._pool = pool
        return self._pool

    async def _prepare_db_schema(self, pool):
        async with pool.acquire() as conn, conn.transaction():
            await conn.execute("SELECT pg_advisory_xact_lock(5217671095990923)")
            await conn.execute(
                """
                CREATE TABLE IF NOT EXISTS huawei_token_budget_windows (
                  key_id TEXT PRIMARY KEY,
                  window_start TIMESTAMPTZ NOT NULL,
                  window_end TIMESTAMPTZ NULL,
                  reset_duration TEXT NULL,
                  max_tokens BIGINT NOT NULL,
                  used_tokens BIGINT NOT NULL DEFAULT 0,
                  reserved_tokens BIGINT NOT NULL DEFAULT 0,
                  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
                )
                """
            )
            await conn.execute(
                """
                CREATE TABLE IF NOT EXISTS huawei_token_budget_reservations (
                  reservation_id TEXT PRIMARY KEY,
                  key_id TEXT NOT NULL REFERENCES huawei_token_budget_windows(key_id) ON DELETE CASCADE,
                  estimated_tokens BIGINT NOT NULL,
                  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
                )
                """
            )
            await conn.execute(
                """
                CREATE INDEX IF NOT EXISTS huawei_token_budget_reservations_key_created_idx
                ON huawei_token_budget_reservations (key_id, created_at)
                """
            )
            await conn.execute(
                """
                CREATE TABLE IF NOT EXISTS image_support_settings (
                  id TEXT PRIMARY KEY,
                  enabled BOOLEAN NOT NULL DEFAULT FALSE,
                  openrouter_api_key TEXT NOT NULL DEFAULT '',
                  vision_model TEXT NOT NULL DEFAULT 'gpt-4o-mini',
                  extraction_prompt TEXT NOT NULL DEFAULT '',
                  max_tokens INTEGER NOT NULL DEFAULT 1200,
                  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
                )
                """
            )


def _request_started_at(data: dict[str, Any]) -> datetime | None:
    params = data.get("litellm_params", data)
    request = params.get("proxy_server_request") or data.get("proxy_server_request")
    arrival = request.get("arrival_time") if isinstance(request, dict) else None
    return datetime.fromtimestamp(arrival, tz=timezone.utc) if isinstance(arrival, (int, float)) else None


def _configured_model(kwargs: dict[str, Any]) -> str | None:
    model = kwargs.get("model")
    if isinstance(model, str) and model.startswith("openai/"):
        return model.removeprefix("openai/")
    params = kwargs.get("litellm_params") or kwargs
    for bucket in ("metadata", "litellm_metadata"):
        metadata = params.get(bucket)
        model_info = metadata.get("model_info") if isinstance(metadata, dict) else None
        if isinstance(model_info, dict) and isinstance(model_info.get("key"), str):
            return model_info["key"]
    return None


def _request_model_id(data: dict[str, Any]) -> str | None:
    model = data.get("model")
    if isinstance(model, str):
        return model.removeprefix("openai/")
    return None


def _usage(response_obj) -> dict[str, Any] | None:
    usage = getattr(response_obj, "usage", None)
    if usage is None and isinstance(response_obj, dict):
        usage = response_obj.get("usage")
    if usage is None:
        return None
    if hasattr(usage, "model_dump"):
        return usage.model_dump()
    if isinstance(usage, dict):
        return usage
    result = {}
    for key in ("prompt_tokens", "completion_tokens", "total_tokens", "input_tokens", "output_tokens"):
        if hasattr(usage, key):
            result[key] = getattr(usage, key)
    return result


def _actual_total_tokens(usage: dict[str, Any]) -> int:
    total = usage.get("total_tokens")
    if isinstance(total, int) and total > 0:
        return total
    prompt_tokens = int(usage.get("prompt_tokens") or usage.get("input_tokens") or 0)
    completion_tokens = int(usage.get("completion_tokens") or usage.get("output_tokens") or 0)
    return prompt_tokens + completion_tokens


def _auth_metadata(user_api_key_dict: Any) -> dict[str, Any] | None:
    metadata = _auth_value(user_api_key_dict, "metadata")
    return metadata if isinstance(metadata, dict) else None


def _image_support_metadata(team_metadata: dict[str, Any] | None, key_metadata: dict[str, Any] | None) -> dict[str, Any] | None:
    merged: dict[str, Any] = {}
    for metadata in (team_metadata, key_metadata):
        if not isinstance(metadata, dict):
            continue
        value = metadata.get("huawei_image_support")
        if isinstance(value, dict) and value.get("enabled") is True:
            merged.update(value)
    return merged or None


def _image_support_config_for_metadata(config: Any, metadata: dict[str, Any]) -> ImageSupportConfig:
    def field(name: str, default: Any = ""):
        if isinstance(config, dict):
            return config.get(name, default)
        return getattr(config, name, default)

    vision_model = metadata.get("vision_model") if isinstance(metadata.get("vision_model"), str) else ""
    extraction_prompt = metadata.get("extraction_prompt") if isinstance(metadata.get("extraction_prompt"), str) else ""
    return ImageSupportConfig(
        enabled=True,
        openrouter_api_key=str(field("openrouter_api_key", "") or os.environ.get("OPENROUTER_API_KEY", "")),
        vision_model=vision_model or str(field("vision_model", "") or "gpt-4o-mini"),
        extraction_prompt=extraction_prompt or str(field("extraction_prompt", "") or DEFAULT_EXTRACTION_PROMPT),
        max_tokens=max(1, int(field("max_tokens", 1200) or 1200)),
    )


def _key_identifier(user_api_key_dict: Any) -> str | None:
    for field in ("token", "key_name", "key_alias"):
        value = _auth_value(user_api_key_dict, field)
        if isinstance(value, str) and value:
            return value
    api_key = _auth_value(user_api_key_dict, "api_key")
    if isinstance(api_key, str) and api_key:
        return "sha256:" + hashlib.sha256(api_key.encode("utf-8")).hexdigest()
    return None


def _request_api_key(user_api_key_dict: Any) -> str | None:
    for field in ("api_key", "token"):
        identity = _auth_value(user_api_key_dict, field)
        credential = authenticated_bearer(identity)
        if credential:
            return credential
    return None


def _team_identifier(user_api_key_dict: Any) -> str | None:
    value = _auth_value(user_api_key_dict, "team_id")
    return value if isinstance(value, str) and value else None


def _auth_value(user_api_key_dict: Any, field: str) -> Any:
    if isinstance(user_api_key_dict, dict):
        return user_api_key_dict.get(field)
    if hasattr(user_api_key_dict, field):
        return getattr(user_api_key_dict, field)
    if hasattr(user_api_key_dict, "model_dump"):
        return user_api_key_dict.model_dump().get(field)
    return None


def _strip_reserved_metadata(data: dict) -> None:
    request = data.get("proxy_server_request")
    snapshot = request.get("body") if isinstance(request, dict) else None
    for container in (data, snapshot):
        if isinstance(container, dict):
            for field in ("metadata", "litellm_metadata"):
                strip_reserved_metadata(container.get(field))


def _reservation_signature(reservation: dict) -> str:
    value = json.dumps([reservation["reservation_id"], reservation["key_id"], reservation["estimated_tokens"]])
    return hmac.new(_RESERVATION_SECRET, value.encode(), "sha256").hexdigest()


def _trusted_reservations(kwargs: dict[str, Any]) -> list[dict[str, Any]]:
    return [
        reservation for reservation in _reservations_from_kwargs(kwargs)
        if "signature" in reservation and hmac.compare_digest(reservation["signature"], _reservation_signature(reservation))
    ]


def _reservations_from_kwargs(kwargs: dict[str, Any]) -> list[dict[str, Any]]:
    for data in (kwargs, kwargs.get("litellm_params", {})):
        for bucket in ("metadata", "litellm_metadata"):
            parsed = _parse_reservations(data.get(bucket))
            if parsed:
                return parsed
    return []


def _parse_reservations(metadata) -> list[dict[str, Any]]:
    if not isinstance(metadata, dict):
        return []
    reservations = metadata.get("huawei_token_budget_reservations")
    if isinstance(reservations, list):
        parsed = [_reservation_from_value(item) for item in reservations]
        return [reservation for reservation in parsed if reservation is not None]
    reservation = _reservation_from_value(metadata.get("huawei_token_budget_reservation"))
    return [reservation] if reservation is not None else []


def _reservation_from_value(reservation: Any) -> dict[str, Any] | None:
    if not isinstance(reservation, dict):
        return None
    reservation_id = reservation.get("reservation_id")
    key_id = reservation.get("key_id")
    estimated_tokens = reservation.get("estimated_tokens")
    if not isinstance(reservation_id, str) or not isinstance(key_id, str):
        return None
    if not isinstance(estimated_tokens, int):
        return None
    signature = reservation.get("signature")
    return {
        **({"signature": signature} if isinstance(signature, str) and signature.isascii() else {}),
        "reservation_id": reservation_id,
        "key_id": key_id,
        "source": reservation.get("source") if isinstance(reservation.get("source"), str) else "key",
        "estimated_tokens": estimated_tokens,
    }


def _window_bounds(now: datetime, reset_duration: str | None) -> tuple[datetime, datetime | None]:
    duration = parse_duration(reset_duration)
    if duration is None:
        return now, None
    return now, now + duration


def _window_expired(window_end: datetime | None, now: datetime) -> bool:
    if window_end is None:
        return False
    return window_end <= now


def _asyncpg_database_url(database_url: str) -> str:
    split = urlsplit(database_url)
    supported = {
        "host", "port", "dbname", "database", "user", "password", "passfile",
        "sslmode", "sslcert", "sslkey", "sslrootcert", "sslcrl", "sslpassword", "sslnegotiation",
        "ssl_min_protocol_version", "ssl_max_protocol_version", "target_session_attrs", "krbsrvname", "gsslib",
        "application_name", "options",
        "statement_timeout", "lock_timeout", "idle_in_transaction_session_timeout",
    }
    query = urlencode([(key, value) for key, value in parse_qsl(split.query, keep_blank_values=True) if key in supported])
    return urlunsplit((split.scheme, split.netloc, split.path, query, split.fragment))



async def _init_db_connection(connection) -> None:
    for type_name in ("json", "jsonb"):
        await connection.set_type_codec(type_name, schema="pg_catalog", encoder=json.dumps, decoder=json.loads)


def _json_object(value: Any) -> dict[str, Any] | None:
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            return None
    return value if isinstance(value, dict) else None


proxy_handler_instance = HuaweiMaaSCostLogger()
huawei_proxy_transport.stream_pricer = proxy_handler_instance.price_stream_response
