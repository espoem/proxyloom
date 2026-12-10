# 13. Accuracy evaluation after each crawl

- Status: accepted
- Date: 2026-12-10

## Context

[ADR 0007](0007-accuracy-evaluation.md) built the evaluator and left it to run by hand. The final review found the gap: nothing deployed it, nothing started it after a run, and no result outlived the invocation. The evaluator needs the normalized state in PostgreSQL, which sits in isolated subnets with no route to the internet ([ADR 0009](0009-aws-and-apify-deploy.md): no NAT gateway, for cost), and the two official files, which sit only on the internet.

## Decision

- **Trigger: a versioned event on the existing bus.** The Actor's last ingest call, `POST /ingest/finished`, becomes `crawl.finished.v1` (`cz.espoem.proxyloom.crawl.finished.v1`, source `cz.espoem.proxyloom.crawl`, `dataschema` pinned to the contracts tag). A rule on the bus matches that source and detail type and puts the event on an SQS delay queue of 2 minutes, because ingest answers once the events are on the bus and the normalizer still needs seconds to write them. A schedule was rejected: it evaluates a state no crawl produced, it runs when nothing was crawled, and it cannot name the crawl it measures.
- **Two functions from one image.** A staging Lambda outside the VPC downloads the two official files into `ground-truth/<crawl id>/` of the raw bucket (a 1-day lifecycle) and invokes the evaluator. The evaluator Lambda, inside the VPC, reads them back through the free S3 gateway endpoint, compares them with the database and writes the result. Both are `cmd` overrides of the normalizer image, so there is one build, one repository and one scan.
- **The database password** is read from the SSM SecureString `/proxyloom/database-password` through `proxyloom_runtime.db`, the module the normalizer uses; there is no second implementation. The evaluator's role may call `ssm:GetParameter` on that one parameter.
- **The result is one S3 object per evaluation**, `accuracy/<crawl id>.json` in the raw bucket, with no expiry. A table was rejected: the result is a document read whole, a table adds a migration and a second write path to the database, and the object name is the idempotency key (a retried invocation overwrites the same object and re-sends the same event id). The evaluator also publishes `accuracy.evaluated.v1` on the bus.
- **The crawl id** is a lowercase UUID the Actor chooses (`ingest.crawlId` in its `OUTPUT`, and a `Crawl id` log line, so an operator finds `accuracy/<crawl id>.json` of a platform run). Apify run ids are mixed case, and the evaluator accepts `^[a-z0-9][a-z0-9-]{0,62}$`.
- **A failed staging message** is retried twice and then lands in a dead-letter queue kept 14 days.

## Consequences

- Cost: Lambda, SQS and S3 only, no NAT gateway, no new VPC endpoint (the S3 gateway endpoint is free). The evaluator has 1 GiB, the floor ADR 0007 measured (a 293 MiB peak for the comparison alone plus parser, driver and runtime); a smaller size passes the fixtures and fails on a real file. The staging function has 512 MiB. Both log groups keep one day.
- Network: the evaluator has its own security group (`S3FunctionSecurityGroup`) with egress on 443 to anywhere, because a prefix list of the S3 endpoint cannot be resolved in the template without a custom resource. The normalizer and migration step keep the group without that rule. The subnets have no route to the internet, so the rule reaches the gateway endpoint only; a test pins that no route and no other open rule exists. The gateway endpoint has no endpoint policy; the role's own S3 statements are what limit the evaluator.
- IAM: the deploy role's execution policy (`scripts/aws-oidc-policy.ts`) already allows the Lambda, SQS and EventBridge actions on `proxyloom-*` names. The one addition is four `lambda:*FunctionEventInvokeConfig` actions, for the evaluator's on-failure destination (`AWS::Lambda::EventInvokeConfig`); the owner re-runs `aws-bootstrap-oidc.ts --apply` once to update the policy before the next deploy. The evaluator's role lists the raw bucket only under `ground-truth/` (an `s3:prefix` condition), reads `ground-truth/*` and writes `accuracy/*`. `scripts/aws-simulate-policies.ts` has four new cases for the boundary; they and the case count are unverified until the script runs against AWS. Statements keep the Access Analyzer constraints (`ForAllValues` on multi-valued keys, `SecureString` only).
- Teardown deletes the new queues and functions with the stack, empties the raw bucket (`autoDeleteObjects`, so the kept results go with it) and sweeps the two new log groups under `/proxyloom/<stack>/`; `scripts/aws-teardown-run.spec.ts` covers them.
- Evaluating a crawl the normalizer is still draining yields low completeness; the event carries the counts the Actor sent so a reader can see it.
- The seam is proven on floci: `apps/normalizer/tests/integration/test_accuracy_seam.py` posts one crawl through ingest, sees `crawl.finished.v1` reach the queue and finds the stored result.
- Not proven: an evaluation on real AWS. The first deploy of the [production runbook](../runbooks/production.md) is the check.
- `POST /ingest/finished` dedupes nothing: a token holder can re-send a `crawl_id` and start another download and evaluation, bounded by the route's rate limit. The result object is overwritten, not duplicated. Accepted for the demo.
- The schema of `crawl.finished` does not enforce `format: date-time` or `finished_at >= crawled_at`, and `providers_sent` has no upper bound; the Pydantic model, which ingest uses, enforces the first two.
