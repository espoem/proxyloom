#!/usr/bin/env bash
# Build the five local images the chart and the kind smoke use: proxyloom-{ingest,normalizer,rotator,actor,fixture}:local.
#
#   scripts/build-images.sh                            # podman
#   CONTAINER_ENGINE=docker scripts/build-images.sh    # Docker (CI)
set -euo pipefail

cd "$(dirname "$0")/.."
engine=${CONTAINER_ENGINE:-podman}

# The Actor and rotator images are built from `pnpm deploy --prod` bundles, the same way the Apify image is.
pnpm exec nx run-many -t bundle -p actor rotator
"$engine" build -f apps/ingest/Dockerfile -t proxyloom-ingest:local .
"$engine" build -f apps/normalizer/Dockerfile -t proxyloom-normalizer:local .
"$engine" build -f apps/actor/fixtures/Dockerfile -t proxyloom-fixture:local .
"$engine" build -f apps/rotator/Dockerfile -t proxyloom-rotator:local tmp/rotator-bundle
"$engine" build -f apps/actor/.actor/Dockerfile -t proxyloom-actor:local tmp/actor-bundle
