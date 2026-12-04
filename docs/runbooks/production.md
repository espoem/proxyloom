# Production runbook: deploy to AWS and Apify, and tear down

The decisions are in [ADR 9](../adr/0009-aws-and-apify-deploy.md). This runbook is the commands, in the order they are run, for the owner's account in `eu-north-1`. Every `aws` call names `--profile espoem --region eu-north-1` unless it says otherwise. Nothing here prints a secret. The account is shared with teleward: nothing in this runbook touches a `teleward-*` resource, and the IAM documents deny it.

Who runs what: steps 1 to 7 are done once by the owner (they create IAM, CDK, GitHub, SSM and Apify state). Steps 8 to 10 are a normal deployment. Step 11 is the safety net.

## Cost per hour

Prices are the public AWS price list for eu-north-1, downloaded on 2026-12-04 (list dates: RDS 2026-12-02, VPC 2026-12-04, Lambda and SQS 2026-11-25, S3 2026-11-29, ECR 2026-12-03, CloudWatch 2026-11-25). The list is served from `us-east-1` (the Pricing API is not served from `eu-north-1`); the commands to check it are in step 10.

| Resource                                                 | Unit price                           | Quantity                                  | USD per hour   |
| -------------------------------------------------------- | ------------------------------------ | ----------------------------------------- | -------------- |
| RDS PostgreSQL db.t4g.micro, single-AZ                   | 0.016 per hour                       | 1                                         | 0.0160         |
| RDS gp3 storage                                          | 0.12 per GB-month                    | 20 GB (per hour: 20 x 0.12 / 730)         | 0.0033         |
| Interface endpoints (SSM and EventBridge, one zone each) | 0.0105 per endpoint-hour             | 2                                         | 0.0210         |
| Lambda (3 functions), SQS, EventBridge, SSM standard, S3 | free tier or below one cent per hour | a demo's traffic                          | about 0        |
| ECR storage                                              | 0.10 per GB-month                    | 2 images, under 1 GB, removed at teardown | about 0        |
| CloudWatch Logs                                          | 0.54 per GB ingested                 | one-day retention, a few MB               | about 0        |
| **Total**                                                |                                      |                                           | **about 0.04** |

Not used, and why: no NAT gateway (0.046 USD per hour plus 0.046 per GB) and no public IPv4 address (0.005 per hour each): the VPC has no internet route and ingest-api runs outside it. No Secrets Manager, no HTTP API (1 USD per million requests; the Function URL is free), no load balancer.

The stack costs about 0.04 USD per hour while it exists, from the first pass of the deploy. The clock starts when the deployment is complete (the last step writes `expires-at`; the passes before write a grace of two hours so the teardown cannot expire a stack under the deploy). The hourly teardown (`17 * * * *`) removes it at its next run, the teardown takes about 20 minutes (RDS deletion, then the network interfaces of the VPC Lambda functions release their security groups), and GitHub may delay a scheduled run. A backstop removes any stack older than 8 hours. With a deploy of 45 minutes and a two-hour delay as the worst case:

| `ttl_hours` | Typical lifetime (deploy 0.75 h + ttl + up to 1 h + 20 min) | Cost, typical | Worst case (typical + 2 h delay) | Cost, worst |
| ----------- | ----------------------------------------------------------- | ------------- | -------------------------------- | ----------- |
| 1           | up to 3 h 5 min                                             | up to 0.12    | 5 h 5 min                        | 0.20        |
| 4           | up to 6 h 5 min                                             | up to 0.24    | 8 h 5 min                        | 0.32        |

