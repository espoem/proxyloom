#!/usr/bin/env bash
# Exercises scripts/aws-teardown.ts against a local floci: dry run changes nothing, a real run deletes the expired
# stack, a second and a concurrent run are harmless, a remote endpoint is refused, an unexpired stack survives.
#
# Every resource name carries a random id of this run, so two copies of the script can run against one floci at once and
# both exit 0 (CI proves it). A copy's `--expired` run may delete the other copy's expired stack: every assertion
# therefore holds whoever did the deleting, and the ones that must not race (a dry run changes nothing) use `--stack`
# on a stack that is not expired.
# Usage: FLOCI_ENDPOINT=http://localhost:4566 scripts/aws-teardown-floci.sh
set -euo pipefail

endpoint="${FLOCI_ENDPOINT:-http://localhost:4566}"
# Only a floci on this machine: the script creates and deletes stacks, and a real endpoint must never get here.
if [[ ! "$endpoint" =~ ^http://(localhost|127\.0\.0\.1)(:[0-9]{1,5})?$ ]]; then
	echo "Refusing FLOCI_ENDPOINT '$endpoint': it must be http://localhost[:port] or http://127.0.0.1[:port]" >&2
	exit 1
fi
export AWS_ENDPOINT_URL="$endpoint" AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_REGION=eu-north-1 AWS_DEFAULT_REGION=eu-north-1
# The explicit flag wins over anything in the environment or the profile files.
aws() { command aws --endpoint-url "$endpoint" --cli-read-timeout 300 "$@"; }
run() { node "$(dirname "$0")/aws-teardown.ts" "$@"; }

# Names are `proxyloom-<id><letter>`: a stage is at most 12 lowercase letters and digits.
id="r$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
expired="proxyloom-${id}e"
fresh="proxyloom-${id}f"
explicit="proxyloom-${id}x"
database="${expired}-database"
snapshot="${expired}-20200101T000000Z"
orphan_group="proxyloom-${id}o-probe"
stray_group="teleward-${id}-probe"
status() { aws cloudformation describe-stacks --stack-name "$1" --query 'Stacks[0].StackStatus' --output text 2>/dev/null || echo GONE; }

template="$(mktemp)"
plain_template="$(mktemp)"
# shellcheck disable=SC2329 # invoked by the EXIT trap
cleanup() {
	rm -f "$template" "$plain_template"
	for group in "$orphan_group" "$stray_group"; do
		aws ec2 delete-security-group --group-name "$group" >/dev/null 2>&1 || true
	done
	aws rds delete-db-snapshot --db-snapshot-identifier "$snapshot" >/dev/null 2>&1 || true
	aws rds delete-db-instance --db-instance-identifier "$database" --skip-final-snapshot >/dev/null 2>&1 || true
	for name in "$expired" "$fresh" "$explicit"; do aws cloudformation delete-stack --stack-name "$name" >/dev/null 2>&1 || true; done
}
trap cleanup EXIT
cat >"$template" <<JSON
{"Resources":{"Queue":{"Type":"AWS::SQS::Queue"}},"Outputs":{"DatabaseInstanceIdentifier":{"Value":"$database"}}}
JSON
echo '{"Resources":{"Queue":{"Type":"AWS::SQS::Queue"}}}' >"$plain_template"

create() { # name expires-at [template]
	aws cloudformation delete-stack --stack-name "$1" >/dev/null 2>&1 || true
	aws cloudformation create-stack --stack-name "$1" --template-body "file://${3:-$template}" \
		--tags Key=project,Value=proxyloom "Key=expires-at,Value=$2" >/dev/null
}

# A real database, so the snapshot path runs: the stack's output names it and the teardown must snapshot it first.
aws rds create-db-instance --db-instance-identifier "$database" --engine postgres --engine-version 18.7 \
	--db-instance-class db.t4g.micro --master-username probe --master-user-password probe-password --allocated-storage 20 >/dev/null
create "$expired" 2020-01-01T00:00:00Z
create "$fresh" 2099-01-01T00:00:00Z "$plain_template"
create "$explicit" 2099-01-01T00:00:00Z "$plain_template"

echo "== a dry run changes nothing"
run --stack "$explicit" --dry-run
[[ "$(status "$explicit")" != GONE ]] || {
	echo "dry run deleted the stack"
	exit 1
}
run --expired --dry-run

echo "== remote endpoint is refused"
if AWS_ENDPOINT_URL=https://cloudformation.eu-north-1.amazonaws.com run --expired --dry-run; then
	echo "a remote endpoint was accepted"
	exit 1
fi

echo "== two runs at once"
run --expired &
first=$!
run --expired &
second=$!
wait "$first"
wait "$second"
[[ "$(status "$expired")" == GONE || "$(status "$expired")" == DELETE_COMPLETE ]] || {
	echo "expired stack remains"
	exit 1
}

snapshot_status="$(aws rds describe-db-snapshots --db-snapshot-identifier "$snapshot" --query 'DBSnapshots[0].Status' --output text)"
[[ "$snapshot_status" == available ]] || {
	echo "no snapshot was taken before the delete (status: $snapshot_status)"
	exit 1
}
[[ "$(aws rds describe-db-snapshots --db-instance-identifier "$database" --query 'length(DBSnapshots)' --output text)" == 1 ]] || {
	echo "two runs took more than one snapshot"
	exit 1
}

echo "== a tagged security group whose stack is already gone is swept (orphan path), and a teleward one is left"
orphan="$(aws ec2 create-security-group --group-name "$orphan_group" --description orphan \
	--tag-specifications "ResourceType=security-group,Tags=[{Key=project,Value=proxyloom},{Key=stage,Value=${id}o}]" \
	--query GroupId --output text)"
stray="$(aws ec2 create-security-group --group-name "$stray_group" --description other \
	--tag-specifications "ResourceType=security-group,Tags=[{Key=project,Value=teleward},{Key=stage,Value=${id}o}]" \
	--query GroupId --output text)"
sg_count() { aws ec2 describe-security-groups --filters "Name=group-id,Values=$1" --query 'length(SecurityGroups)' --output text; }
run --expired --dry-run
run --expired
[[ "$(sg_count "$orphan")" == 0 ]] || {
	echo "the orphan security group was not swept"
	exit 1
}
[[ "$(sg_count "$stray")" == 1 ]] || {
	echo "the security group of teleward was swept"
	exit 1
}
aws ec2 delete-security-group --group-id "$stray" >/dev/null

echo "== a later run is harmless"
run --expired
[[ "$(status "$fresh")" != GONE ]] || {
	echo "the unexpired stack was deleted"
	exit 1
}
run --stack "$explicit"
[[ "$(status "$explicit")" == GONE || "$(status "$explicit")" == DELETE_COMPLETE ]] || {
	echo "an explicit teardown left the stack"
	exit 1
}
aws cloudformation delete-stack --stack-name "$fresh"
echo "teardown floci check passed"
