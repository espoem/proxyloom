import { describe, expect, it } from 'vitest';
import {
	IngestAnswer,
	StackOutputs,
	isUpsertedEventOf,
	naturalKeyOf,
	placeOfCareId,
	runIdOf,
	smokeBatch,
} from './aws-smoke-core.ts';
import * as z from 'zod/mini';

const RUN = 'abcdef012345';
const outputs = {
	IngestUrl: 'https://abc123.lambda-url.eu-north-1.on.aws/',
	RawBucketName: 'proxyloom-demo-raw-111111111111',
	EventBusName: 'proxyloom-demo',
	MigrateFunctionName: 'proxyloom-demo-migrate',
	UpsertedProbeQueueUrl: 'https://sqs.eu-north-1.amazonaws.com/111111111111/proxyloom-demo-upserted-probe',
	DeadLetterQueueUrl: 'https://sqs.eu-north-1.amazonaws.com/111111111111/proxyloom-demo-dlq',
	NormalizerLogGroup: '/proxyloom/proxyloom-demo/normalizer',
};

describe('StackOutputs', () => {
	it('accepts the outputs of a deployed stack', () => expect(z.safeParse(StackOutputs, outputs).success).toBe(true));

	it.each([
		['a missing output', { ...outputs, IngestUrl: undefined }],
		['an http ingest URL', { ...outputs, IngestUrl: 'http://abc.lambda-url.eu-north-1.on.aws/' }],
		['an ingest URL with a path', { ...outputs, IngestUrl: 'https://abc.lambda-url.eu-north-1.on.aws/ingest' }],
		['an ingest URL with userinfo', { ...outputs, IngestUrl: 'https://user:pw@abc.lambda-url.eu-north-1.on.aws/' }],
		['a bucket of another project', { ...outputs, RawBucketName: 'teleward-demo-assets' }],
		['a bucket with a newline', { ...outputs, RawBucketName: 'proxyloom-demo-raw\n' }],
		['a bus of another project', { ...outputs, EventBusName: 'teleward-demo' }],
		['a function that is not the migration', { ...outputs, MigrateFunctionName: 'proxyloom-demo-ingest' }],
		['a log group of another project', { ...outputs, NormalizerLogGroup: '/teleward/teleward-demo/normalizer' }],
		[
			'a log group with a trailing newline',
			{ ...outputs, NormalizerLogGroup: '/proxyloom/proxyloom-demo/normalizer\n' },
		],
	])('rejects %s', (_name, value) => expect(z.safeParse(StackOutputs, value).success).toBe(false));
});

describe('the smoke batch', () => {
	it('is one record with a place id that is unique per run', () => {
		const batch = JSON.parse(smokeBatch(new Date('2026-12-04T10:00:00Z'), RUN)) as {
			crawled_at: string;
			records: { place_of_care_id: string }[];
		};
		expect(batch.crawled_at).toBe('2026-12-04T10:00:00.000Z');
		expect(batch.records).toHaveLength(1);
		expect(batch.records[0]?.place_of_care_id).toBe(`SMOKE-${RUN}`);
		expect(placeOfCareId('000000000000')).not.toBe(placeOfCareId(RUN));
	});

	it.each(['', 'ABCDEF012345', 'abcdef01234', 'abcdef0123456', 'abcdef01234g', `${RUN}\n`])(
		'refuses the run id %j',
		(runId) => expect(() => placeOfCareId(runId)).toThrow('12 lower-case hex'),
	);

	it('derives the run id from a UUID', () =>
		expect(runIdOf('0f8fad5b-d9cb-469f-a165-70867728950e')).toBe('0f8fad5bd9cb'));
});

describe('isUpsertedEventOf', () => {
	const event = (overrides: object = {}) =>
		JSON.stringify({
			type: 'cz.espoem.proxyloom.provider.upserted.v1',
			data: { natural_key: naturalKeyOf(RUN), version: 1 },
			...overrides,
		});

	it('recognizes the first version of this run record', () => expect(isUpsertedEventOf(event(), RUN)).toBe(true));

	it.each([
		['another run', event({ data: { natural_key: naturalKeyOf('000000000000'), version: 1 } })],
		['a later version', event({ data: { natural_key: naturalKeyOf(RUN), version: 2 } })],
		['another type', event({ type: 'cz.espoem.proxyloom.medicine.upserted.v1' })],
		['text that is not JSON', 'not json'],
		['an array', '[]'],
		['null', 'null'],
		['an empty body', ''],
	])('does not take %s', (_name, body) => expect(isUpsertedEventOf(body, RUN)).toBe(false));
});

describe('IngestAnswer', () => {
	const key = `raw/${'a'.repeat(64)}.json`;

	it('takes one accepted record and a content-addressed key', () =>
		expect(z.safeParse(IngestAnswer, { accepted: 1, s3_key: key }).success).toBe(true));

	it.each([
		{ accepted: 2, s3_key: key },
		{ accepted: 1, s3_key: 'raw/../x.json' },
		{ accepted: 1, s3_key: `${key}\n` },
		{ accepted: 1, s3_key: `raw/${'A'.repeat(64)}.json` },
		{ accepted: 1 },
	])('rejects %j', (value) => expect(z.safeParse(IngestAnswer, value).success).toBe(false));
});
