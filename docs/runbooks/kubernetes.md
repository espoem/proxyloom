# Kubernetes and trace runbook

How to validate the chart, run the kind smoke, and follow one trace from a crawl to `provider.upserted`. Every command runs from the repository root. Commands that name `podman` work unchanged with `docker`; on Podman set `KIND_EXPERIMENTAL_PROVIDER=podman` for kind (the machine must be rootful: `podman machine inspect --format '{{.Rootful}}'` prints `true`). The decisions are in ADR 8.

```sh
export MISE_EXEC_AUTO_INSTALL=0
```

## 1. Validate the chart (no cluster)

```sh
mise exec -- bash scripts/k8s-validate.sh
mise exec -- pnpm nx run scripts:test
```

`k8s-validate.sh` runs `helm lint` and `helm template` for the base, local and smoke profiles, validates every resource with kubeconform against the Kubernetes 1.37.0 schemas, checks that each image is `:local` or pinned by digest, that nothing is privileged or mounts a host path, that the chart refuses a mutable image tag and a collector without a CIDR, and that the rendered NetworkPolicies admit exactly the matrix of ADR 8. It prints `k8s-validate: ok`. The spec under `scripts/` mutates the render to prove the checker notices each failure.

## 2. Build the five images

```sh
mise exec -- bash scripts/build-images.sh
```

The Actor and rotator images are built from the output of `nx run <project>:bundle` (`pnpm deploy --prod`), the same way the Apify image is. The normalizer image ships `migrations/*.sql`; CI checks that and the non-root user.

## 3. Live smoke on kind

```sh
KIND_EXPERIMENTAL_PROVIDER=podman mise exec -- bash scripts/k8s-smoke.sh
```

With Docker, leave out `KIND_EXPERIMENTAL_PROVIDER`. The script creates a cluster with a name unique to the run (`CLUSTER_NAME` overrides it), loads the five images (`podman save` and `kind load image-archive` on Podman), runs `helm install --wait --wait-for-jobs` with the local and smoke profiles, then:

1. runs three probe pods that prove NetworkPolicy enforcement: a pod labelled outside the matrix is denied every service (DNS to kube-dns is its positive control), an `actor`-labelled pod reaches only ingest and tinyproxy, and a `normalizer`-labelled pod only floci and PostgreSQL. A target that does not resolve fails the probe, so a failed connect always means a deny;
2. sends one request through the standalone rotator (`rotator` to `tinyproxy` to `fixture`, through a port-forward on a free port) and expects 200 and rate-limit state in Valkey;
3. starts one Actor run with `kubectl create job actor-smoke --from=cronjob/actor` and waits for it to complete;
4. runs `scripts/k8s_smoke_check.py pipeline` inside the normalizer pod, which reads the queue that stands in for teleward's consumer and expects five `provider.upserted` events that validate against the contract and carry a `traceparent`, an empty dead-letter queue and five rows in `providers`;
5. deletes the floci pod, waits for the replacement, checks with `scripts/k8s_smoke_check.py resources` that the bucket, the three queues and both rules with their targets survived (floci stores its state on a volume), and runs a second Actor Job.

Every run has its own kubeconfig file and passes its context to every `helm` and `kubectl` call, so two smokes can run at once and a `kubectx` in another terminal cannot redirect the install.

It prints `k8s-smoke: ok` and deletes the cluster on every exit, including a failure (the pods and their logs are printed first).

## 4. Install by hand and run the Actor

```sh
export KIND_EXPERIMENTAL_PROVIDER=podman
mise exec -- kind create cluster --name proxyloom-dev --image 'kindest/node:v1.37.0@sha256:a1ed56cfb0e7b93589bdf97c8cd566405a265939e3620fc4f5de89adff580ae5'
for name in ingest normalizer rotator actor fixture; do
  podman tag "localhost/proxyloom-${name}:local" "docker.io/library/proxyloom-${name}:local"
  podman save --format docker-archive -o "/tmp/proxyloom-${name}.tar" "docker.io/library/proxyloom-${name}:local"
  mise exec -- kind load image-archive "/tmp/proxyloom-${name}.tar" --name proxyloom-dev
  rm "/tmp/proxyloom-${name}.tar"
done
mise exec -- helm install proxyloom deploy/helm/proxyloom --namespace proxyloom --create-namespace   --values deploy/helm/proxyloom/values.yaml --values deploy/helm/proxyloom/values-local.yaml --wait --wait-for-jobs --timeout 8m
mise exec -- kubectl --context kind-proxyloom-dev -n proxyloom create job actor-run-1 --from=cronjob/actor
mise exec -- kubectl --context kind-proxyloom-dev -n proxyloom wait --for=condition=complete job/actor-run-1 --timeout=5m
mise exec -- kubectl --context kind-proxyloom-dev -n proxyloom logs job/actor-run-1 --tail=5
```

