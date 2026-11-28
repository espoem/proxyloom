#!/usr/bin/env bash
# Probe the floci services the stack depends on: SQS and RDS PostgreSQL 18.7.
# Expects AWS_ENDPOINT_URL and test credentials in the environment (see docs/runbooks/local.md).
set -euo pipefail

# Refuse to run against real AWS: without a local endpoint the CLI would create billable resources.
# The pattern allows no userinfo or path, so the host is exactly localhost or 127.0.0.1.
endpoint=${AWS_ENDPOINT_URL:-}
if [[ ! ${endpoint} =~ ^http://(localhost|127\.0\.0\.1):[0-9]+/?$ ]]; then
	echo "AWS_ENDPOINT_URL must point at a local floci (http://localhost:4566), got '${endpoint}'" >&2
	exit 2
fi
# An explicit --endpoint-url beats service-specific overrides (AWS_ENDPOINT_URL_SQS, config files),
# so every call goes to the validated endpoint.
awsl() { aws --endpoint-url "${endpoint}" "$@"; }

# A unique suffix keeps reruns and parallel probes against one floci from colliding.
run_id="probe-$$-${RANDOM}"
queue_url=""
db_created=""
# shellcheck disable=SC2329 # invoked by the EXIT trap
cleanup() {
	[[ -n ${queue_url} ]] && awsl sqs delete-queue --queue-url "${queue_url}" >/dev/null 2>&1
	[[ -n ${db_created} ]] && awsl rds delete-db-instance --db-instance-identifier "${run_id}" --skip-final-snapshot >/dev/null 2>&1
	return 0
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# psql runs from the postgres image, so the probe needs no local client. Podman locally, Docker in CI.
engine=${CONTAINER_ENGINE:-$(command -v podman >/dev/null && echo podman || echo docker)}
psql_version() {
	"${engine}" run --rm --network host -e PGPASSWORD=probe-password docker.io/library/postgres:18.7-alpine \
		psql -h localhost -p "$1" -U probe -d postgres -tAc 'show server_version'
}

for _ in $(seq 1 60); do
	awsl sqs list-queues >/dev/null 2>&1 && break
	sleep 2
done

queue_url=$(awsl sqs create-queue --queue-name "${run_id}" --query QueueUrl --output text)
awsl sqs send-message --queue-url "${queue_url}" --message-body "${run_id}" >/dev/null
received=$(awsl sqs receive-message --queue-url "${queue_url}" --wait-time-seconds 10 --query 'Messages[0].Body' --output text)
[[ ${received} == "${run_id}" ]] || {
	echo "SQS round trip failed: ${received}" >&2
	exit 1
}
echo "SQS ok"

awsl rds create-db-instance --db-instance-identifier "${run_id}" --engine postgres --engine-version 18.7 \
	--db-instance-class db.t4g.micro --master-username probe --master-user-password probe-password \
	--allocated-storage 20 >/dev/null
db_created=1
for _ in $(seq 1 60); do
	port=$(awsl rds describe-db-instances --db-instance-identifier "${run_id}" --query 'DBInstances[0].Endpoint.Port' --output text 2>/dev/null || true)
	if [[ ${port} =~ ^[0-9]+$ ]] && psql_version "${port}" 2>/dev/null | grep -q '^18\.7'; then
		echo "RDS PostgreSQL 18.7 ok on port ${port}"
		exit 0
	fi
	sleep 3
done
echo "RDS PostgreSQL 18.7 did not become reachable" >&2
exit 1
