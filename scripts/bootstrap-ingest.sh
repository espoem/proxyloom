#!/usr/bin/env bash
# Bootstrap the local ingest pipeline on floci: S3 bucket, SSM token, SQS queue + DLQ,
# and an EventBridge rule routing provider.record.ingested events to SQS.
set -euo pipefail

endpoint=${AWS_ENDPOINT_URL:-}
if [[ ! ${endpoint} =~ ^http://(localhost|127\.0\.0\.1):[0-9]+/?$ ]]; then
	echo "AWS_ENDPOINT_URL must point at a local floci (http://localhost:4566), got '${endpoint}'" >&2
	exit 2
fi

unset AWS_PROFILE
export AWS_ACCESS_KEY_ID=${AWS_ACCESS_KEY_ID:-test}
export AWS_SECRET_ACCESS_KEY=${AWS_SECRET_ACCESS_KEY:-test}
export AWS_DEFAULT_REGION=${AWS_DEFAULT_REGION:-eu-north-1}

awsl() { aws --endpoint-url "${endpoint}" "$@"; }

bucket="proxyloom-raw"
param="/proxyloom/ingest-token"
main_queue="proxyloom-ingest-events"
dlq="proxyloom-ingest-dlq"
rule="proxyloom-ingest-to-sqs"

cleanup_on_failure() {
	if [[ $? -ne 0 ]]; then
		echo "bootstrap failed; cleaning up partial resources" >&2
		awsl events remove-targets --rule "${rule}" --event-bus-name default --ids 1 >/dev/null 2>&1 || true
		awsl events delete-rule --name "${rule}" --event-bus-name default >/dev/null 2>&1 || true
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

echo "bootstrap complete"
echo "endpoint=${endpoint}"
echo "bucket=${bucket}"
echo "ssm_parameter=${param}"
echo "main_queue_url=${main_url}"
echo "dlq_url=${dlq_url}"
echo "event_rule=${rule}"
echo "maxReceiveCount=3"
