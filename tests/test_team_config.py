import asyncio
import json
import sys
import types
from unittest.mock import AsyncMock

import pytest


class HTTPException(Exception):
    def __init__(self, status_code, detail):
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


fastapi = types.ModuleType("fastapi")
fastapi.HTTPException = HTTPException
litellm = types.ModuleType("litellm")
integrations = types.ModuleType("litellm.integrations")
custom_logger = types.ModuleType("litellm.integrations.custom_logger")
custom_logger.CustomLogger = object
sys.modules.setdefault("fastapi", fastapi)
sys.modules.setdefault("litellm", litellm)
sys.modules.setdefault("litellm.integrations", integrations)
sys.modules.setdefault("litellm.integrations.custom_logger", custom_logger)

import custom_callbacks
from huawei_litellm import image_support
from custom_callbacks import HuaweiMaaSCostLogger, _reservations_from_kwargs
from tests.fixtures import CATALOG


def run(coro):
    return asyncio.run(coro)


def logger_with_team(monkeypatch, team_metadata):
    logger = HuaweiMaaSCostLogger()

    async def team_metadata_lookup(team_id):
        if team_id is None:
            return None
        assert team_id == "team-a"
        return team_metadata

    async def image_support_config():
        return None

    async def model_supports_vision(model_id):
        return False

    monkeypatch.setattr(logger, "_team_metadata", team_metadata_lookup)
    monkeypatch.setattr(custom_callbacks, "_request_api_key", lambda auth: auth.get("api_key"))
    monkeypatch.setattr(logger, "_model_max_output_tokens", lambda model_id: 64)
    monkeypatch.setattr(logger, "_image_support_config", image_support_config)
    monkeypatch.setattr(logger, "_model_supports_vision", model_supports_vision)
    return logger


@pytest.mark.parametrize("deployment_hook", [False, True])
def test_post_call_hooks_set_litellm_response_cost_for_tiered_pricing(monkeypatch, tmp_path, deployment_hook):
    catalog_path = tmp_path / "catalog.json"
    catalog_path.write_text(json.dumps(CATALOG), encoding="utf-8")
    monkeypatch.setenv("HUAWEI_MAAS_CATALOG_PATH", str(catalog_path))
    logger = HuaweiMaaSCostLogger()

    class Response:
        usage = {"prompt_tokens": 34024, "completion_tokens": 3, "total_tokens": 34027}
        _hidden_params = {}

    response = Response()
    if deployment_hook:
        returned = run(logger.async_post_call_success_deployment_hook({"model": "openai/glm-5.1"}, response, None))
    else:
        returned = run(logger.async_post_call_success_hook({"model": "glm-5.1"}, {}, response))

    assert returned is response
    assert response._hidden_params["response_cost"] == pytest.approx(0.028079577)
    assert response._hidden_params["additional_headers"]["llm_provider-x-litellm-response-cost"] == str(0.028079577)


def test_team_and_key_token_quotas_create_independent_reservations(monkeypatch):
    logger = logger_with_team(
        monkeypatch,
        {"huawei_token_budget": {"max_tokens": 1000, "reset_duration": "1d"}},
    )
    reservations = []

    async def reserve(**kwargs):
        reservations.append(kwargs)

    monkeypatch.setattr(logger, "_reserve_tokens", reserve)

    data = run(
        logger.async_pre_call_hook(
            {
                "token": "key-a",
                "team_id": "team-a",
                "metadata": {"huawei_token_budget": {"max_tokens": 500, "reset_duration": "1h"}},
            },
            None,
            {"model": "deepseek-v4-pro", "messages": [{"role": "user", "content": "hello"}], "max_tokens": 10},
            "chat",
        )
    )

    assert [reservation["key_id"] for reservation in reservations] == ["team:team-a", "key-a"]
    assert data["metadata"]["huawei_token_budget_reservations"][0]["source"] == "team"
    assert data["metadata"]["huawei_token_budget_reservations"][1]["source"] == "key"


