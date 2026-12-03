import asyncio
import hashlib
import os
import uuid
from datetime import datetime, timezone

import pytest

from tests.test_team_config import HTTPException, HuaweiMaaSCostLogger, logger_with_team, run
from custom_callbacks import _asyncpg_database_url, _trusted_reservations
from huawei_litellm.pricing import model_cost_usd
from huawei_litellm.prompt_policies import apply_helper_text_policies
from huawei_proxy_transport import HuaweiProxyTransport, authenticated_bearer, open_helper_request
import huawei_proxy_transport


def policy(pattern, action="block"):
    return {
        "huawei_prompt_policies": {"policies": [{"id": "policy", "rules": [
            {"id": "fixture-rule", "pattern": pattern, "action": action},
        ]}]},
    }


def test_reserved_metadata_cannot_skip_policy_or_reach_helpers(monkeypatch):
    logger = logger_with_team(monkeypatch, {"huawei_image_support": {"enabled": True}})

    async def unexpected(*args, **kwargs):
        pytest.fail("helper called before policy evaluation")

    monkeypatch.setattr(logger, "_augment_request", unexpected)
    data = {
        "model": "glm-5.3",
        "messages": [{"role": "user", "content": "private fixture"}],
        "metadata": {"huawei_web_search_internal": True, "huawei_parent_key_metadata": {}, "ordinary": True},
        "litellm_metadata": {"huawei_parent_team_id": "untrusted", "spend_logs_metadata": {"huawei_tag": True}},
    }
    with pytest.raises(HTTPException) as exc:
        run(logger.async_pre_call_hook({"metadata": policy("private fixture")}, None, data, "chat"))

    assert exc.value.status_code == 403
    assert exc.value.detail["error"] == "prompt_policy_blocked"
    assert data["metadata"] == {"ordinary": True}
    assert data["litellm_metadata"] == {"spend_logs_metadata": {}}


def test_transport_authenticates_helper_header_and_uses_native_identity(monkeypatch):
    logger = logger_with_team(monkeypatch, None)
    credential = "sk-fixture"
    identity = hashlib.sha256(credential.encode()).hexdigest()
    result = {}

    async def unexpected(*args, **kwargs):
        pytest.fail("a trusted helper must not recurse into augmentation")

    monkeypatch.setattr(logger, "_augment_request", unexpected)

    async def app(scope, receive, send):
        result["bearer"] = authenticated_bearer(identity)
        result["unrelated"] = authenticated_bearer("other-token")
        assert b"x-huawei-local-helper" not in dict(scope["headers"])
        result["response"] = await logger.async_pre_call_hook(
            {"token": identity, "metadata": policy("private fixture")}, None,
            {"messages": [{"role": "user", "content": "private fixture"}]}, "chat",
        )

    monkeypatch.setenv("LITELLM_SALT_KEY", "transport-test-salt")
    transport = HuaweiProxyTransport(app)
    headers = [(b"authorization", b"Bearer sk-fixture")]

    with pytest.raises(HTTPException) as unauthorized:
        run(transport({"type": "http", "headers": headers + [(b"x-huawei-local-helper", b"wrong")]}, None, None))
    assert unauthorized.value.status_code == 403
    run(transport({
        "type": "http",
        "headers": headers + [(b"x-huawei-local-helper", huawei_proxy_transport._HELPER_SECRET)],
    }, None, None))
    assert result["bearer"] == credential
    assert result["unrelated"] is None
    assert "messages" in result["response"]
    assert authenticated_bearer(identity) is None


def test_helper_cannot_send_parent_credential_to_nonlocal_endpoint():
    from urllib.request import Request

    with pytest.raises(ValueError, match="local LiteLLM listener"):
        open_helper_request(Request("https://example.test/chat/completions"), timeout=1)


@pytest.mark.parametrize("pattern", ["[invalid", "(a|aa)+$"])
def test_invalid_or_slow_patterns_fail_closed(monkeypatch, pattern):
    logger = logger_with_team(monkeypatch, None)
    with pytest.raises(HTTPException) as exc:
        run(logger.async_pre_call_hook(
            {"metadata": policy(pattern)}, None, {"input": "a" * 12000 + "!"}, "responses",
        ))
    assert exc.value.status_code == 403
    assert exc.value.detail["error"] == "prompt_policy_invalid_config"


def test_helper_text_is_redacted_and_append_rules_only_apply_to_input():
    assert apply_helper_text_policies("a private fixture", policy("private", "redact")) == "a [REDACTED] fixture"
    assert apply_helper_text_policies("a public fixture", policy("public", "append")) == "a public fixture"


def test_untrusted_reservation_receipt_is_ignored():
    receipt = {"reservation_id": "other", "key_id": "other", "estimated_tokens": 10, "signature": "forged"}
    assert _trusted_reservations({"metadata": {"huawei_token_budget_reservations": [receipt]}}) == []


