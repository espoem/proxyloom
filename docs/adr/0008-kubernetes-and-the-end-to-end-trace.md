# 8. Kubernetes chart and the end-to-end trace

- Status: accepted
- Date: 2026-12-04

## Context

Ticket 25 does two things. It lets proxyloom run on kind through a Helm chart (issue 16: a chart per repo, deployed to kind
locally and in a CI smoke job, EKS as a runbook only), and it joins the traces of the Actor, the ingest service and the
normalizer to teleward's trace through the CloudEvents `traceparent` (issue 14). teleward's ticket 18 (ADR 12) built the
same kind of chart and ticket 23 (ADR 13) built the outbox and notifier side of the trace; this ADR reuses their patterns
and says where proxyloom differs.

## Decision

### The chart (`deploy/helm/proxyloom`)

- **What runs.** `ingest` (FastAPI), `normalizer` (the Lambda handler wrapped in an SQS poll loop,
  `proxyloom_normalizer.worker`), `rotator` (the standalone forward proxy, with Valkey for a rate limit shared between
  replicas and runs), and the Actor as a CronJob. The local profile adds PostgreSQL 18.7, floci, Valkey, one tinyproxy
  and the fixture site (`apps/actor/fixtures`), so a crawl needs no outside network. On Apify the rotator runs inside the
  Actor process (ADR 4); the standalone Deployment is the Kubernetes shape and also proves the image and the Valkey path.
- **Profiles.** `values-local.yaml` (every local dependency) and `values-smoke.yaml` (the same on a two-core CI runner,
  with a 20-record crawl). `values.yaml` alone renders only the services and holds no credential. NetworkPolicy fails closed: it is on in
  the base values, which admit only actor to ingest (so ingest and the normalizer can reach nothing until a profile adds
  its pairs), and the chart refuses to render with `networkPolicy.enabled=false` unless `networkPolicy.allowDisabled=true`
  says so too. `k8s-validate.sh` renders the base values with the Actor on and checks that exact structure.
- **Actor as a suspended CronJob.** A run is `kubectl create job --from=cronjob/actor <name>`. A CronJob that starts at
  install would race the services it posts to, so the schedule exists but `suspend: true` keeps it from firing locally.
- **AWS resources by a hook Job.** `aws-bootstrap` (an `amazon/aws-cli` image, digest-pinned) creates the bucket, the
  ingest queue with its DLQ (`maxReceiveCount` 3), the queue that stands in for teleward's `provider.upserted` consumer,
  and the two EventBridge rules. It refuses every endpoint but `http://floci:4566`, so it cannot reach real AWS. floci
  runs as a StatefulSet in persistent storage mode (`FLOCI_STORAGE_MODE=persistent`, a 1 Gi volume at `/app/data`), so the
  bucket, queues, rules and messages survive a restart of the container and a replacement of the pod, and the bootstrap
  stays a single idempotent hook. The smoke deletes the floci pod and checks that every resource is still there. (An
  earlier design re-ran the bootstrap from a sidecar. It was slow, throttled by its CPU limit, and masked a floci that had
  lost its data, so it was removed.) The state is not production data: floci is a local stand-in for AWS.
- **Migrations as a hook Job**, for the reasons of ADR 12: one gate per install, `helm install --wait --wait-for-jobs`
  blocks on it, and the advisory lock of `migrate.py` still serializes concurrent runs.
- **Images.** Our five images are `proxyloom-<name>:local` in the local profiles (built from the same Dockerfiles CI
  uses and loaded into kind); `templates/guards.yaml` refuses any other tag that is not `repo@sha256:...`. Every
  third-party image (PostgreSQL, floci, Valkey, aws-cli, tinyproxy) is pinned by the digest of its multi-arch index.
