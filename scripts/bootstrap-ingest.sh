#!/usr/bin/env bash
# Bootstrap the local ingest pipeline on floci: S3 bucket, SSM token, SQS queue + DLQ,
# and an EventBridge rule routing provider.record.ingested events to SQS.
#
# AWS_ENDPOINT_URL         required, loopback only (http://localhost:<port> or http://127.0.0.1:<port>)
# INGEST_TOKEN             token stored in SSM (default dev-ingest-token)
# PROXYLOOM_RESOURCE_SUFFIX  optional suffix for every resource name; "auto" generates a unique one per run.
#                          With a suffix, a failed run removes what it created.
set -euo pipefail

endpoint=${AWS_ENDPOINT_URL:-}
if [[ ! ${endpoint} =~ ^http://(localhost|127\.0\.0\.1):[0-9]+/?$ ]]; then
	echo "AWS_ENDPOINT_URL must point at a local floci (http://localhost:4566), got '${endpoint}'" >&2
	exit 2
fi
endpoint=${endpoint%/}

# Never reuse real credentials: floci accepts any, so use dummy ones.
unset AWS_PROFILE AWS_SESSION_TOKEN AWS_SECURITY_TOKEN
export AWS_ACCESS_KEY_ID=test
export AWS_SECRET_ACCESS_KEY=test
export AWS_DEFAULT_REGION=${AWS_DEFAULT_REGION:-eu-north-1}
export AWS_PAGER=""

suffix=${PROXYLOOM_RESOURCE_SUFFIX:-}
if [[ ${suffix} == auto ]]; then
	suffix="$(date +%s)-$$"
fi
if [[ -n ${suffix} && ! ${suffix} =~ ^[a-z0-9-]{1,32}$ ]]; then
	echo "PROXYLOOM_RESOURCE_SUFFIX must match [a-z0-9-]{1,32}" >&2
	exit 2
fi
name() { if [[ -n ${suffix} ]]; then echo "$1-${suffix}"; else echo "$1"; fi; }

awsl() { aws --endpoint-url "${endpoint}" "$@"; }

bucket=$(name proxyloom-raw)
param=$([[ -n ${suffix} ]] && echo "/proxyloom/${suffix}/ingest-token" || echo "/proxyloom/ingest-token")
main_queue=$(name proxyloom-ingest-events)
dlq=$(name proxyloom-ingest-dlq)
rule=$(name proxyloom-ingest-to-sqs)

cleanup_on_failure() {
	local status=$?
	if [[ ${status} -ne 0 ]]; then
		echo "bootstrap failed; cleaning up partial resources" >&2
		awsl events remove-targets --rule "${rule}" --event-bus-name default --ids 1 >/dev/null 2>&1 || true
		awsl events delete-rule --name "${rule}" --event-bus-name default >/dev/null 2>&1 || true
		if [[ -n ${suffix} ]]; then
			# Names are unique to this run, so everything under them is ours.
			for queue in "${main_queue}" "${dlq}"; do
				url=$(awsl sqs get-queue-url --queue-name "${queue}" --query QueueUrl --output text 2>/dev/null) &&
					awsl sqs delete-queue --queue-url "${url}" >/dev/null 2>&1 || true
			done
			awsl s3api delete-bucket --bucket "${bucket}" >/dev/null 2>&1 || true
			awsl ssm delete-parameter --name "${param}" >/dev/null 2>&1 || true
		fi
	fi
}
trap cleanup_on_failure EXIT
trap 'exit 130' INT TERM

# Poll for floci readiness.
for _ in $(seq 1 60); do
	awsl sqs list-queues >/dev/null 2>&1 && break
	sleep 2
done

# S3 bucket (idempotent).
if ! awsl s3api head-bucket --bucket "${bucket}" >/dev/null 2>&1; then
	awsl s3api create-bucket --bucket "${bucket}" \
		--create-bucket-configuration LocationConstraint="${AWS_DEFAULT_REGION}" >/dev/null
fi

# SSM SecureString token (idempotent overwrite).
token=${INGEST_TOKEN:-dev-ingest-token}
awsl ssm put-parameter --name "${param}" --type SecureString --value "${token}" --overwrite >/dev/null

# DLQ.
dlq_url=$(awsl sqs create-queue --queue-name "${dlq}" --query QueueUrl --output text)
dlq_arn=$(awsl sqs get-queue-attributes --queue-url "${dlq_url}" --attribute-names QueueArn --query 'Attributes.QueueArn' --output text)

# Main queue with redrive policy (maxReceiveCount=3).
redrive=$(printf '{"deadLetterTargetArn":"%s","maxReceiveCount":"3"}' "${dlq_arn}")
main_url=$(awsl sqs create-queue --queue-name "${main_queue}" \
	--attributes "RedrivePolicy='${redrive}'" --query QueueUrl --output text)
main_arn=$(awsl sqs get-queue-attributes --queue-url "${main_url}" --attribute-names QueueArn --query 'Attributes.QueueArn' --output text)

# Allow EventBridge to send to the queue.
policy=$(printf '{"Version":"2012-10-17","Statement":[{"Sid":"allow-events","Effect":"Allow","Principal":{"Service":"events.amazonaws.com"},"Action":"sqs:SendMessage","Resource":"%s"}]}' "${main_arn}")
awsl sqs set-queue-attributes --queue-url "${main_url}" --attributes "Policy='${policy}'" >/dev/null

# EventBridge rule + target (idempotent).
awsl events put-rule --name "${rule}" --event-bus-name default \
	--event-pattern '{"source":["cz.espoem.proxyloom.ingest"]}' >/dev/null
awsl events put-targets --rule "${rule}" --event-bus-name default \
	--targets "[{\"Id\":\"1\",\"Arn\":\"${main_arn}\"}]" >/dev/null

# floci reports queue URLs with its own configured port; print them against the endpoint actually used.
via_endpoint() { echo "${endpoint}/${1#*//*/}"; }

echo "bootstrap complete"
echo "endpoint=${endpoint}"
echo "bucket=${bucket}"
echo "ssm_parameter=${param}"
echo "main_queue_url=$(via_endpoint "${main_url}")"
echo "dlq_url=$(via_endpoint "${dlq_url}")"
echo "event_rule=${rule}"
echo "maxReceiveCount=3"
