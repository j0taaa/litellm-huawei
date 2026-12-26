import asyncio

import pytest

from huawei_litellm import image_support
from huawei_litellm.image_support import ImageSupportConfig, apply_image_support


def run(coro):
    return asyncio.run(coro)


@pytest.mark.parametrize("bucket", ["metadata", "litellm_metadata"])
def test_image_extraction_runs_through_litellm_with_user_key(monkeypatch, bucket):
    payloads = []

    def fake_litellm_request(url, api_key, payload):
        payloads.append((url, api_key, payload))
        return {"choices": [{"message": {"content": "A small chart with visible labels."}}]}

    monkeypatch.setattr(image_support, "_litellm_request", fake_litellm_request)

    data = {
        "model": "deepseek-v4-flash",
        bucket: {},
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "Summarize this image."},
                    {"type": "image_url", "image_url": {"url": "data:image/png;base64,abc"}},
                ],
            }
        ],
    }

    returned = run(
        apply_image_support(
            data,
            config=ImageSupportConfig(
                enabled=True,
                openrouter_api_key="",
                vision_model="gpt-4o-mini",
                extraction_prompt="Describe the image.",
                max_tokens=32,
            ),
            supports_vision=False,
            base_url="http://litellm.test",
            api_key="sk-user-key",
        )
    )

    assert payloads[0][0] == "http://litellm.test/chat/completions"
    assert payloads[0][1] == "sk-user-key"
    assert payloads[0][2]["model"] == "gpt-4o-mini"
    assert "metadata" not in payloads[0][2]
    assert "Image analysis:\nA small chart with visible labels." in returned["messages"][0]["content"]
    assert returned[bucket]["huawei_image_extraction"] == {"extracted": True, "model": "gpt-4o-mini"}


def test_image_extraction_requires_internal_key_when_user_key_is_unavailable(monkeypatch):
    monkeypatch.setenv("LITELLM_MASTER_KEY", "sk-test-master")
    data = {
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "Summarize this image."},
                    {"type": "image_url", "image_url": {"url": "data:image/png;base64,abc"}},
                ],
            }
        ],
    }

    try:
        run(
            apply_image_support(
                data,
                config=ImageSupportConfig(True, "", "gpt-4o-mini", "Describe the image.", 32),
                supports_vision=False,
                base_url="http://litellm.test",
            )
        )
    except image_support.ImageSupportError as exc:
        assert str(exc) == "image_support_internal_key_missing"
    else:
        raise AssertionError("missing internal key should fail")


def test_analysis_belongs_to_the_image_bearing_turn():
    first = [{"type": "text", "text": "Earlier question"}]
    data = {"messages": [
        {"role": "user", "content": first},
        {"role": "assistant", "content": "Earlier answer"},
        {"role": "user", "content": [{"type": "image_url", "image_url": {"url": "test"}}]},
    ]}
    image_support._remove_images_and_append_analysis(data, "A chart", "vision")
    assert data["messages"][0]["content"] == first
    assert data["messages"][2]["content"] == "Image analysis:\nA chart"