- **No Gateway API and no Envoy Gateway.** Issue 16 names Envoy Gateway as the entry point, which is right for teleward:
  browsers reach it. proxyloom has no external client: the Actor posts to `ingest` inside the cluster, and in AWS ingest
  is a Lambda URL behind the shared token. Installing a gateway for a service nobody outside calls would add a CRD set,
  a controller and a LoadBalancer for nothing. The smoke reaches the services with `kubectl port-forward` and
  `kubectl exec`. A public ingest route is a deploy-slice decision.
- **floci without the container socket, root or capabilities.** teleward's floci mounts the host container socket and runs
  privileged because it emulates Lambda. proxyloom uses S3, SQS, EventBridge and SSM only, so the pod has no `hostPath`, no
  privileged flag and no socket. The image's entrypoint chroots only when it runs as root (the first live smoke ran it as
  root and saw `chroot: Operation not permitted` once capabilities were dropped, which hid that root was never needed), so
  the pod runs as uid 1001 in group 0, `runAsNonRoot`, every capability dropped, read-only root filesystem and an
  `emptyDir` on `/tmp`. Every other container of the local profile also has a read-only root filesystem (PostgreSQL gets an
  `emptyDir` on `/var/run/postgresql`, tinyproxy one on `/etc/tinyproxy` seeded by an init container, because Kubernetes does
  not copy image contents into an `emptyDir`; tinyproxy's readiness probe reads `/proc/net/tcp` because a connect-and-close
  probe makes it log an error every 5 seconds). `scripts/k8s-validate.sh` fails the render on a
  privileged flag, `runAsUser: 0`, an added capability, a writable root filesystem, a host path or the socket.
- **Fork gating.** teleward gates its kind job on same-repository events because its image builds read `@espoem` packages
  from GitHub Packages. proxyloom's installs and builds need no token (the contracts come from the workspace), so the job
  has `permissions: contents: read`, no secret, and runs for forks too.

### NetworkPolicy matrix

Default-deny for ingress and egress, one explicit allow per pair (an egress rule on the client and an ingress rule on the
server), and CoreDNS. `scripts/k8s-policy-check.ts` parses every rendered policy and fails on a missing or an extra flow,
a rule with no ports or no peers, and a policy outside the release namespace; its spec mutates the render to prove each
failure is caught.

| Client                             | Server    | Port   | Why                                                                                     |
| ---------------------------------- | --------- | ------ | --------------------------------------------------------------------------------------- |
| Actor                              | ingest    | 8080   | the batches of `POST /ingest` and `/ingest/medicines`                                   |
| ingest                             | floci     | 4566   | S3 `PutObject`, EventBridge `PutEvents`, SSM                                            |
| normalizer                         | floci     | 4566   | SQS receive and delete, EventBridge `PutEvents` (the outbox)                            |
| aws-bootstrap Job                  | floci     | 4566   | creates the buckets, queues and rules                                                   |
| normalizer                         | postgres  | 5432   | `DATABASE_URL`                                                                          |
| migration Job                      | postgres  | 5432   | `DATABASE_URL`                                                                          |
| Actor                              | tinyproxy | 8888   | the in-process rotator's upstream pool                                                  |
| rotator                            | tinyproxy | 8888   | the standalone rotator's upstream pool                                                  |
| rotator                            | valkey    | 6379   | the shared GCRA state                                                                   |
| tinyproxy                          | fixture   | 8080   | the proxy fetches the fixture site by name                                              |
| every pod                          | CoreDNS   | 53 U/T | Service names                                                                           |
| ingest, normalizer, rotator, Actor | collector | 4318   | only with `config.otlpEndpoint` (then `networkPolicy.egress.collectorCidr` is required) |

Everything else is denied. The checker proves the rendered rules structurally, and the smoke proves enforcement live: three
probe pods (BusyBox `nc`, with the image the chart already pins by digest for Valkey) carry a component label, so they
match the same policies as the real client. An `intruder` pod must fail to reach every service, an `actor`-labelled pod
reaches only ingest and tinyproxy, and a `normalizer`-labelled pod only floci and PostgreSQL. A CNI that stopped enforcing
would turn the smoke red, which the allow-only pipeline run could not do.