A snapshot kept after teardown costs 0.09 USD per GB-month (a few MB of data, so cents) until it is deleted; every teardown keeps one, so count them (step 11). Apify: the Free plan has 5 USD of monthly credit; the platform run of step 8 is one short run (20 records at one request per second, a few minutes at the Actor's default memory), expected to be a few cents of compute; the real figure is printed in the job summary (`usageTotalUsd`) and goes into the report of the first deploy.

## 1. Log in and check the account

```sh
aws login --profile espoem
aws sts get-caller-identity --profile espoem --region eu-north-1
```

The second command prints the account id, the user and the ARN. If it says the session expired, run the first one again.

## 2. Check what the first deploy depends on (read-only)

Each check is a describe, list or get call. Run them before step 3.

```sh
aws rds describe-db-engine-versions --engine postgres --engine-version 18.7 --query 'DBEngineVersions[].EngineVersion' --profile espoem --region eu-north-1
aws ssm get-parameter --name /cdk-bootstrap/pxloom/version --query Parameter.Value --profile espoem --region eu-north-1
aws ssm describe-parameters --parameter-filters 'Key=Name,Option=BeginsWith,Values=/proxyloom/' --query 'Parameters[].Name' --profile espoem --region eu-north-1
aws iam list-open-id-connect-providers --profile espoem
```

The first must print `18.7` (otherwise change the version in `infra/cdk/lib/database.ts` to the newest 18.x it lists). The second prints the CDK bootstrap version, or `ParameterNotFound` before step 4. The third lists the secret parameters that step 6 creates. The fourth shows whether the account already has the GitHub OIDC provider (teleward's bootstrap creates it): step 3 reuses it and never changes it.

Check every IAM document the bootstrap creates with IAM Access Analyzer (read-only; the call validates, it creates nothing). Expect no `ERROR` and no `SECURITY_WARNING`:

```sh
AWS_PROFILE=espoem AWS_REGION=eu-north-1 node scripts/aws-bootstrap-oidc.ts --write-documents ./iam-documents > /dev/null
for file in iam-documents/identity-*.json; do
  echo "== ${file}"
  aws accessanalyzer validate-policy --policy-type IDENTITY_POLICY --policy-document "file://${file}" --query 'findings[].[findingType,issueCode]' --output text --profile espoem --region eu-north-1
done
for file in iam-documents/trust-*.json; do
  echo "== ${file}"
  aws accessanalyzer validate-policy --policy-type RESOURCE_POLICY --validate-policy-resource-type AWS::IAM::AssumeRolePolicyDocument --policy-document "file://${file}" --query 'findings[].[findingType,issueCode]' --output text --profile espoem --region eu-north-1
done
```

`iam-documents/` is git-ignored output; delete it afterwards. The identity documents report only `REDUNDANT_RESOURCE` suggestions (an `s3:::proxyloom-*` and its `/*` listed side by side, on purpose); each trust document reports `CONFIRM_AUDIENCE_CLAIM_TYPE`. Then prove what the documents allow and refuse with `aws iam simulate-custom-policy` (read-only; it creates nothing). The script runs 75 cases: a role is created only with the boundary and never over `proxyloom-github-*`; every document refuses teleward resources by name and by `project=teleward` tag; the boundary allows `events:PutEvents` on `event-bus/teleward-*` and no other teleward action; the deploy role cannot assume the lookup, cfn-exec or default-qualifier roles and cannot read the database password; the teardown role deletes only tagged or `proxyloom-*` resources. It exits 1 on the first surprise:

```sh
AWS_PROFILE=espoem AWS_REGION=eu-north-1 node scripts/aws-simulate-policies.ts
```

## 3. Create the IAM state (once, owner)

This reuses the GitHub OIDC provider (created only when missing, never modified or deleted), and creates the permissions boundary `proxyloom-boundary`, the two customer managed policies that step 4 gives the CDK as its CloudFormation execution policy (instead of `AdministratorAccess`), the deploy role and the teardown role. Print the plan first; it changes nothing:

```sh
AWS_PROFILE=espoem AWS_REGION=eu-north-1 node scripts/aws-bootstrap-oidc.ts
```

Read it. Each role trusts one environment of `espoem/proxyloom`, one workflow file and the `main` ref (`sub`, `ref` and `job_workflow_ref`): the deploy role `environment:production` and `deploy.yml@refs/heads/main`, the teardown role `environment:production-teardown` and `teardown.yml@refs/heads/main`. The deploy role may assume only the three CDK bootstrap roles of the project qualifier (`deploy`, `file-publishing`, `image-publishing`). The teardown role may delete only resources tagged `project=proxyloom` or named `proxyloom-*`. Then create them:

```sh
AWS_PROFILE=espoem AWS_REGION=eu-north-1 node scripts/aws-bootstrap-oidc.ts --apply
```

Do not use `--deploy-role-only`: the deploy workflow refuses to start without the teardown armed (step 5).

## 4. Bootstrap the CDK (once, owner)

The account is bootstrapped with this project's qualifier (`pxloom`) and toolkit stack (`proxyloom-toolkit`), so that it shares no role or bucket with teleward's bootstrap (`tlward`) or the account's default, and with the execution policies of step 3, not `AdministratorAccess`. Run it after step 3:

```sh
ACCOUNT="$(aws sts get-caller-identity --query Account --output text --profile espoem)"
pnpm -C infra/cdk exec cdk bootstrap "aws://${ACCOUNT}/eu-north-1" --profile espoem \
  --qualifier pxloom --toolkit-stack-name proxyloom-toolkit \
  --cloudformation-execution-policies "arn:aws:iam::${ACCOUNT}:policy/proxyloom-cdk-execution-infrastructure,arn:aws:iam::${ACCOUNT}:policy/proxyloom-cdk-execution-services"
```

If a deploy later fails with `AccessDenied` in CloudFormation, the execution policy lacks an action the stack needs: add it to `executionPolicies()` in `scripts/aws-oidc-policy.ts` (and the resource type to the table in `infra/cdk/test/execution-policy.spec.ts`, which fails for a type it does not know), rerun step 3 `--apply` (it adds a policy version) and redeploy. Do not widen the policy to `*`.

## 5. Connect GitHub (once, owner)

Do this before the first deploy. The first job of `deploy.yml` (`armed`) refuses to start unless the variable `AWS_TEARDOWN_ROLE_ARN` is set, `teardown.yml` is active on `main` and a run of it succeeded in the last three hours.

```sh
gh variable set AWS_DEPLOY_ROLE_ARN --body "arn:aws:iam::${ACCOUNT}:role/proxyloom-github-deploy"
gh variable set AWS_TEARDOWN_ROLE_ARN --body "arn:aws:iam::${ACCOUNT}:role/proxyloom-github-teardown"
# The NRPZS list page the platform run starts from (the host must be nrpzs.uzis.cz).
gh variable set ACTOR_START_URL --body "<the NRPZS list URL>"
# Optional: a teleward bus that receives a copy of provider.upserted. Leave unset to deploy alone.
# gh variable set TELEWARD_EVENT_BUS_ARN --body "arn:aws:events:eu-north-1:${ACCOUNT}:event-bus/teleward-demo"
# production: the owner approves; main only
echo "{\"reviewers\":[{\"type\":\"User\",\"id\":$(gh api user --jq .id)}],\"deployment_branch_policy\":{\"protected_branches\":false,\"custom_branch_policies\":true}}" | gh api -X PUT repos/espoem/proxyloom/environments/production --input -
# production-teardown: no reviewer (a schedule cannot wait for one); main only. Create it now: GitHub otherwise creates it
# on first use, without any branch policy.
echo '{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}' | gh api -X PUT repos/espoem/proxyloom/environments/production-teardown --input -
for environment in production production-teardown; do
  gh api -X POST "repos/espoem/proxyloom/environments/${environment}/deployment-branch-policies" -f name=main -f type=branch
done
for environment in production production-teardown; do
  gh api "repos/espoem/proxyloom/environments/${environment}/deployment-branch-policies" --jq '.branch_policies[].name'
done
```

The last loop must print `main` twice. Then run the teardown once, so the heartbeat the deploy checks exists (a dry run counts; its `teardown` job must succeed, which proves the environment, the role and its trust). If that run cannot assume the role, suspect the `sub`, `ref` and `job_workflow_ref` conditions; nothing has been created yet. GitHub lists a workflow for dispatch only once its file is on `main`, so this follows the merge of `mvp` into `main`:

```sh
gh workflow run teardown.yml --ref main -f dry_run=true
gh workflow list --all | grep teardown
```

## 6. Create the secrets (once, owner)

CloudFormation cannot create a SecureString, so the deploy only checks the names exist. Nothing below is echoed and the generated values are never printed.

```sh
put() { aws ssm put-parameter --name "/proxyloom/$1" --type SecureString --overwrite --value "$2" --profile espoem --region eu-north-1 >/dev/null; }
put database-password "$(openssl rand -hex 24)"
put ingest-token "$(openssl rand -hex 32)"
# The Apify token (Apify console, Settings, API and integrations; it expires about 2027-02-26). It goes to GitHub, not AWS.
gh secret set APIFY_TOKEN
```

`gh secret set` reads the value from the keyboard. `--overwrite` replaces a value, so rerunning `database-password` after a deploy would not match the running database: create it once. Rotating `ingest-token` needs no redeploy (the service reads it from SSM and caches it for five minutes).

## 7. The budget

The account has the budget `monthly-5usd`. Read its state before a deployment and after a teardown; stop deploying if it has fired:

```sh
aws budgets describe-budget --account-id "${ACCOUNT}" --budget-name monthly-5usd --profile espoem --region eu-north-1
```

## 8. Deploy

From `main` only, choose the lifetime (1 to 4 hours, default 1):

```sh
gh workflow run deploy.yml --ref main -f ttl_hours=1
gh run watch "$(gh run list --workflow deploy.yml --limit 1 --json databaseId --jq '.[0].databaseId')"
```

The first job, `armed`, fails at once unless step 5 is complete. The second waits for the owner's approval of the `production` environment. Then it validates `ttl_hours`, assumes the deploy role, checks the teardown role exists and both SSM parameters exist, builds the Actor bundle and pushes it to Apify (a failing Actor build stops the run before anything is created in AWS), deploys `proxyloom-demo-registry`, builds and pushes the two images tagged with the commit, deploys `proxyloom-demo` (renewing the AWS session before every long phase), runs the migration function, and runs the smoke:

- `GET /health` answers; `POST /ingest` without a token and with a wrong token answers 401;
- a fixture batch with a unique place-of-care id (`SMOKE-<run>`) is accepted (202), its payload is in S3 under `raw/<sha256>.json` byte for byte, the normalizer applies it, and the `provider.upserted` event (version 1) arrives in the probe queue; the dead-letter queue is empty;
- the Actor runs once on the Apify platform on `nrpzs.uzis.cz` only (1 request per second, 20 records) with the deployed ingest URL; the run must end `SUCCEEDED` and `OUTPUT.ingested` must be at least 1. The job summary prints the run's cost.

The last step, `Start the clock`, deploys both stacks once more with no grace, so the stack expires `ttl_hours` after the deployment is complete. The synthetic provider (`SMOKE-...`) stays in the database until the teardown.

## 9. Verify by hand

```sh
OUT() { aws cloudformation describe-stacks --stack-name proxyloom-demo --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text --profile espoem --region eu-north-1; }
curl -fsS "$(OUT IngestUrl)health"
curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$(OUT IngestUrl)ingest"
aws cloudformation describe-stacks --stack-name proxyloom-demo --query 'Stacks[0].Tags' --profile espoem --region eu-north-1
```

The second call must print 401 (no token). The tags show `expires-at`. The database has no address that can be reached from outside the VPC.

## 10. What it cost

A cost appears about a day after it is incurred:

```sh
aws ce get-cost-and-usage --time-period Start=2026-12-01,End=2026-12-08 --granularity DAILY --metrics UnblendedCost \
  --filter '{"Tags":{"Key":"project","Values":["proxyloom"]}}' --group-by Type=DIMENSION,Key=SERVICE \
  --profile espoem --region eu-north-1
```

Compare it with the table above. Verify the unit prices again from the public price list:

```sh
for offer in AmazonRDS AmazonVPC AWSLambda AmazonS3 AmazonECR AmazonCloudWatch AWSQueueService; do
  curl -sS "https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/${offer}/current/eu-north-1/index.json" | head -c 300
done
```

## 11. Tear down

The hourly workflow (`teardown.yml`, at minute 17 of every hour, UTC) removes every stack whose `expires-at` has passed, or that is older than 8 hours, and retries every stack stuck in `DELETE_FAILED`. It skips a stack a deploy is still building and does nothing while a run of `deploy.yml` is in progress or queued. The order inside a run: snapshot the database; delete the stack; if the delete ends in `DELETE_FAILED` (the network interfaces of the VPC Lambda functions can keep a security group for several minutes), sweep the tagged security groups and log groups, wait, and delete again, up to three times; sweep once more. Leftovers are found by tag (`project=proxyloom`, `stage=<stage>`) and by the `/proxyloom/` log group prefix, so they are found when the stack is already gone. To remove one now, or to look first:

```sh
gh workflow run teardown.yml --ref main -f stack=proxyloom-demo -f dry_run=true
gh workflow run teardown.yml --ref main -f stack=proxyloom-demo
```

The same from a terminal with the owner's session:

```sh
AWS_PROFILE=espoem AWS_REGION=eu-north-1 node scripts/aws-teardown.ts --stack proxyloom-demo --stack proxyloom-demo-registry --dry-run
AWS_PROFILE=espoem AWS_REGION=eu-north-1 node scripts/aws-teardown.ts --stack proxyloom-demo --stack proxyloom-demo-registry
```

It prints one line per step and a JSON report per stack. A dry run exits 0. A real run exits 1 if anything remains or a step failed, and is safe to run again.

### If the teardown fails

1. Read the last lines of the run. A message starting `Timed out waiting for` names the step; rerun, it resumes.
2. `DELETE_FAILED`: list why, fix it, rerun.

   ```sh
   aws cloudformation describe-stack-events --stack-name proxyloom-demo --query "StackEvents[?ResourceStatus=='DELETE_FAILED'].[LogicalResourceId,ResourceStatusReason]" --output text --profile espoem --region eu-north-1
   ```

3. Leftovers after a successful delete (`leftoversRemaining`): rerun. If they stay, list them by tag and delete them by hand:

   ```sh
   aws ec2 describe-security-groups --filters Name=tag:project,Values=proxyloom --query 'SecurityGroups[].[GroupId,GroupName]' --output text --profile espoem --region eu-north-1
   ```

   Do not touch resources of teleward.

4. The snapshot step failed: the stack is kept on purpose (nothing is deleted without a snapshot). Check `aws rds describe-db-snapshots --db-snapshot-identifier <id>`.
5. Last resort, to stop the bill: delete the stack in the console, then the RDS instance by hand, and check the cost report (step 10) the next day.

A kept snapshot is named `proxyloom-demo-<expiry>`. Delete it when it is no longer wanted:

```sh
aws rds describe-db-snapshots --snapshot-type manual --query 'DBSnapshots[?starts_with(DBSnapshotIdentifier, `proxyloom-`)].[DBSnapshotIdentifier,Status,AllocatedStorage]' --output text --profile espoem --region eu-north-1
aws rds delete-db-snapshot --db-snapshot-identifier <id> --profile espoem --region eu-north-1
```

## What was checked locally, and what only a deploy can check

Run from the repository root (CDK context is fake; nothing calls AWS):

```sh
pnpm -C infra/cdk exec cdk synth '*' --quiet --no-version-reporting --no-notices -c imageTag=0123456789abcdef0123456789abcdef01234567 -c ttlHours=1
FLOCI_ENDPOINT=http://localhost:4566 scripts/aws-teardown-floci.sh
docker build -f apps/normalizer/Dockerfile -t proxyloom-normalizer:ci . && scripts/image-layout-check.sh proxyloom-normalizer:ci
scripts/actor-platform-bundle.sh
```

(With Podman, set `CONTAINER_ENGINE=podman` for the image script and use `podman build`.) Only a real deployment can show: that the Function URL, with no AWS authentication, is invoked by the public internet (the resource policy CDK writes), that Lambda Web Adapter hands `X-Forwarded-For` through so that `TRUSTED_PROXY_HOPS=1` takes the caller's address, that the interface endpoints resolve from the isolated subnet and RDS accepts the `verify-full` connection with the pinned CA bundle, how long the security groups stay held by the network interfaces after the functions are deleted (the retry pause is 240 s), that the Apify build accepts the platform bundle (including `vendor/` renamed to `node_modules` inside the image) and that the secret input `ingestToken` reaches the Actor decrypted, and what the platform run costs. Each has a smoke step or a check above; none has run yet.
