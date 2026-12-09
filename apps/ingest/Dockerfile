# syntax=docker/dockerfile:1
# Build from the repository root so the workspace lock and the contracts package are in the context:
#   podman build -f apps/ingest/Dockerfile -t proxyloom-ingest:local .
ARG PYTHON_IMAGE=docker.io/library/python:3.15.2-slim@sha256:08a4c22c92b79ec821a7ad49768480039ee5b7accac3955228e75366e30abc8e

FROM ghcr.io/astral-sh/uv:0.13.10@sha256:a3ea1357342c1a4bf9a0c53a3deb1b55379aefa037338d8113d5771efa01774f AS uv

FROM ${PYTHON_IMAGE} AS build
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_PYTHON_DOWNLOADS=never UV_LINK_MODE=copy UV_COMPILE_BYTECODE=1 UV_PROJECT_ENVIRONMENT=/opt/venv
WORKDIR /workspace
# Workspace members: the root lock needs each member's pyproject.toml; only ingest, contracts and runtime are installed.
COPY pyproject.toml uv.lock ./
COPY packages/contracts/pyproject.toml packages/contracts/pyproject.toml
COPY packages/runtime/pyproject.toml packages/runtime/pyproject.toml
COPY apps/ingest/pyproject.toml apps/ingest/pyproject.toml
COPY apps/normalizer/pyproject.toml apps/normalizer/pyproject.toml
COPY apps/accuracy_eval/pyproject.toml apps/accuracy_eval/pyproject.toml
COPY packages/contracts/proxyloom_contracts packages/contracts/proxyloom_contracts
COPY packages/contracts/schema packages/contracts/schema
COPY packages/runtime/proxyloom_runtime packages/runtime/proxyloom_runtime
COPY apps/ingest/proxyloom_ingest apps/ingest/proxyloom_ingest
RUN uv sync --frozen --no-dev --no-editable --package proxyloom-ingest

FROM ${PYTHON_IMAGE} AS runtime
# AWS Lambda Web Adapter 1.1.0, pinned by multi-arch index digest. Outside Lambda the extension is inert.
COPY --from=public.ecr.aws/awsguru/aws-lambda-adapter:1.1.0@sha256:17cfd08eff1dfea3f6a9a1e9c65fdac80aa4919b6085e746615530f43f57d2f1 /lambda-adapter /opt/extensions/lambda-adapter
COPY --from=build /opt/venv /opt/venv
ENV PATH="/opt/venv/bin:${PATH}" PYTHONUNBUFFERED=1 AWS_LWA_PORT=8080 AWS_LWA_READINESS_CHECK_PATH=/health
# Unprivileged and world-readable: Lambda runs the image under its own uid, so nothing is owner-only.
RUN useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin ingest
USER 10001
EXPOSE 8080
CMD ["uvicorn", "proxyloom_ingest.main:app", "--host", "0.0.0.0", "--port", "8080"]