### OpenTelemetry in every runtime

| Runtime                    | How                                                                                                                               |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Actor (TypeScript)         | `@opentelemetry/sdk-node` 0.301.2 (`startNodeSdk`), started only when `OTEL_EXPORTER_OTLP_ENDPOINT` or the traces variant is set. |
| ingest-api (FastAPI)       | `opentelemetry-instrumentation-fastapi` 0.66b2 on the SDK 1.45.2 `proxyloom_runtime` already built.                               |
| normalizer (Python Lambda) | Manual SDK initialisation in `proxyloom_runtime.telemetry`, not the ADOT layer.                                                   |
| rotator                    | `startNodeSdk` as before, now disabled in the chart (`OTEL_SDK_DISABLED`) unless a collector is configured.                       |

All export OTLP to `OTEL_EXPORTER_OTLP_ENDPOINT` and export nothing without it. Versions are the newest at least two weeks
old on 2026-12-04 (`sdk-node` 0.302.0 and the 1.45.3 / 0.66b3 Python releases are newer).

- **Actor with no endpoint registers no SDK.** `startNodeSdk` with no `OTEL_TRACES_EXPORTER` would export to
  `localhost:4318`, so the Actor does not start it. The tracer is then the API's no-op, no span exists and the ingest
  request carries no `traceparent`; ingest starts a trace of its own (tested). With an endpoint the Actor also exports the
  in-process rotator's metrics. `Actor.exit()` ends the process, so the root span is ended and the SDK shut down before
  every exit path, including the failure path.
- **FastAPI.** `FastAPIInstrumentor.instrument_app(app, tracer_provider=...)` replaces the hand-written server span.
  The provider is passed explicitly because `build_tracer_provider` registers no global one; without the argument the
  instrumentation would record nothing. `/health` is excluded.
- **Normalizer: manual SDK, not ADOT.** The same reasons as teleward's notifier (ADR 13): the ADOT layer needs a layer ARN
  per region and architecture and a collector sidecar, and cannot be exercised in a test; the manual path is forty lines in
  `proxyloom_runtime`, runs in the integration seam and in the worker, and exports from the Lambda when
  `OTEL_EXPORTER_OTLP_ENDPOINT` is set, with a forced flush before each return because a Lambda freezes afterwards. The
  consumer span has kind `CONSUMER` and the extracted CloudEvent `traceparent` as its parent. Production export to
  CloudWatch and X-Ray through ADOT (issue 14) is the deploy slice's call and needs no code change here.

### One trace from a crawl to the Directory read model

| Hop                     | How the trace continues                                                                                                                                    |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Actor                   | The root span `crawl run`. Its trace id is `traceId` in the run's `OUTPUT`.                                                                                |
| Actor to ingest         | One `ingest batch` CLIENT span per batch, a child of the root; `propagation.inject` writes the `traceparent` header (never by hand).                       |
| ingest                  | The FastAPI server span continues the header; `current_traceparent()` goes on every `provider.record.ingested` CloudEvent as the `traceparent` attribute.  |
| EventBridge to SQS      | The rule's target delivers the event; the body is the CloudEvent.                                                                                          |
| SQS to normalizer       | `normalize record` CONSUMER span, parented on the event's `traceparent`; the emitted `provider.upserted` carries the span's `traceparent` (outbox, ADR 5). |
| EventBridge to teleward | teleward's directory-consumer rule delivers `provider.upserted`. **teleward does not continue the trace there yet** (below).                               |

**Contracts: no change and no bump.** `CloudEvent.traceparent` is already an optional field with the strict W3C pattern
(version `ff`, an all-zero trace id and an all-zero parent id are refused by model and schema alike), and
`@espoem/proxyloom-contracts` 0.1.0 already ships it. Nothing in this ticket needs 0.2.0 or 0.3.0.