def test_prisma_connection_parameters_are_filtered():
    url = (
        "postgresql://user:example%40password@db:5432/litellm?schema=public"
        "&connection_limit=20&pool_timeout=60&pgbouncer=true&max_idle_connection_lifetime=300"
        "&sslmode=require&application_name=maas&fallback_application_name=libpq"
    )
    assert _asyncpg_database_url(url) == (
        "postgresql://user:example%40password@db:5432/litellm?sslmode=require&application_name=maas"
    )


def test_cached_and_deepseek_time_window_pricing():
    def rate(price):
        return [{"start": 0, "end": 1_000_000, "tokenPriceUsdPerMillion": price}]

    glm = {"pricing": {"input": rate(1.4), "output": rate(4.4), "cachedInput": rate(0.26)}}
    assert model_cost_usd(glm, 1000, 100, cached_tokens=500) == pytest.approx(0.00127)
    deepseek = {"pricing": {
        "input": rate(0.3), "output": rate(1.2), "cachedInput": rate(0.006),
        "offPeak": {
            "startHour": 21, "endHour": 8, "utcOffsetHours": 8,
            "input": rate(0.15), "output": rate(0.60), "cachedInput": rate(0.003),
        },
    }}
    for hour, minute, expected in [(12, 59, 0.000273), (13, 0, 0.0001365), (23, 59, 0.0001365), (0, 0, 0.000273)]:
        at = datetime(2026, 12, 3, hour, minute, tzinfo=timezone.utc)
        assert model_cost_usd(deepseek, 1000, 100, cached_tokens=500, at=at) == pytest.approx(expected)


@pytest.mark.skipif(not os.environ.get("HUAWEI_TEST_POSTGRES_URL"), reason="requires throwaway Postgres")
def test_postgres_metadata_vision_concurrency_and_settlement(monkeypatch):
    monkeypatch.setenv(
        "DATABASE_URL",
        os.environ["HUAWEI_TEST_POSTGRES_URL"] + "?max_idle_connection_lifetime=300&options=-cstatement_timeout%3D10000",
    )
    logger = HuaweiMaaSCostLogger()
    key_id = uuid.uuid4().hex

    async def check():
        pool = await logger._db_pool()
        try:
            async with pool.acquire() as conn:
                assert await conn.fetchval("SHOW statement_timeout") == "10s"
                await conn.execute('CREATE TABLE IF NOT EXISTS "LiteLLM_TeamTable" (team_id text PRIMARY KEY, metadata jsonb)')
                await conn.execute('''
                    CREATE TABLE IF NOT EXISTS "LiteLLM_ProxyModelTable" (
                        model_id text PRIMARY KEY, model_name text, model_info jsonb,
                        litellm_params jsonb, created_by text, updated_by text
                    )
                ''')
                await conn.execute(
                    'INSERT INTO "LiteLLM_TeamTable" (team_id, metadata) VALUES ($1, $2)',
                    key_id, {"fixture": True},
                )
                await conn.execute('''
                    INSERT INTO "LiteLLM_ProxyModelTable"
                        (model_id, model_name, model_info, litellm_params, created_by, updated_by)
                    VALUES ($1, $1, $2, $3, 'pytest', 'pytest')
                ''', key_id, {"supports_vision": True}, {})
            assert await logger._team_metadata(key_id) == {"fixture": True}
            assert await logger._model_supports_vision(key_id)
            results = await asyncio.gather(*[
                logger._reserve_tokens(
                    key_id=key_id, reservation_id=f"{key_id}:{i}", estimated_tokens=10, max_tokens=30, reset_duration=None,
                ) for i in range(32)
            ], return_exceptions=True)
            success = [f"{key_id}:{i}" for i, result in enumerate(results) if result is None]
            assert len(success) == 3
            assert all(result is None or (isinstance(result, HTTPException) and result.status_code == 429) for result in results)
            receipt = {"key_id": key_id, "reservation_id": success[0]}
            await asyncio.gather(*[logger._reconcile_reservation(receipt, actual_tokens=6) for _ in range(5)])
            await logger._release_reservation({"key_id": key_id, "reservation_id": success[1]})
            async with pool.acquire() as conn:
                row = await conn.fetchrow("SELECT used_tokens, reserved_tokens FROM huawei_token_budget_windows WHERE key_id=$1", key_id)
                assert tuple(row) == (6, 10)
                await conn.execute("UPDATE huawei_token_budget_windows SET window_end=now() - interval '1 minute' WHERE key_id=$1", key_id)
            await logger._reserve_tokens(
                key_id=key_id, reservation_id=f"{key_id}:new", estimated_tokens=10, max_tokens=30, reset_duration="1h",
            )
            await logger._reconcile_reservation({"key_id": key_id, "reservation_id": success[2]}, actual_tokens=10)
            async with pool.acquire() as conn:
                row = await conn.fetchrow("SELECT used_tokens, reserved_tokens FROM huawei_token_budget_windows WHERE key_id=$1", key_id)
                assert tuple(row) == (0, 10)
        finally:
            try:
                async with pool.acquire() as conn, conn.transaction():
                    await conn.execute('DELETE FROM "LiteLLM_ProxyModelTable" WHERE model_id = $1', key_id)
                    await conn.execute('DELETE FROM "LiteLLM_TeamTable" WHERE team_id = $1', key_id)
                    await conn.execute("DELETE FROM huawei_token_budget_windows WHERE key_id = $1", key_id)
            finally:
                await pool.close()

    run(check())


