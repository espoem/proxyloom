# proxyloom crawl runner (`@proxyloom/actor`)

Thin internal crawl runner that executes `@espoem/nrpzs-scraper` and `@espoem/ema-epar-scraper` through the in-process `@proxyloom/rotator` proxy and delivers validated records to the ingest API with OpenTelemetry trace propagation. See `docs/adr/0004-rotator-placement.md`, `docs/adr/0006-ema-second-source.md`, and `docs/adr/0014-consume-npm-scrapers-remove-apify.md`.