**Fallback.** With no SDK, or no propagator, registered: the Actor sends no `traceparent` and the request still succeeds
(`ingest.spec.ts`, `telemetry.spec.ts`); the Python helper `context_from_traceparent` returns `None` for an absent `traceparent`; a malformed one extracts
to the current context, so the span starts a new trace (`test_runtime.py`, `test_ingest.py`). Ingest does not continue the trace of a caller that has not authenticated (a wrapper around the instrumented stack
removes `traceparent` and `tracestate` until the token check passes), so an anonymous caller cannot pick a trace id or
force sampling. Ingest has a table of `traceparent` headers with the exact expectation of each (version `ff`, all-zero ids,
uppercase, a trailing dash, an extra field, 100 kB, markup start a new trace; a valid header, a future version with an
extra field and unsampled flags continue it): each is answered with 202 and the emitted event carries a well-formed value
whose trace id is the caller's or a new one, as the case says. The seam test runs the whole pipeline without an endpoint
and asserts that it works and that the events still carry a valid `traceparent`.

**teleward's side (not edited here).** `apps/functions/src/directory-consumer/handler.ts` validates and upserts and never
reads `traceparent`; the read model write is outside any span. See the report of ticket 25 for the exact follow-up list
(a service-name parameter for `apps/functions/src/telemetry.ts`, an extract and a CONSUMER span around `upsertProvider`,
a flush before return, `OTEL_EXPORTER_OTLP_ENDPOINT` in the CDK environment and an OTLP receiver test).

### Tests

- `apps/normalizer/tests/integration/test_trace_seam.py` is the cross-language seam, on floci and Postgres under
  Testcontainers: the built Actor (a Node child process) crawls the fixture through the real rotator and a loopback
  proxy, posts to the real ingest app (uvicorn on a loopback port), the SQS worker loop normalizes, and the test reads
  the emitted `provider.upserted` events. The Actor exports over OTLP/HTTP JSON to a receiver in the test, so the
  assertion is: every event's trace id equals the trace id of the Actor's root span, the `ingest batch` spans are its
  children, and `OUTPUT.traceId` agrees. An in-memory exporter cannot cross the process boundary, which is why the
  receiver exists; the Actor's own spans are also asserted with an in-memory exporter in `ingest.spec.ts`.
- `scripts/k8s-smoke.sh` is the live proof on kind and in CI: the rotator reaches the fixture through tinyproxy, one Actor
  Job completes, and `scripts/k8s_smoke_check.py` (run inside the normalizer pod, which the policies let reach floci and
  PostgreSQL) reads five valid `provider.upserted` events with a `traceparent`, an empty DLQ and five database rows. kind
  runs without a collector, so the smoke does not compare trace ids; the seam test does.

## Consequences

- Two deployment descriptions to keep in step once the deploy slice adds ECS or Lambda definitions; the chart and the
  Dockerfiles share the images.
- The local PostgreSQL, floci and Secrets are install-only hooks (as in ADR 12): `helm upgrade` leaves them alone and does
  not refresh the dev Secrets. The runbook removes them on teardown.
- The normalizer worker is a second entry point for the same handler. A failure model difference: the Lambda event source
  mapping redrives by its own settings, the worker relies on the queue's `RedrivePolicy` and visibility timeout. Its SQS
  and EventBridge clients are bounded (connect 2 s, read wait plus 2 s for SQS and 5 s for EventBridge, one call per
  attempt: `total_max_attempts: 1`), and the batch stops starting records once SIGTERM arrived (the rest return to the
  queue), so a black-holed endpoint cannot hold the worker past the grace period, and a failed `delete_message_batch` entry is logged and counted in `proxyloom.worker.delete_failures`
  (the message returns after its visibility timeout and the upsert is idempotent).
- Until teleward's consumer continues the trace, a trace ends at the normalizer's `provider.upserted` span.
- The policy check lives in an Nx project (`scripts`), so its spec runs in `nx run-many -t test` and the Helm CLI is a
  test-time dependency (`helm` is pinned in `mise.toml`).