def test_releases_team_reservation_if_key_quota_fails(monkeypatch):
    logger = logger_with_team(
        monkeypatch,
        {"huawei_token_budget": {"max_tokens": 1000}},
    )
    released = []

    async def reserve(**kwargs):
        if kwargs["key_id"] == "key-a":
            raise HTTPException(status_code=429, detail={"error": "token_budget_exceeded"})

    async def release(reservation):
        released.append(reservation)

    monkeypatch.setattr(logger, "_reserve_tokens", reserve)
    monkeypatch.setattr(logger, "_release_reservation", release)

    with pytest.raises(HTTPException):
        run(
            logger.async_pre_call_hook(
                {
                    "token": "key-a",
                    "team_id": "team-a",
                    "metadata": {"huawei_token_budget": {"max_tokens": 1}},
                },
                None,
                {"model": "deepseek-v4-pro", "messages": [{"role": "user", "content": "hello"}], "max_tokens": 10},
                "chat",
            )
        )

    assert len(released) == 1
    assert released[0]["key_id"] == "team:team-a"


def test_team_schedule_denial_blocks_request(monkeypatch):
    logger = logger_with_team(
        monkeypatch,
        {"huawei_time_access": {"timezone": "UTC", "rules": [{"days": [1]}]}},
    )

    def deny_team_schedule(config):
        return False

    monkeypatch.setattr(custom_callbacks, "is_time_access_allowed", deny_team_schedule)

    with pytest.raises(HTTPException) as exc:
        run(
            logger.async_pre_call_hook(
                {"token": "key-a", "team_id": "team-a", "metadata": {}},
                None,
                {"model": "deepseek-v4-pro", "messages": [{"role": "user", "content": "hello"}]},
                "chat",
            )
        )

    assert exc.value.detail["error"] == "time_access_denied"
    assert exc.value.detail["source"] == "team"


def test_prompt_skills_are_appended_before_request(monkeypatch):
    logger = logger_with_team(monkeypatch, {})

    data = run(
        logger.async_pre_call_hook(
            {
                "token": "key-a",
                "metadata": {
                    "huawei_prompt_skills": {
                        "skills": [
                            {
                                "id": "skill-exa",
                                "name": "Exa research",
                                "source": "key",
                                "enabled": True,
                                "instructions": "Use Exa-style web research when relevant.",
                            }
                        ]
                    }
                },
            },
            None,
            {"model": "deepseek-v4-pro", "messages": [{"role": "user", "content": "Find sources"}]},
            "chat",
        )
    )

    assert "Available built-in skills" in data["messages"][0]["content"]
    assert data["metadata"]["huawei_prompt_skills_applied"][0]["id"] == "skill-exa"


@pytest.mark.parametrize("content", [
    "plain text",
    [{"type": "text", "text": "plain text"}, {"type": "image_url", "image_url": None}],
    [{"type": "image_url", "image_url": "fixture"}],
])
def test_image_lookups_only_when_needed(monkeypatch, content):
    logger = logger_with_team(monkeypatch, {"huawei_image_support": {"enabled": True}})
    vision = AsyncMock(return_value=True)
    settings = AsyncMock(return_value=None)
    monkeypatch.setattr(logger, "_model_supports_vision", vision)
    monkeypatch.setattr(logger, "_image_support_config", settings)
    data = {"model": "native", "messages": [{"role": "user", "content": content}]}
    result = run(logger.async_pre_call_hook({"team_id": "team-a"}, None, data, "chat"))

    assert result["messages"][0]["content"] == content
    settings.assert_not_awaited()
    if isinstance(content, list) and content[0]["type"] == "image_url":
        vision.assert_awaited_once_with("native")
    else:
        vision.assert_not_awaited()


def image_metadata(model, prompt):
    return {"huawei_image_support": {"enabled": True, "vision_model": model, "extraction_prompt": prompt}}


