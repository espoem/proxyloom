#!/usr/bin/env bash
# Live smoke on kind: install the chart, run the Actor once against the fixture site, and check that the records came
# out of the normalizer as provider.upserted events with a traceparent. Works on Docker (CI) and Podman (macOS).
#
#   scripts/k8s-smoke.sh                                   # Docker
#   KIND_EXPERIMENTAL_PROVIDER=podman scripts/k8s-smoke.sh # Podman
#
# CLUSTER_NAME defaults to a name unique to this run; the cluster is deleted on every exit. The five images
# proxyloom-{ingest,normalizer,rotator,actor,fixture}:local must exist (scripts/build-images.sh builds them).
#
# Runs are isolated from each other and from the operator's current context: each has its own kubeconfig file, every
# helm and kubectl call names its context, and the port-forward takes a free port. Two smokes can run at once.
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
export KUBECONFIG="${work}/kubeconfig"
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

kind create cluster --name "$cluster" --image "$node_image" --kubeconfig "$KUBECONFIG" --wait 120s
context="kind-${cluster}"
kubectl="kubectl --kubeconfig ${KUBECONFIG} --context ${context}"

if [[ ${KIND_EXPERIMENTAL_PROVIDER:-} == podman ]]; then
	for image in "${images[@]}"; do
		# Podman names a local build localhost/<name>; the chart asks for <name>, which containerd resolves to docker.io/library/<name>.
		podman tag "localhost/proxyloom-${image}:local" "docker.io/library/proxyloom-${image}:local"
		podman save --format docker-archive -o "${work}/${image}.tar" "docker.io/library/proxyloom-${image}:local"
		kind load image-archive "${work}/${image}.tar" --name "$cluster"
	done
else
	kind load docker-image \
		proxyloom-ingest:local \
		proxyloom-normalizer:local \
		proxyloom-rotator:local \
		proxyloom-actor:local \
		proxyloom-fixture:local \
		--name "$cluster"
fi

helm install proxyloom "$chart" --kubeconfig "$KUBECONFIG" --kube-context "$context" --namespace "$namespace" --create-namespace \
	--values "${chart}/values.yaml" --values "${chart}/values-local.yaml" --values "${chart}/values-smoke.yaml" \
	--wait --wait-for-jobs --timeout 8m
for workload in deployment/ingest deployment/normalizer deployment/rotator deployment/tinyproxy deployment/fixture deployment/valkey statefulset/floci; do
	$kubectl -n "$namespace" rollout status "$workload" --timeout=3m
done