This is the Podman form. With Docker, leave out `KIND_EXPERIMENTAL_PROVIDER` and replace the loop by `mise exec -- kind load docker-image proxyloom-ingest:local proxyloom-normalizer:local proxyloom-rotator:local proxyloom-actor:local proxyloom-fixture:local --name proxyloom-dev`. The Actor CronJob stays suspended in these profiles, so only a Job you create runs it. Pointing the services at a collector is a render away; this prints the four egress policies and the endpoint variables:

```sh
mise exec -- helm template proxyloom deploy/helm/proxyloom --namespace proxyloom \
  --values deploy/helm/proxyloom/values.yaml --values deploy/helm/proxyloom/values-local.yaml \
  --set config.otlpEndpoint=http://otel-collector.observability:4318 \
  --set networkPolicy.egress.collectorCidr=10.96.0.0/12 | grep -E 'name: allow-.*-to-collector|OTEL_EXPORTER_OTLP_ENDPOINT'
```

## 5. Teardown

```sh
KIND_EXPERIMENTAL_PROVIDER=podman mise exec -- kind delete cluster --name proxyloom-dev
```

Helm does not delete hook resources (PostgreSQL, floci, the dev Secrets) on `helm uninstall`; deleting the cluster is the clean teardown. In a shared cluster run `kubectl -n proxyloom delete statefulset/postgres statefulset/floci service/postgres service/floci secret/proxyloom-database secret/proxyloom-postgres secret/proxyloom-ingest secret/proxyloom-aws configmap/aws-bootstrap pvc/data-postgres-0 pvc/data-floci-0`.

## 6. Follow one trace

The Actor starts the root span `crawl run`, injects its `traceparent` into each ingest request, ingest and the normalizer continue it, and `provider.upserted` carries it. The seam test runs that whole chain against real components and compares trace ids:

```sh
export DOCKER_HOST=unix://$(podman machine inspect --format '{{.ConnectionInfo.PodmanSocket.Path}}') TESTCONTAINERS_RYUK_DISABLED=true
mise exec -- pnpm nx run normalizer:integration
```

The `test_trace_seam.py` cases assert that the Actor logs its trace id, that every `provider.record.ingested` and `provider.upserted` event has the trace id of the Actor's root span (read from the OTLP export and from the run's `OUTPUT.traceId`), that each ingest server span and normalizer consumer span is the parent of the next hop, and that with no OTLP endpoint the pipeline still works. The Actor's own spans and the no-propagator fallback are covered by:

```sh
mise exec -- pnpm nx run actor:test
```

On kind, the Actor logs the trace id when it starts, because its storage disappears with the pod. Point the services at a collector (the endpoint need not answer for this check; exports then fail quietly) and read the id from the Job log. This assumes the cluster of section 4 is running:

```sh
mise exec -- helm upgrade proxyloom deploy/helm/proxyloom --namespace proxyloom \
  --values deploy/helm/proxyloom/values.yaml --values deploy/helm/proxyloom/values-local.yaml \
  --set config.otlpEndpoint=http://otel-collector.observability:4318 \
  --set networkPolicy.egress.collectorCidr=10.96.0.0/12 --wait --wait-for-jobs --timeout 8m
mise exec -- kubectl --context kind-proxyloom-dev -n proxyloom create job actor-run-trace --from=cronjob/actor
mise exec -- kubectl --context kind-proxyloom-dev -n proxyloom wait --for=condition=complete job/actor-run-trace --timeout=5m
mise exec -- kubectl --context kind-proxyloom-dev -n proxyloom logs job/actor-run-trace -c actor | grep 'Trace started'
```

The last command prints `Trace started {"traceId":"<32 hex digits>"}`. With a real collector such as `grafana/otel-lgtm` reachable at that address, search Tempo for that id to see the Actor, ingest and normalizer spans in one trace. Without `config.otlpEndpoint` the Actor starts no SDK, logs no trace id and the services export nothing. A trace reaches the normalizer's `provider.upserted` span today; teleward's directory-consumer does not continue it yet (the follow-up is listed in the report of ticket 25).
