#!/usr/bin/env bash
# Bootstrap the local ingest pipeline on floci: S3 bucket, SSM token, SQS queue + DLQ,
# and an EventBridge rule routing provider.record.ingested events to SQS.
#
# AWS_ENDPOINT_URL         required, loopback only (http://localhost:<port> or http://127.0.0.1:<port>)
# INGEST_TOKEN             token stored in SSM (default dev-ingest-token)
# PROXYLOOM_RESOURCE_SUFFIX  suffix for every resource name. Default "auto": a name unique to this run. Set it to a
#                          fixed value to rerun against the same resources (create calls are idempotent).
# A failed run removes only the resources it created itself.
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

# Every run gets names of its own unless a suffix is given explicitly (to rerun against known resources).
suffix=${PROXYLOOM_RESOURCE_SUFFIX:-auto}
if [[ ${suffix} == auto ]]; then
	suffix="$(date +%s)-$$-${RANDOM}"
fi
if [[ ! ${suffix} =~ ^[a-z0-9-]{1,40}$ ]]; then
	echo "PROXYLOOM_RESOURCE_SUFFIX must match [a-z0-9-]{1,40}" >&2
	exit 2
fi

awsl() { aws --endpoint-url "${endpoint}" "$@"; }

bucket="proxyloom-raw-${suffix}"
param="/proxyloom/${suffix}/ingest-token"
main_queue="proxyloom-ingest-events-${suffix}"
dlq="proxyloom-ingest-dlq-${suffix}"
rule="proxyloom-ingest-to-sqs-${suffix}"

# What this run created: the failure cleanup removes only these, never a resource that was already there.
created_bucket=0 created_param=0 created_main=0 created_dlq=0 created_rule=0

queue_url() { awsl sqs get-queue-url --queue-name "$1" --query QueueUrl --output text 2>/dev/null; }

cleanup_on_failure() {
	local status=$?
	if [[ ${status} -ne 0 ]]; then
		echo "bootstrap failed; removing the resources this run created" >&2
		if [[ ${created_rule} -eq 1 ]]; then
			awsl events remove-targets --rule "${rule}" --event-bus-name default --ids 1 >/dev/null 2>&1 || true
			awsl events delete-rule --name "${rule}" --event-bus-name default >/dev/null 2>&1 || true
		fi
		if [[ ${created_main} -eq 1 ]]; then
			awsl sqs delete-queue --queue-url "$(queue_url "${main_queue}")" >/dev/null 2>&1 || true
		fi
		if [[ ${created_dlq} -eq 1 ]]; then
			awsl sqs delete-queue --queue-url "$(queue_url "${dlq}")" >/dev/null 2>&1 || true
		fi
		if [[ ${created_bucket} -eq 1 ]]; then
			awsl s3api delete-bucket --bucket "${bucket}" >/dev/null 2>&1 || true
		fi
		if [[ ${created_param} -eq 1 ]]; then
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
	created_bucket=1
fi

# SSM SecureString token (idempotent overwrite).
token=${INGEST_TOKEN:-dev-ingest-token}
awsl ssm get-parameter --name "${param}" >/dev/null 2>&1 || created_param=1
awsl ssm put-parameter --name "${param}" --type SecureString --value "${token}" --overwrite >/dev/null

# DLQ.
queue_url "${dlq}" >/dev/null || created_dlq=1
dlq_url=$(awsl sqs create-queue --queue-name "${dlq}" --query QueueUrl --output text)
dlq_arn=$(awsl sqs get-queue-attributes --queue-url "${dlq_url}" --attribute-names QueueArn --query 'Attributes.QueueArn' --output text)

# Main queue with redrive policy (maxReceiveCount=3).
redrive=$(printf '{"deadLetterTargetArn":"%s","maxReceiveCount":"3"}' "${dlq_arn}")
queue_url "${main_queue}" >/dev/null || created_main=1
main_url=$(awsl sqs create-queue --queue-name "${main_queue}" \
	--attributes "RedrivePolicy='${redrive}'" --query QueueUrl --output text)
main_arn=$(awsl sqs get-queue-attributes --queue-url "${main_url}" --attribute-names QueueArn --query 'Attributes.QueueArn' --output text)

# Allow EventBridge to send to the queue.
policy=$(printf '{"Version":"2012-10-17","Statement":[{"Sid":"allow-events","Effect":"Allow","Principal":{"Service":"events.amazonaws.com"},"Action":"sqs:SendMessage","Resource":"%s"}]}' "${main_arn}")
awsl sqs set-queue-attributes --queue-url "${main_url}" --attributes "Policy='${policy}'" >/dev/null

# EventBridge rule + target (idempotent).
awsl events describe-rule --name "${rule}" --event-bus-name default >/dev/null 2>&1 || created_rule=1
awsl events put-rule --name "${rule}" --event-bus-name default \
	--event-pattern '{"source":["cz.espoem.proxyloom.ingest"]}' >/dev/null
awsl events put-targets --rule "${rule}" --event-bus-name default \
	--targets "[{\"Id\":\"1\",\"Arn\":\"${main_arn}\"}]" >/dev/null

# floci reports queue URLs with its own configured port; print them against the endpoint actually used.
via_endpoint() { echo "${endpoint}/${1#*//*/}"; }

echo "bootstrap complete" >&2
# stdout is KEY=value only, so `set -a; source <(scripts/bootstrap-ingest.sh); set +a` configures the services.
echo "S3_BUCKET=${bucket}"
echo "SSM_PARAMETER_NAME=${param}"
echo "MAIN_QUEUE_URL=$(via_endpoint "${main_url}")"
echo "DLQ_URL=$(via_endpoint "${dlq_url}")"
echo "EVENT_RULE=${rule}"
echo "MAX_RECEIVE_COUNT=3"
echo "RESOURCE_SUFFIX=${suffix}"