def test_reservation_failure_releases_both_attempts_on_non_http_error(monkeypatch):
    logger = logger_with_team(monkeypatch, {"huawei_token_budget": {"max_tokens": 100}})
    attempted = set()
    released = set()

    async def reserve(*, key_id, **kwargs):
        attempted.add(key_id)
        if key_id == "key-a":
            raise ConnectionError("connection lost while committing")

    async def release(reservation):
        released.add(reservation["key_id"])

    monkeypatch.setattr(logger, "_reserve_tokens", reserve)
    monkeypatch.setattr(logger, "_release_reservation", release)
    with pytest.raises(ConnectionError):
        run(logger.async_pre_call_hook(
            {"token": "key-a", "team_id": "team-a", "metadata": {"huawei_token_budget": {"max_tokens": 100}}},
            None, {"model": "glm-5.3", "input": "hello", "max_tokens": 10}, "chat",
        ))
    assert attempted == released == {"key-a", "team:team-a"}


def test_ingress_sanitizes_nested_reserved_metadata():
    metadata = {"items": [{"Huawei_PARENT_KEY_ID": "untrusted", "custom": {"huawei_reserved": True, "keep": 1}}]}
    huawei_proxy_transport.strip_reserved_metadata(metadata)
    assert metadata == {"items": [{"custom": {"keep": 1}}]}



@pytest.mark.parametrize("data", [
    {"input": [{"role": "user", "content": [{"type": "input_text", "text": "private fixture"}]}]},
    {"prompt": ["a harmless prompt", "private fixture"]},
])
def test_policy_covers_structured_responses_and_batch_prompts(monkeypatch, data):
    logger = logger_with_team(monkeypatch, None)
    with pytest.raises(HTTPException) as exc:
        run(logger.async_pre_call_hook({"metadata": policy("private fixture")}, None, data, "responses"))
    assert exc.value.status_code == 403


def test_helpers_see_redacted_text_before_append_rules(monkeypatch):
    logger = logger_with_team(monkeypatch, None)
    metadata = {"huawei_prompt_policies": {"policies": [{"rules": [
        {"id": "redact", "name": "Redact", "pattern": "private", "action": "redact", "replacement": "public"},
        {"id": "append", "name": "Append", "pattern": "public", "action": "append", "append_text": "Final instruction"},
    ]}]}}
    data = {"input": "private", "litellm_metadata": {}, "metadata": {"upstream": "kept"}}

    async def inspect(request, *_):
        assert request["input"] == "public"
        return request

    monkeypatch.setattr(logger, "_augment_request", inspect)
    result = run(logger.async_pre_call_hook({"metadata": metadata}, None, data, "aresponses"))
    assert result["input"].endswith("Final instruction")
    assert result["metadata"] == {"upstream": "kept"}
    assert [match["action"] for match in result["litellm_metadata"]["huawei_prompt_policy_matches"]] == ["redact", "append"]


def test_reserved_metadata_is_removed_recursively_without_losing_other_fields():
    from custom_callbacks import _strip_reserved_metadata

    value = {"metadata": {"spend_logs_metadata": {"outer": [{"HuAwEi_private": 1, "ordinary": 2}]}},
             "proxy_server_request": {"body": {"litellm_metadata": {"nested": {"huawei_private": 3}}}}}
    _strip_reserved_metadata(value)
    assert value["metadata"] == {"spend_logs_metadata": {"outer": [{"ordinary": 2}]}}
    assert value["proxy_server_request"]["body"]["litellm_metadata"] == {"nested": {}}


def test_proxy_requires_explicit_worker_secret(monkeypatch):
    monkeypatch.delenv("LITELLM_SALT_KEY", raising=False)
    with pytest.raises(RuntimeError, match="LITELLM_SALT_KEY is required"):
        HuaweiProxyTransport(None)


def test_worker_keys_are_reproducible_and_domain_separated(monkeypatch):
    import subprocess
    import sys

    monkeypatch.setenv("LITELLM_SALT_KEY", "synthetic-worker-test-value")
    command = [sys.executable, "-c", "from huawei_proxy_transport import proxy_secret; "
               "import sys; sys.stdout.buffer.write(proxy_secret(sys.argv[1]))"]
    helper = subprocess.check_output([*command, "local-helper"])
    assert helper == subprocess.check_output([*command, "local-helper"])
    assert helper != subprocess.check_output([*command, "token-reservation"])
