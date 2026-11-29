# syntax=docker/dockerfile:1
FROM public.ecr.aws/lambda/python:3.15 AS base

COPY --from=public.ecr.aws/awsguru/aws-lambda-adapter:1.1.0@sha256:17cfd08eff1dfea3f6a9a1e9c65fdac80aa4919b6085e746615530f43f57d2f1 /lambda-adapter /opt/extensions/lambda-adapter

ENV AWS_LWA_PORT=8080
ENV AWS_LWA_READINESS_CHECK_PATH=/health

WORKDIR /app
COPY pyproject.toml ./
COPY proxyloom_ingest ./proxyloom_ingest
RUN pip install --no-cache-dir .

CMD ["uvicorn", "proxyloom_ingest.main:app", "--host", "0.0.0.0", "--port", "8080"]