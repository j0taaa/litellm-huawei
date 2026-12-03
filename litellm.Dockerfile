# syntax=docker/dockerfile:1
FROM ghcr.io/berriai/litellm:v1.112.1

USER root
# Capture the caller credential before LiteLLM redacts it for logging.
RUN --mount=type=bind,source=huawei_proxy_transport.py,target=/tmp/huawei_proxy_transport.py \
    --mount=type=bind,source=scripts/install-proxy-transport.py,target=/tmp/install-proxy-transport.py \
    /app/.venv/bin/python /tmp/install-proxy-transport.py
RUN --mount=type=bind,from=ghcr.io/astral-sh/uv:0.11.7,source=/uv,target=/usr/local/bin/uv \
    uv pip install --no-cache --python /app/.venv/bin/python asyncpg==0.30.0 regex==2026.5.9
USER 65532:65532
