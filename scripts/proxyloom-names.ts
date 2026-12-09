// The names the scripts, the CDK app and the workflows agree on, in one place. The workflow copies of the stack-name
// pattern cannot import this file: `aws-workflows.spec.ts` compares them with it.

/** The `detail-type` of the event the normalizer publishes (contract provider.upserted.v1). */
export const PROVIDER_UPSERTED_TYPE = 'cz.espoem.proxyloom.provider.upserted.v1';

/** The name prefix of the synthetic provider the deploy smoke posts; the forward to teleward filters it out. */
export const SMOKE_NAME_PREFIX = 'proxyloom-smoke';

/** `toolkit` would name a stack like the CDK bootstrap stack `proxyloom-toolkit`, which no script may touch. */
const STAGE_SOURCE = '(?!toolkit(?:-registry)?$)[a-z][a-z0-9]{0,11}';

/** A stage: the part of `proxyloom-<stage>` a deployment is named by. */
export const STAGE = new RegExp(`^${STAGE_SOURCE.replace('(?:-registry)?', '')}$`);

/** An application stack. */
export const APP_STACK_NAME = new RegExp(`^proxyloom-${STAGE_SOURCE.replace('(?:-registry)?', '')}$`);

/** An application stack or its registry stack, which the teardown also removes. */
export const STACK_NAME = new RegExp(`^proxyloom-${STAGE_SOURCE}(?:-registry)?$`);

/** The pattern as the workflows spell it in bash (POSIX ERE without the toolkit lookahead, which they test separately). */
export const STACK_NAME_BASH = '^proxyloom-[a-z][a-z0-9]{0,11}(-registry)?$';

/** The Function URL of the ingest Lambda: the only host that may receive the ingest token (https, this region). */
export const INGEST_FUNCTION_URL = /^https:\/\/[a-z0-9]+\.lambda-url\.eu-north-1\.on\.aws\/?$/;

/** The same pattern as the `deploy` job writes it in bash. */
export const INGEST_FUNCTION_URL_BASH = '^https://[a-z0-9]+\\.lambda-url\\.eu-north-1\\.on\\.aws/?$';
