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

# The five image builds are independent, so run them in parallel; each one's output goes to its own log file.
# In CI (BUILDKIT_GHA_CACHE=1 with docker/setup-buildx-action), use BuildKit's GitHub Actions cache per image.
log_dir=$(mktemp -d)
trap 'rm -rf "$log_dir"' EXIT

build_image() {
	local name=$1 dockerfile=$2 tag=$3 context=$4
	local log="$log_dir/${name}.log"
	if [[ $engine == docker && ${BUILDKIT_GHA_CACHE:-0} == 1 ]]; then
		local cache_args=(--cache-from "type=gha,scope=k8s-${name}")
		if [[ ${BUILDKIT_GHA_CACHE_WRITE:-0} == 1 ]]; then
			cache_args+=(--cache-to "type=gha,mode=max,scope=k8s-${name}")
		fi
		docker buildx build --load "${cache_args[@]}" -f "$dockerfile" -t "$tag" "$context" >"$log" 2>&1
	else
		"$engine" build -f "$dockerfile" -t "$tag" "$context" >"$log" 2>&1
	fi
}

names=(ingest normalizer fixture rotator actor)
pids=()
build_image ingest apps/ingest/Dockerfile proxyloom-ingest:local . &
pids+=("$!")
build_image normalizer apps/normalizer/Dockerfile proxyloom-normalizer:local . &
pids+=("$!")
build_image fixture apps/actor/fixtures/Dockerfile proxyloom-fixture:local . &
pids+=("$!")
build_image rotator apps/rotator/Dockerfile proxyloom-rotator:local tmp/rotator-bundle &
pids+=("$!")
build_image actor apps/actor/.actor/Dockerfile proxyloom-actor:local tmp/actor-bundle &
pids+=("$!")

failed=0
for i in "${!names[@]}"; do
	if ! wait "${pids[$i]}"; then
		echo "FAIL: ${names[$i]} image build failed" >&2
		cat "$log_dir/${names[$i]}.log" >&2
		failed=1
	else
		cat "$log_dir/${names[$i]}.log"
	fi
done
if [[ $failed -ne 0 ]]; then
	exit 1
fi