def assert_image_extraction(
    monkeypatch, *, team_metadata, key_metadata, defaults, expected_model, expected_prompt, question=""
):
    logger = logger_with_team(monkeypatch, team_metadata)

    async def image_support_config():
        return defaults

    requests = []

    def fake_litellm_request(url, api_key, payload):
        requests.append((url, api_key, payload))
        return {"choices": [{"message": {"content": "A chart with revenue bars."}}]}

    monkeypatch.setattr(logger, "_image_support_config", image_support_config)
    monkeypatch.setenv("HUAWEI_LITELLM_INTERNAL_BASE_URL", "http://litellm.test")
    monkeypatch.setattr(image_support, "_litellm_request", fake_litellm_request)

    auth = {"token": "key-a", "api_key": "sk-user-key", "metadata": key_metadata}
    if team_metadata:
        auth["team_id"] = "team-a"
    image = {"type": "image_url", "image_url": {"url": "data:image/png;base64,abc"}}
    content = [{"type": "text", "text": question}] if question else []
    content.append(image)
    data = {"model": "deepseek-v4-pro", "messages": [{"role": "user", "content": content}]}

    returned = run(logger.async_pre_call_hook(auth, None, data, "chat"))

    assert len(requests) == 1
    url, api_key, payload = requests[0]
    assert url == "http://litellm.test/chat/completions"
    assert api_key == "sk-user-key"
    assert payload["model"] == expected_model
    assert payload["messages"] == [
        {"role": "system", "content": expected_prompt},
        {"role": "user", "content": [{"type": "text", "text": question or "Analyze the attached image."}, image]},
    ]
    prefix = f"{question}\n\n" if question else ""
    expected_text = prefix + "Image analysis:\nA chart with revenue bars."
    assert returned["messages"] == [{"role": "user", "content": expected_text}]
    assert returned["metadata"]["huawei_image_extraction"] == {"extracted": True, "model": expected_model}


def test_image_request_to_text_only_model_is_transformed_when_key_enabled(monkeypatch):
    assert_image_extraction(
        monkeypatch,
        team_metadata={},
        key_metadata=image_metadata("openrouter/qwen-vl", "Key image prompt."),
        defaults={"enabled": True},
        expected_model="openrouter/qwen-vl",
        expected_prompt="Key image prompt.",
        question="What is this?",
    )


def test_image_request_to_text_only_model_is_unchanged_when_not_enabled(monkeypatch):
    logger = logger_with_team(monkeypatch, {})

    async def fake_apply(data, *, config, supports_vision, api_key=None, **kwargs):
        raise AssertionError("image support should not run")

    monkeypatch.setattr(custom_callbacks, "apply_image_support", fake_apply)

    data = {
        "model": "deepseek-v4-pro",
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "What is this?"},
                    {"type": "image_url", "image_url": {"url": "data:image/png;base64,abc"}},
                ],
            }
        ],
    }

    returned = run(logger.async_pre_call_hook({"token": "key-a", "metadata": {}}, None, data, "chat"))

    assert returned["messages"][0]["content"][1]["type"] == "image_url"


def test_image_request_to_text_only_model_is_transformed_when_team_enabled(monkeypatch):
    assert_image_extraction(
        monkeypatch,
        team_metadata=image_metadata("openrouter/team-vl", "Team image prompt."),
        key_metadata={},
        defaults={"enabled": True},
        expected_model="openrouter/team-vl",
        expected_prompt="Team image prompt.",
    )


def test_key_image_config_overrides_team_image_config(monkeypatch):
    assert_image_extraction(
        monkeypatch,
        team_metadata=image_metadata("openrouter/team-vl", "Team prompt."),
        key_metadata=image_metadata("openrouter/key-vl", "Key prompt."),
        defaults={"enabled": False, "vision_model": "openrouter/default-vl", "extraction_prompt": "Default prompt."},
        expected_model="openrouter/key-vl",
        expected_prompt="Key prompt.",
    )


def test_single_reservation_metadata_shape_still_parses():
    reservations = _reservations_from_kwargs(
        {
            "litellm_params": {
                "metadata": {
                    "huawei_token_budget_reservation": {
                        "reservation_id": "reservation-a",
                        "key_id": "key-a",
                        "estimated_tokens": 42,
                    }
                }
            }
        }
    )

    assert reservations == [{
        "reservation_id": "reservation-a",
        "key_id": "key-a",
        "source": "key",
        "estimated_tokens": 42,
    }]
