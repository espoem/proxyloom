// The decisions of the post-deploy smoke (aws-smoke.ts, .github/workflows/deploy.yml): what a stack's outputs must hold,
// the batch the smoke posts, and how to recognize its `provider.upserted` event. No AWS client here, so each rule has a test.
import * as z from 'zod/mini';

const Https = z.url({ protocol: /^https$/ });
const HOST_ONLY = /^https:\/\/[a-z0-9.-]+\/?$/;

/** The outputs of the `proxyloom-<stage>` stack the smoke reads. Anything missing or malformed fails the smoke. */
export const StackOutputs = z.object({
	IngestUrl: z.pipe(Https, z.string().check(z.regex(HOST_ONLY))),
	RawBucketName: z.string().check(z.regex(/^proxyloom-[a-z0-9-]{1,50}$/)),
	EventBusName: z.string().check(z.regex(/^proxyloom-[a-z0-9]+$/)),
	MigrateFunctionName: z.string().check(z.regex(/^proxyloom-[a-z0-9]+-migrate$/)),
	/** Receives a copy of every `provider.upserted` event, so the smoke can see the normalizer's result. */
	UpsertedProbeQueueUrl: Https,
	DeadLetterQueueUrl: Https,
	/** `/proxyloom/proxyloom-demo/normalizer`: one line per record applied; read only to explain a failed smoke. */
	NormalizerLogGroup: z.string().check(z.regex(/^\/proxyloom\/proxyloom-[a-z][a-z0-9]*\/normalizer$/)),
});
export type StackOutputs = z.infer<typeof StackOutputs>;

/** The CDK stack filters the forward to teleward on this prefix (infra/cdk/lib/proxyloom-stack.ts). */
export const SMOKE_NAME_PREFIX = 'proxyloom-smoke';
export const SMOKE_ICO = '27082512';
const PLACE_PREFIX = 'SMOKE-';

/** `SMOKE-` and the run id: unique per run, so a rerun creates version 1 of a new key and its event must arrive. */
export const placeOfCareId = (runId: string): string => {
	if (!/^[0-9a-f]{12}$/.test(runId)) throw new Error('The run id must be 12 lower-case hex digits');
	return `${PLACE_PREFIX}${runId}`;
};

export const naturalKeyOf = (runId: string): string => `nrpzs:${SMOKE_ICO}:${placeOfCareId(runId)}`;

/** One valid `provider.record.v1` in the shape the Actor's sink posts. Its name says what it is, in case anyone finds it. */
export function smokeBatch(now: Date, runId: string): string {
	return JSON.stringify({
		crawled_at: now.toISOString(),
		sequence_start: 0,
		records: [
			{
				ico: SMOKE_ICO,
				place_of_care_id: placeOfCareId(runId),
				name: `${SMOKE_NAME_PREFIX}: synthetic record of the deploy smoke`,
				provider_type: 'nemocnice',
				specialties: ['interní'],
				address: { region: 'Hlavní město Praha', district: 'Praha', municipality: 'Praha', postal_code: '15000' },
			},
		],
	});
}

const Upserted = z.object({
	type: z.literal('cz.espoem.proxyloom.provider.upserted.v1'),
	data: z.object({ natural_key: z.string(), version: z.number() }),
});

/** Whether a probe-queue message body is the `provider.upserted` event of this run's record, as its first version. */
export function isUpsertedEventOf(body: string, runId: string): boolean {
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return false;
	}
	const result = z.safeParse(Upserted, parsed);
	return result.success && result.data.data.natural_key === naturalKeyOf(runId) && result.data.data.version === 1;
}

/** The ingest answer the smoke accepts: one record taken and the content-addressed key of the stored payload. */
export const IngestAnswer = z.object({
	accepted: z.literal(1),
	s3_key: z.string().check(z.regex(/^raw\/[0-9a-f]{64}\.json$/)),
});

/** The first 12 hex digits of a UUID without dashes, for the run id. */
export const runIdOf = (uuid: string): string => uuid.replaceAll('-', '').slice(0, 12);
