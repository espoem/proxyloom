# proxyloom

Ingestion pipeline for public healthcare provider data.

- Apify Actor running in a container scrapes public sources.
- Rotating HTTP proxy with per-host rate limiting.
- FastAPI service with Pydantic models validates and serves normalized records.
- Event-driven processing on AWS (EventBridge, SQS, Lambda), testable locally with floci.

Status: under active development.
