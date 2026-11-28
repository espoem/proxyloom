#!/usr/bin/env bash
# Probe the floci services the stack depends on: SQS and RDS PostgreSQL 18.7.
# Expects AWS_ENDPOINT_URL and test credentials in the environment (see docs/runbooks/local.md).
set -euo pipefail

# Refuse to run against real AWS: without a local endpoint the CLI would create billable resources.
case "${AWS_ENDPOINT_URL:-}" in
http://localhost:* | http://127.0.0.1:*) ;;
*)
	echo "AWS_ENDPOINT_URL must point at a local floci (http://localhost:4566), got '${AWS_ENDPOINT_URL:-}'" >&2
	exit 2
	;;
esac

# A unique suffix keeps reruns and parallel probes against one floci from colliding.
run_id="probe-$$-${RANDOM}"

# psql runs from the postgres image, so the probe needs no local client. Podman locally, Docker in CI.
engine=${CONTAINER_ENGINE:-$(command -v podman >/dev/null && echo podman || echo docker)}
psql_version() {
	"${engine}" run --rm --network host -e PGPASSWORD=probe-password docker.io/library/postgres:18.7-alpine \
		psql -h localhost -p "$1" -U probe -d postgres -tAc 'show server_version'
}

for _ in $(seq 1 60); do
	aws sqs list-queues >/dev/null 2>&1 && break
	sleep 2
done

queue_url=$(aws sqs create-queue --queue-name "${run_id}" --query QueueUrl --output text)
aws sqs send-message --queue-url "${queue_url}" --message-body "${run_id}" >/dev/null
received=$(aws sqs receive-message --queue-url "${queue_url}" --wait-time-seconds 10 --query 'Messages[0].Body' --output text)
aws sqs delete-queue --queue-url "${queue_url}"
[[ ${received} == "${run_id}" ]] || {
	echo "SQS round trip failed: ${received}" >&2
	exit 1
}
echo "SQS ok"

aws rds create-db-instance --db-instance-identifier "${run_id}" --engine postgres --engine-version 18.7 \
	--db-instance-class db.t4g.micro --master-username probe --master-user-password probe-password \
	--allocated-storage 20 >/dev/null
for _ in $(seq 1 60); do
	port=$(aws rds describe-db-instances --db-instance-identifier "${run_id}" --query 'DBInstances[0].Endpoint.Port' --output text 2>/dev/null || true)
	if [[ ${port} =~ ^[0-9]+$ ]] && psql_version "${port}" 2>/dev/null | grep -q '^18\.7'; then
		echo "RDS PostgreSQL 18.7 ok on port ${port}"
		aws rds delete-db-instance --db-instance-identifier "${run_id}" --skip-final-snapshot >/dev/null
		exit 0
	fi
	sleep 3
done
echo "RDS PostgreSQL 18.7 did not become reachable" >&2
exit 1
