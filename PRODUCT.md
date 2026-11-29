# Product

<!-- impeccable:product-schema 1 -->

<!-- Written from the planning spec without the /impeccable init interview; the owner reviews it at the start of the UI slice. -->

## Platform

web

## Stack

An Apify Actor (Crawlee 4 and the Apify SDK 4, TypeScript on Node 26) crawls through a self-built rotating proxy. A FastAPI service with Pydantic validates records, and an event-driven AWS pipeline (EventBridge, SQS, Python Lambdas) normalizes and versions them in PostgreSQL 18.7. Nx 24 runs the monorepo with pnpm 12 and a uv workspace on Python 3.15. The only visual surfaces are the README and an optional accuracy report page.

## Users

- **Data operators.** They run crawls, watch proxy behaviour, and check that the data is accurate and current.
- **teleward.** It consumes `provider.upserted` events to keep its public Directory current.
- **Reviewers.** The project is public proof of engineering skill; reviewers read the rate limiter's cited technical document, the ADRs, and the accuracy numbers.

## Product Purpose

proxyloom collects public healthcare provider data (NRPZS as the primary Source, EMA EPAR pages as the second), validates it at the boundary, keeps every change as a version, and measures scraper accuracy against the official datasets. Success means politely crawled, deduplicated, versioned data with published completeness, field accuracy, and freshness.

## Positioning

- Politeness is enforced in the proxy: per-host GCRA rate limits, `Retry-After` backoff, and a circuit breaker per upstream. Limits can hold across replicas through an optional Valkey store.
- Accuracy is measured after each run against the official datasets, not claimed.

## Operating Context

- Locally the Actor runs against a pool of tinyproxy upstreams; on the Apify platform the rotator runs inside the Actor and uses Apify Proxy through the in-platform connection, which is the only proxy access on the Free plan.
- Runs are batch jobs; results arrive as events and as a README table.

## Capabilities and Constraints

- Sources respect robots.txt and each source's terms. NHS data and SÚKL web pages are out of scope; only SÚKL open data may be used.
- Natural keys: NRPZS IČO plus place-of-care ID, and the EMA product number. Unchanged records are skipped by a content-hash idempotent upsert.
- Contracts: Pydantic models are the source of truth; JSON Schema and TypeScript types are generated from them.
- Undecided: whether the accuracy report ships as a page or only as the README table.

## Evidence on Hand

- NRPZS data is CC BY 4.0 (official CSV of places of care, about 28 MB). The EMA legal notice allows reproduction with source acknowledgement. Attribution appears in the README and the teleward Directory.
- No accuracy numbers exist yet. Do not show any until accuracy-eval has produced them.

## Product Principles

1. Be polite to every Source: rate limits and backoff are part of the product, not an afterthought.
2. Reject bad data at the boundary with a clear reason.
3. Never lose history: every change is a new version.
4. Measure accuracy and publish it.

## Accessibility & Inclusion

- Any report page meets WCAG 2.2 AA contrast, and charts carry text values, not colour alone.
