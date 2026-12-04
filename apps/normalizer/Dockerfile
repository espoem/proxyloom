# syntax=docker/dockerfile:1
# The normalizer as a long-running SQS worker (Kubernetes, compose). On AWS the same code runs as a Lambda handler.
# Build from the repository root:
#   podman build -f apps/normalizer/Dockerfile -t proxyloom-normalizer:local .
ARG PYTHON_IMAGE=docker.io/library/python:3.15.2-slim@sha256:08a4c22c92b79ec821a7ad49768480039ee5b7accac3955228e75366e30abc8e

FROM ghcr.io/astral-sh/uv:0.13.10@sha256:a3ea1357342c1a4bf9a0c53a3deb1b55379aefa037338d8113d5771efa01774f AS uv

FROM ${PYTHON_IMAGE} AS build
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_PYTHON_DOWNLOADS=never UV_LINK_MODE=copy UV_COMPILE_BYTECODE=1 UV_PROJECT_ENVIRONMENT=/opt/venv
WORKDIR /workspace
# The root lock needs every workspace member's pyproject.toml; only the normalizer, contracts and runtime are installed.
COPY pyproject.toml uv.lock ./
COPY packages/contracts/pyproject.toml packages/contracts/pyproject.toml
COPY packages/runtime/pyproject.toml packages/runtime/pyproject.toml
COPY apps/ingest/pyproject.toml apps/ingest/pyproject.toml
COPY apps/normalizer/pyproject.toml apps/normalizer/pyproject.toml
COPY apps/accuracy_eval/pyproject.toml apps/accuracy_eval/pyproject.toml
COPY packages/contracts/proxyloom_contracts packages/contracts/proxyloom_contracts
COPY packages/contracts/schema packages/contracts/schema
COPY packages/runtime/proxyloom_runtime packages/runtime/proxyloom_runtime
COPY apps/normalizer/proxyloom_normalizer apps/normalizer/proxyloom_normalizer
RUN uv sync --frozen --no-dev --no-editable --package proxyloom-normalizer

FROM ${PYTHON_IMAGE} AS runtime
COPY --from=build /opt/venv /opt/venv
ENV PATH="/opt/venv/bin:${PATH}" PYTHONUNBUFFERED=1
RUN useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin normalizer
USER 10001
# `python -m proxyloom_normalizer.migrate` runs the same image as a migration Job.
CMD ["python", "-m", "proxyloom_normalizer.worker"]
