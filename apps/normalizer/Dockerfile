# syntax=docker/dockerfile:1
# The normalizer and the migration step as one Lambda container image (docs/adr/0009). Build from the repository root:
#   podman build -f apps/normalizer/Dockerfile -t proxyloom-normalizer:local .
# The image's default command is the SQS handler; the migration function overrides it with
# `proxyloom_normalizer.migrate.lambda_handler`. There is no Lambda Web Adapter here: nothing in this image serves HTTP.
# AWS's Python 3.15 Lambda base image, pinned by its multi-arch index digest (amd64 and arm64, read 2026-12-04).
ARG LAMBDA_PYTHON_IMAGE=public.ecr.aws/lambda/python:3.15@sha256:9810196cd268134c3e8cfbc85f2976c8996253e67f63401835dc7d7207f17568

FROM ghcr.io/astral-sh/uv:0.13.10@sha256:a3ea1357342c1a4bf9a0c53a3deb1b55379aefa037338d8113d5771efa01774f AS uv

FROM ${LAMBDA_PYTHON_IMAGE} AS build
COPY --from=uv /uv /usr/local/bin/uv
# The base image's interpreter builds the environment, so every compiled wheel matches the runtime that loads it.
ENV UV_PYTHON=/var/lang/bin/python3.15 UV_PYTHON_DOWNLOADS=never UV_LINK_MODE=copy UV_COMPILE_BYTECODE=1 UV_PROJECT_ENVIRONMENT=/opt/venv
WORKDIR /workspace
# Workspace members: the root lock needs each member's pyproject.toml; only the normalizer, contracts and runtime are installed.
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

FROM ${LAMBDA_PYTHON_IMAGE} AS runtime
# Amazon RDS signs its server certificates with its own CA, which no public trust store holds. The bundle is pinned by
# digest, so a changed file fails the build instead of changing what the connection trusts (refresh: docs/runbooks/production.md).
ADD --chmod=0644 --checksum=sha256:90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /opt/rds-global-bundle.pem
COPY --from=build /opt/venv/lib/python3.15/site-packages ${LAMBDA_TASK_ROOT}
RUN chmod -R a+rX "${LAMBDA_TASK_ROOT}"
# Lambda runs the function as its own unprivileged user whatever USER says; the files above are world-readable for it.
USER 1000
CMD ["proxyloom_normalizer.handler.handler"]
