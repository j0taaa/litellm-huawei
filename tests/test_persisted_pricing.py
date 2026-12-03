"""Run against the isolated mock provider stack with script-generated catalog rates."""

import asyncio
import json
import os
import urllib.request
from pathlib import Path

import asyncpg
import pytest


CATALOG_PATH = os.environ.get("HUAWEI_TEST_PRICING_CATALOG")
pytestmark = pytest.mark.skipif(not CATALOG_PATH, reason="Set up the isolated pricing fixture first")


@pytest.mark.parametrize("model,off_peak", [("deepseek-v4.1-flash-1017", True), ("glm-5.3", False)])
@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("cached", [0, 500])
def test_persisted_chat_spend(model, off_peak, stream, cached):
    catalog = json.loads(Path(CATALOG_PATH).read_text())
    model_info = next(item for item in catalog["models"] if item["id"] == model)
    rates = model_info["pricing"]["offPeak"] if off_peak else model_info["pricing"]
    rate = {field: ranges[0]["tokenPriceUsdPerMillion"] for field, ranges in rates.items()
            if field in ("input", "output", "cachedInput")}
    expected = ((1000 - cached) * rate["input"] + cached * rate["cachedInput"] + 100 * rate["output"]) / 1_000_000
    payload = {"model": model, "messages": [{"role": "user", "content": "cached" if cached else "uncached"}],
               "stream": stream}
    if stream:
        payload["stream_options"] = {"include_usage": True}
    headers = {"Content-Type": "application/json", "Authorization": "Bearer " + os.environ["LITELLM_MASTER_KEY"]}
    verify_header = off_peak and not stream and not cached
    if verify_header:
        headers["x-litellm-spend-logs-metadata"] = json.dumps({
            "nested": [{"HuAwEi_fixture": "discarded", "reference": "safe-metadata-fixture"}],
        })
    request = urllib.request.Request(
        os.environ["HUAWEI_TEST_PROXY"] + "/v1/chat/completions", json.dumps(payload).encode(), headers,
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        output = response.read().decode()
    first = json.loads(output.splitlines()[0].removeprefix("data: ") if stream else output)
    if stream:
        assert "data: [DONE]" in output
    spend, prompt, completion, metadata = asyncio.run(spend_row(first["id"]))
    assert (prompt, completion) == (1000, 100)
    assert spend == pytest.approx(expected, abs=1e-12)
    if verify_header:
        assert "safe-metadata-fixture" in metadata
        assert "huawei_fixture" not in metadata.lower()


async def spend_row(request_id):
    connection = await asyncpg.connect(host="db", user="litellm", database="litellm",
                                       password=os.environ["POSTGRES_PASSWORD"])
    try:
        for _ in range(60):
            row = await connection.fetchrow(
                'SELECT spend, prompt_tokens, completion_tokens, metadata FROM "LiteLLM_SpendLogs" WHERE request_id = $1',
                request_id,
            )
            if row is not None:
                return tuple(row)
            await asyncio.sleep(0.5)
        pytest.fail("The proxy did not persist the spend row")
    finally:
        await connection.close()
