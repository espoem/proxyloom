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

# Enforcement, live: a pod is admitted exactly where the matrix of ADR 8 says. The probe pods carry a component label,
# so they match the same policies as the real client; the intruder carries a label outside the matrix. The image is the
# Valkey one the chart already pins by digest (BusyBox nc, and it is in the cluster already).
probe_image=$($kubectl -n "$namespace" get deployment/valkey -o jsonpath='{.spec.template.spec.containers[0].image}')
probe() {
	local component=$1 allow=$2 deny=$3
	local name="probe-${component}"
	# The script is for the pod's shell, so its $variables must stay unexpanded here.
	# shellcheck disable=SC2016
	$kubectl -n "$namespace" run "$name" --image "$probe_image" --restart=Never --quiet \
		--labels "app.kubernetes.io/name=proxyloom,app.kubernetes.io/instance=proxyloom,app.kubernetes.io/component=${component}" \
		--env "ALLOW=${allow}" --env "DENY=${deny}" --command -- sh -c '
			fail=0
			# A new pod can start before the CNI has programmed its policies: wait for the first allowed target.
			first=${ALLOW%% *}
			if [ -n "$first" ]; then
				for _ in $(seq 1 20); do nc -z -w 2 "${first%:*}" "${first#*:}" && break; sleep 1; done
			else
				sleep 5
			fi
			for target in $ALLOW; do
				if nc -z -w 3 "${target%:*}" "${target#*:}"; then echo "ok: allowed ${target}"; else echo "FAIL: ${target} should be reachable"; fail=1; fi
			done
			for target in $DENY; do
				if nc -z -w 3 "${target%:*}" "${target#*:}"; then echo "FAIL: ${target} should be denied"; fail=1; else echo "ok: denied ${target}"; fi
			done
			exit $fail
		'
	if ! $kubectl -n "$namespace" wait --for=jsonpath='{.status.phase}'=Succeeded "pod/${name}" --timeout=180s; then
		$kubectl -n "$namespace" logs "$name" >&2 || true
		echo "FAIL: the ${component} probe saw a flow the matrix does not allow (or forbids)" >&2
		exit 1
	fi
	$kubectl -n "$namespace" logs "$name"
	$kubectl -n "$namespace" delete pod "$name" --wait=false >/dev/null
}
probe intruder "" "ingest:8080 rotator:8080 floci:4566 postgres:5432 valkey:6379 tinyproxy:8888 fixture:8080"
probe actor "ingest:8080 tinyproxy:8888" "floci:4566 postgres:5432 valkey:6379 rotator:8080"
probe normalizer "floci:4566 postgres:5432" "ingest:8080 valkey:6379 tinyproxy:8888 fixture:8080"
echo "ok: NetworkPolicy default-deny is enforced and the matrix pairs connect"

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

# floci keeps its state in memory: a restart loses the queues, and the bootstrap-keeper sidecar must restore them.
$kubectl -n "$namespace" delete pod -l app.kubernetes.io/component=floci --wait=true
$kubectl -n "$namespace" rollout status deployment/floci --timeout=3m
restored=""
for _ in $(seq 1 40); do
	if $kubectl -n "$namespace" exec deploy/normalizer -- python -c "
import boto3, os, sys
urls = boto3.client('sqs', endpoint_url=os.environ['AWS_ENDPOINT_URL'], region_name=os.environ['AWS_REGION']).list_queues().get('QueueUrls', [])
sys.exit(0 if len(urls) == 3 else 1)" >/dev/null 2>&1; then
		restored=yes
		break
	fi
	sleep 3
done
if [[ -z $restored ]]; then
	echo "FAIL: the queues did not come back after a floci restart" >&2
	exit 1
fi
echo "ok: the bootstrap restored the queues after a floci restart"
$kubectl -n "$namespace" create job actor-smoke-2 --from=cronjob/actor
$kubectl -n "$namespace" wait --for=condition=complete job/actor-smoke-2 --timeout=5m
echo "ok: a second Actor run completed after the restart"
echo "k8s-smoke: ok"
