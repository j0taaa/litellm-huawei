"""Emit a synthetic fixture with the proxy's current UTC+8 hour in one window."""

from datetime import datetime, timezone
import json


def rates(input_rate, output_rate, cached_rate):
    return {
        field: [{"start": 0, "end": 100_000, "tokenPriceUsdPerMillion": rate}]
        for field, rate in (("input", input_rate), ("output", output_rate), ("cachedInput", cached_rate))
    }


def model(model_id, peak, discount, start, end):
    return {
        "id": model_id, "name": model_id,
        "pricing": {
            **rates(*peak),
            "offPeak": {**rates(*discount), "startHour": start, "endHour": end, "utcOffsetHours": 8},
        },
        "limits": {"contextWindowTokens": 8192, "maxInputTokens": 4096, "maxOutputTokens": 4096},
    }


if __name__ == "__main__":
    hour = (datetime.now(timezone.utc).hour + 8) % 24
    print(json.dumps({
        "provider": "Huawei Cloud",
        "service": "MaaS",
        "endpoints": {"openaiCompatible": "http://mock:8080/v1"},
        "models": [
            model("deepseek-v4.1-flash-1017", (0.27, 0.54, 0.04), (0.135, 0.27, 0.02),
                  (hour - 2) % 24, (hour + 2) % 24),
            model("glm-5.3", (1.516, 3.235, 0.378), (0.758, 1.6175, 0.189),
                  (hour + 10) % 24, (hour + 14) % 24),
        ],
    }))
