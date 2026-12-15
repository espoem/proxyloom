# Architecture decision records

Every decision that shapes proxyloom has an ADR here. The status is read from each record; `scripts/docs-index.spec.ts` fails when this index misses a record or shows another status or title. A record is `accepted` once its slice has merged, and a later record that replaces one marks it `superseded by NNNN`. None has been superseded yet.

| ADR                                                         | Decision                                              | Status   |
| ----------------------------------------------------------- | ----------------------------------------------------- | -------- |
| [0001](0001-workspace-and-toolchain.md)                     | Workspace and toolchain                               | accepted |
| [0002](0002-contracts-channel-and-versioning.md)            | Contracts channel and versioning policy               | accepted |
| [0003](0003-rotator-rate-limiting-breaker-and-placement.md) | Rotator placement, rate limiting, and circuit breaker | accepted |
| [0004](0004-rotator-placement.md)                           | Rotator placement in the Actor                        | accepted |
| [0005](0005-ingest-pipeline.md)                             | Ingest pipeline                                       | accepted |
| [0006](0006-ema-second-source.md)                           | EMA as the second Source                              | accepted |
| [0007](0007-accuracy-evaluation.md)                         | Accuracy evaluation                                   | accepted |
| [0008](0008-kubernetes-and-the-end-to-end-trace.md)         | Kubernetes chart and the end-to-end trace             | accepted |
| [0009](0009-aws-and-apify-deploy.md)                        | AWS and Apify deploy                                  | accepted |
| [0010](0010-supply-chain.md)                                | Supply chain and release                              | accepted |
| [0011](0011-regenerated-evidence.md)                        | Regenerated evidence                                  | accepted |
| [0012](0012-apify-secret-input-schema.md)                   | Apify secret input schema                             | accepted |
| [0013](0013-accuracy-evaluation-after-each-crawl.md)        | Accuracy evaluation after each crawl                  | accepted |
| [0014](0014-consume-npm-scrapers-remove-apify.md)           | Consume npm scrapers and remove Apify runtime         | accepted |