# Enforcement, live: a pod is admitted exactly where the matrix of ADR 8 says. The probe pods carry a component label,
# so they match the same policies as the real client; the intruder carries a label outside the matrix. The image is the
# Valkey one the chart already pins by digest (BusyBox nc, and it is in the cluster already).
probe_image=$($kubectl -n "$namespace" get deployment/valkey -o jsonpath='{.spec.template.spec.containers[0].image}')
create_probe() {
	local component=$1 allow=$2 deny=$3
	local name="probe-${component}"
	# The script is for the pod's shell, so its $variables must stay unexpanded here.
	# shellcheck disable=SC2016
	$kubectl -n "$namespace" run "$name" --image "$probe_image" --restart=Never --quiet \
		--labels "app.kubernetes.io/name=proxyloom,app.kubernetes.io/instance=proxyloom,app.kubernetes.io/component=${component}" \
		--env "ALLOW=${allow}" --env "DENY=${deny}" --command -- sh -c '
			fail=0
			# Connect, and tell a denied flow (timeout or refusal) from a name that does not resolve: only the first
			# counts as a deny. Returns 0 connected, 1 not connected, 2 unresolvable.
			probe_target() {
				# A lookup can fail transiently while CoreDNS is busy: retry it before calling the name unresolvable.
				for attempt in 1 2 3 4 5; do
					out=$(nc -z -w 1 "${1%:*}" "${1#*:}" 2>&1) && return 0
					case "$out" in *"bad address"*) sleep 2 ;; *) return 1 ;; esac
				done
				return 2
			}
			# A new pod can start before the CNI has programmed its policies: wait for the first allowed target.
			first=${ALLOW%% *}
			for _ in $(seq 1 20); do probe_target "$first" && break; sleep 1; done
			# Probe every ALLOW and DENY target in parallel so denied targets time out concurrently (~1 s instead of N s).
			probe_dir=$(mktemp -d)
			pids=""
			idx=0
			for target in $ALLOW; do
				idx=$((idx + 1))
				out_file="${probe_dir}/a-${idx}.log"
				(
					probe_target "$target" && echo "ok: allowed ${target}" || { echo "FAIL: ${target} should be reachable"; exit 1; }
				) >"$out_file" 2>&1 &
				pids="$pids $!"
			done
			for target in $DENY; do
				idx=$((idx + 1))
				out_file="${probe_dir}/d-${idx}.log"
				(
					probe_target "$target"
					case $? in
						0) echo "FAIL: ${target} should be denied"; exit 1 ;;
						2) echo "FAIL: ${target} does not resolve, so a failed connect proves nothing"; exit 1 ;;
						*) echo "ok: denied ${target}" ;;
					esac
				) >"$out_file" 2>&1 &
				pids="$pids $!"
			done
			for pid in $pids; do
				wait "$pid" || fail=1
			done
			for f in "$probe_dir"/*.log; do
				[ -f "$f" ] && cat "$f"
			done
			rm -rf "$probe_dir"
			exit $fail
		'
}
# Launch all three probe pods before waiting on any of them, so they run in parallel.
# The intruder's positive control is DNS: egress to kube-dns is the one flow every pod is given.
create_probe intruder "kube-dns.kube-system.svc.cluster.local:53" "ingest:8080 rotator:8080 floci:4566 postgres:5432 valkey:6379 tinyproxy:8888 fixture:8080"
create_probe actor "ingest:8080 tinyproxy:8888" "floci:4566 postgres:5432 valkey:6379 rotator:8080"
create_probe normalizer "floci:4566 postgres:5432" "ingest:8080 valkey:6379 tinyproxy:8888 fixture:8080"
probe_failed=0
for component in intruder actor normalizer; do
	name="probe-${component}"
	if ! $kubectl -n "$namespace" wait --for=jsonpath='{.status.phase}'=Succeeded "pod/${name}" --timeout=180s; then
		$kubectl -n "$namespace" logs "$name" >&2 || true
		echo "FAIL: the ${component} probe saw a flow the matrix does not allow (or forbids)" >&2
		probe_failed=1
	else
		$kubectl -n "$namespace" logs "$name"
	fi
	$kubectl -n "$namespace" delete pod "$name" --wait=false >/dev/null || true
done
if [[ $probe_failed -ne 0 ]]; then
	exit 1
fi
echo "ok: NetworkPolicy default-deny is enforced and the matrix pairs connect"

# The standalone rotator forwards to the fixture site through tinyproxy, limited per host through Valkey.
$kubectl -n "$namespace" port-forward service/rotator :8080 >"${work}/port-forward.log" &
port_forward_pid=$!
local_port=""
for _ in $(seq 1 30); do
	local_port=$(sed -n 's|^Forwarding from 127.0.0.1:\([0-9]*\) ->.*|\1|p' "${work}/port-forward.log" | head -n 1)
	if [[ -n $local_port ]] && curl -fsS "http://127.0.0.1:${local_port}/healthz" >/dev/null 2>&1; then break; fi
	sleep 1
done
status=$(curl -sS -o /dev/null -w '%{http_code}' -x "http://127.0.0.1:${local_port}" http://fixture:8080/robots.txt)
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

$kubectl -n "$namespace" exec -i deploy/normalizer -- python - pipeline <scripts/k8s_smoke_check.py

# floci keeps its state on a volume: replacing the pod must not lose the bucket, the queues or the rules, and nothing
# re-creates them, because the bootstrap is a one-time hook.
$kubectl -n "$namespace" delete pod -l app.kubernetes.io/component=floci --wait=true
$kubectl -n "$namespace" rollout status statefulset/floci --timeout=3m
$kubectl -n "$namespace" exec -i deploy/normalizer -- python - resources <scripts/k8s_smoke_check.py
$kubectl -n "$namespace" create job actor-smoke-2 --from=cronjob/actor
$kubectl -n "$namespace" wait --for=condition=complete job/actor-smoke-2 --timeout=5m
echo "ok: a second Actor run completed after the restart"
echo "k8s-smoke: ok"
