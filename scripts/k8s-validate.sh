#!/usr/bin/env bash
# Lint and template every values profile, then validate the rendered resources against a pinned Kubernetes 1.37.0
# JSON schema and check the NetworkPolicy structure against the matrix of ADR 8. The chart has no custom resources,
# so kubeconform needs no skips.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

# master commit of yannh/kubernetes-json-schema, the same one teleward's scripts/k8s-validate.sh pins.
schema_commit=e62c03bd5a52fd34ff6ac28d083e2a300e0ae7c1
schema_location="https://raw.githubusercontent.com/yannh/kubernetes-json-schema/${schema_commit}/v1.37.0-standalone{{ .StrictSuffix }}/{{ .ResourceKind }}{{ .KindSuffix }}.json"

chart=deploy/helm/proxyloom
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

render() {
	local out=$1
	shift
	helm template proxyloom "$chart" --namespace proxyloom "$@" >"$out"
}

# Each profile is a list of values files, applied in order. (No associative arrays: macOS ships bash 3.2.)
profile_files() {
	case "$1" in
	base) echo "values.yaml" ;;
	local) echo "values.yaml values-local.yaml" ;;
	smoke) echo "values.yaml values-local.yaml values-smoke.yaml" ;;
	esac
}
for name in base local smoke; do
	echo "== ${name} =="
	args=()
	for file in $(profile_files "$name"); do args+=(--values "${chart}/${file}"); done
	helm lint "$chart" "${args[@]}"
	render "${work}/${name}.yaml" "${args[@]}"
	kubeconform -strict -summary -kubernetes-version 1.37.0 -schema-location "$schema_location" "${work}/${name}.yaml"
done

# Every image is :local or pinned by digest. Nothing is privileged, runs as root, adds a capability, has a writable
# root filesystem, or mounts a host path or the container socket.
for name in local smoke; do
	if grep -E '^\s+image: ' "${work}/${name}.yaml" | grep -vE ':local$|@sha256:[0-9a-f]{64}$' | grep -q .; then
		echo "FAIL: the ${name} render has an image that is neither :local nor pinned by digest:" >&2
		grep -E '^\s+image: ' "${work}/${name}.yaml" | grep -vE ':local$|@sha256:[0-9a-f]{64}$' >&2
		exit 1
	fi
	for needle in 'privileged: true' 'hostPath' 'hostNetwork: true' 'docker.sock' 'runAsUser: 0' 'readOnlyRootFilesystem: false' 'add:'; do
		if grep -qF "$needle" "${work}/${name}.yaml"; then
			echo "FAIL: the ${name} render contains '${needle}'" >&2
			exit 1
		fi
	done
done

# The Actor CronJob is suspended in the local profiles: a run is an explicit `kubectl create job --from=cronjob/actor`.
grep -qE '^\s+suspend: true$' "${work}/local.yaml" || {
	echo "FAIL: the local Actor CronJob is not suspended" >&2
	exit 1
}

# Every refusal is matched by its own message, so one failure cannot pass for another.
expect_refusal() {
	local message=$1
	shift
	local output
	if output=$(helm template proxyloom "$chart" --namespace proxyloom "$@" 2>&1); then
		echo "FAIL: helm template succeeded where it must refuse: ${message}" >&2
		exit 1
	fi
	if ! grep -qF "$message" <<<"$output"; then
		echo "FAIL: helm template failed, but not with '${message}':" >&2
		echo "$output" >&2
		exit 1
	fi
}
local_args=(--values "${chart}/values.yaml" --values "${chart}/values-local.yaml")
expect_refusal 'images.ingest must end in :local or be pinned by digest' "${local_args[@]}" --set images.ingest=ghcr.io/espoem/proxyloom-ingest:latest
expect_refusal 'images.postgres must be pinned by a 64-hex digest' "${local_args[@]}" --set images.postgres=docker.io/library/postgres:18.7-alpine
expect_refusal 'collectorCidr is required' "${local_args[@]}" --set config.otlpEndpoint=http://otel-collector.observability:4318
expect_refusal 'networkPolicy.enabled is false' --values "${chart}/values.yaml" --set networkPolicy.enabled=false
expect_refusal 'config.awsEndpointUrl must point at the in-cluster floci' "${local_args[@]}" --set config.awsEndpointUrl=

# Policy structure, not names: selected pods, peers and ports must match the client/server matrix of ADR 8, with
# nothing extra admitted. The collector render adds OTLP egress for the four services that export.
render "${work}/collector.yaml" "${local_args[@]}" \
	--set config.otlpEndpoint=http://otel-collector.observability:4318 \
	--set networkPolicy.egress.collectorCidr=10.96.0.0/12
# A render that is not the local profile still has the policies: the base values with the Actor on admit only
# actor -> ingest, so everything else is denied.
render "${work}/base-actor.yaml" --values "${chart}/values.yaml" --set actor.enabled=true
node scripts/k8s-policy-check.ts base "${work}/base-actor.yaml"
node scripts/k8s-policy-check.ts local "${work}/local.yaml"
node scripts/k8s-policy-check.ts smoke "${work}/smoke.yaml"
node scripts/k8s-policy-check.ts collector "${work}/collector.yaml"

# With a collector, each exporting service gets the endpoint; without one, none does and the rotator disables its SDK.
grep -qF 'name: OTEL_EXPORTER_OTLP_ENDPOINT' "${work}/collector.yaml" || {
	echo "FAIL: no service has OTEL_EXPORTER_OTLP_ENDPOINT with config.otlpEndpoint set" >&2
	exit 1
}
if grep -qF 'name: OTEL_EXPORTER_OTLP_ENDPOINT' "${work}/local.yaml"; then
	echo "FAIL: the local render sets OTEL_EXPORTER_OTLP_ENDPOINT without a collector" >&2
	exit 1
fi
grep -qF 'name: OTEL_SDK_DISABLED' "${work}/local.yaml" || {
	echo "FAIL: the rotator would export to localhost:4318: OTEL_SDK_DISABLED is missing from the local render" >&2
	exit 1
}
echo "k8s-validate: ok"
