# syntax=docker/dockerfile:1
FROM ghcr.io/berriai/litellm:v1.112.1

USER root
RUN --mount=type=bind,from=ghcr.io/astral-sh/uv:0.11.7,source=/uv,target=/usr/local/bin/uv \
    uv pip install --no-cache --python /app/.venv/bin/python asyncpg==0.30.0
USER 65532:65532
