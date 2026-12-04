#!/usr/bin/env bash
# Live smoke on kind: install the chart, run the Actor once against the fixture site, and check that the records came
# out of the normalizer as provider.upserted events with a traceparent. Works on Docker (CI) and Podman (macOS).
#
#   scripts/k8s-smoke.sh                                   # Docker
#   KIND_EXPERIMENTAL_PROVIDER=podman scripts/k8s-smoke.sh # Podman
#
# CLUSTER_NAME defaults to a name unique to this run; the cluster is deleted on every exit. The five images
# proxyloom-{ingest,normalizer,rotator,actor,fixture}:local must exist (docs/runbooks/kubernetes.md builds them).
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

cluster=${CLUSTER_NAME:-proxyloom-smoke-$$}
if [[ ! $cluster =~ ^[a-z0-9][a-z0-9-]{0,40}$ ]]; then
	echo "CLUSTER_NAME must match [a-z0-9][a-z0-9-]{0,40}" >&2
	exit 2
fi
# The same node image as teleward's smoke job (Kubernetes 1.37.0).
node_image='kindest/node:v1.37.0@sha256:a1ed56cfb0e7b93589bdf97c8cd566405a265939e3620fc4f5de89adff580ae5'
namespace=proxyloom
chart=deploy/helm/proxyloom
images=(ingest normalizer rotator actor fixture)

work=$(mktemp -d)
port_forward_pid=""
cleanup() {
	local status=$?
	if [[ -n $port_forward_pid ]]; then kill "$port_forward_pid" 2>/dev/null || true; fi
	if [[ $status -ne 0 ]]; then
		echo "smoke failed (exit ${status}); cluster state:" >&2
		kubectl --context "kind-${cluster}" -n "$namespace" get pods -o wide 2>&1 | tail -30 >&2 || true
		kubectl --context "kind-${cluster}" -n "$namespace" logs --all-containers --prefix --tail=30 \
			-l app.kubernetes.io/instance=proxyloom 2>&1 | tail -80 >&2 || true
	fi
	kind delete cluster --name "$cluster" >/dev/null 2>&1 || true
	rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

kind create cluster --name "$cluster" --image "$node_image" --wait 120s
kubectl="kubectl --context kind-${cluster}"

for image in "${images[@]}"; do
	if [[ ${KIND_EXPERIMENTAL_PROVIDER:-} == podman ]]; then
		# Podman names a local build localhost/<name>; the chart asks for <name>, which containerd resolves to docker.io/library/<name>.
		podman tag "localhost/proxyloom-${image}:local" "docker.io/library/proxyloom-${image}:local"
		podman save --format docker-archive -o "${work}/${image}.tar" "docker.io/library/proxyloom-${image}:local"
		kind load image-archive "${work}/${image}.tar" --name "$cluster"
	else
		kind load docker-image "proxyloom-${image}:local" --name "$cluster"
	fi
done

helm install proxyloom "$chart" --namespace "$namespace" --create-namespace \
	--values "${chart}/values.yaml" --values "${chart}/values-local.yaml" --values "${chart}/values-smoke.yaml" \
	--wait --wait-for-jobs --timeout 8m
for deployment in ingest normalizer rotator tinyproxy fixture valkey floci; do
	$kubectl -n "$namespace" rollout status "deployment/${deployment}" --timeout=3m
done

# The standalone rotator forwards to the fixture site through tinyproxy, limited per host through Valkey.
$kubectl -n "$namespace" port-forward service/rotator 18080:8080 >/dev/null &
port_forward_pid=$!
for _ in $(seq 1 30); do
	if curl -fsS http://127.0.0.1:18080/healthz >/dev/null 2>&1; then break; fi
	sleep 1
done
status=$(curl -sS -o /dev/null -w '%{http_code}' -x http://127.0.0.1:18080 http://fixture:8080/robots.txt)
if [[ $status != 200 ]]; then
	echo "FAIL: the rotator did not reach the fixture site through tinyproxy (HTTP ${status})" >&2
	exit 1
fi
echo "ok: rotator -> tinyproxy -> fixture answered 200"
# The same request left its GCRA state in Valkey, so the shared limiter is wired (rotator -> valkey is an allowed pair).
if [[ -z $($kubectl -n "$namespace" exec deploy/valkey -- valkey-cli --scan) ]]; then
	echo "FAIL: the rotator wrote no rate-limit state to Valkey" >&2
	exit 1
fi
echo "ok: the rotator's rate-limit state is in Valkey"
kill "$port_forward_pid" && port_forward_pid=""

# One Actor run: the CronJob is suspended, so a run is an explicit Job.
$kubectl -n "$namespace" create job actor-smoke --from=cronjob/actor
if ! $kubectl -n "$namespace" wait --for=condition=complete job/actor-smoke --timeout=5m; then
	$kubectl -n "$namespace" logs job/actor-smoke --tail=60 >&2 || true
	echo "FAIL: the Actor job did not complete" >&2
	exit 1
fi
echo "ok: the Actor job completed"

$kubectl -n "$namespace" exec -i deploy/normalizer -- python - <scripts/k8s_smoke_check.py
echo "k8s-smoke: ok"
