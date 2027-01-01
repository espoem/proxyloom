/**
 * Public TypeScript contracts and JSON Schemas for proxyloom.
 *
 * Types and schemas only — consumers bring their own JSON Schema validator.
 */

export type {
	AccuracyEvaluatedData,
	AccuracyEvaluatedEvent,
	Freshness,
	GroundTruthFile,
	SourceMetrics,
} from './accuracy.evaluated.v1.js';
export type { CrawlFinishedData } from './crawl.finished.data.v1.js';
export type { CrawlFinishedEvent } from './crawl.finished.v1.js';
export type { EmaAcknowledgement, MedicineRecord } from './medicine.record.v1.js';
export type { MedicineUpsertedData } from './medicine.upserted.data.v1.js';
export type { MedicineUpsertedEvent } from './medicine.upserted.v1.js';
import type { ProviderAddress, ProviderRecord } from './provider.record.v1.js';
import type { ProviderUpsertedData } from './provider.upserted.data.v1.js';

export type { GeoPoint, ProviderAddress, ProviderContacts, ProviderRecord } from './provider.record.v1.js';
export type { NrpzsAcknowledgement, ProviderUpsertedData, SourceAttribution } from './provider.upserted.data.v1.js';

// json-schema-to-typescript v18 inlines primitive property titles instead of emitting standalone aliases;
// re-export them from the generated interfaces to keep the public contract API stable.
export type Ico = ProviderRecord['ico'];
export type PlaceOfCareId = ProviderRecord['place_of_care_id'];
export type PostalCode = ProviderAddress['postal_code'];
export type ContentHash = ProviderUpsertedData['content_hash'];
export type NaturalKey = ProviderUpsertedData['natural_key'];
export type { ProviderUpsertedEvent } from './provider.upserted.v1.js';
export {
	accuracyEvaluatedDataV1Schema,
	accuracyEvaluatedV1Schema,
	crawlFinishedDataV1Schema,
	crawlFinishedV1Schema,
	type JsonSchema,
	medicineRecordV1Schema,
	medicineUpsertedDataV1Schema,
	medicineUpsertedV1Schema,
	providerRecordV1Schema,
	providerUpsertedDataV1Schema,
	providerUpsertedV1Schema,
	schemas,
} from './schemas.js';

export const ACCURACY_EVALUATED_V1_TYPE = 'cz.espoem.proxyloom.accuracy.evaluated.v1' as const;

export const ACCURACY_EVALUATED_V1_DATASCHEMA_TEMPLATE =
	'https://raw.githubusercontent.com/espoem/proxyloom/contracts-v{version}/packages/contracts/schema/accuracy.evaluated.v1.json' as const;

export const CRAWL_FINISHED_V1_TYPE = 'cz.espoem.proxyloom.crawl.finished.v1' as const;

export const CRAWL_FINISHED_V1_DATASCHEMA_TEMPLATE =
	'https://raw.githubusercontent.com/espoem/proxyloom/contracts-v{version}/packages/contracts/schema/crawl.finished.v1.json' as const;

export const PROVIDER_UPSERTED_V1_TYPE = 'cz.espoem.proxyloom.provider.upserted.v1' as const;

export const PROVIDER_UPSERTED_V1_DATASCHEMA_TEMPLATE =
	'https://raw.githubusercontent.com/espoem/proxyloom/contracts-v{version}/packages/contracts/schema/provider.upserted.v1.json' as const;

export const MEDICINE_UPSERTED_V1_TYPE = 'cz.espoem.proxyloom.medicine.upserted.v1' as const;

export const MEDICINE_UPSERTED_V1_DATASCHEMA_TEMPLATE =
	'https://raw.githubusercontent.com/espoem/proxyloom/contracts-v{version}/packages/contracts/schema/medicine.upserted.v1.json' as const;

function assertReleaseVersion(version: string): void {
	// Same rule as the Python helpers: a bare release version, never 'v0.1.0' or 'latest'.
	if (!/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(version)) {
		throw new RangeError(`contracts version must be MAJOR.MINOR.PATCH, got '${version}'`);
	}
}

/**
 * Build the immutable tag-pinned dataschema URL for accuracy.evaluated v1. It exists from contracts 0.2.0 on.
 */
export function accuracyEvaluatedDataschema(version: string): string {
	assertReleaseVersion(version);
	return ACCURACY_EVALUATED_V1_DATASCHEMA_TEMPLATE.replace('{version}', version);
}

/**
 * The same for crawl.finished v1. It exists from contracts 0.2.0 on.
 */
export function crawlFinishedDataschema(version: string): string {
	assertReleaseVersion(version);
	return CRAWL_FINISHED_V1_DATASCHEMA_TEMPLATE.replace('{version}', version);
}

/**
 * Build the immutable tag-pinned dataschema URL for a published contracts release version.
 */
export function providerUpsertedDataschema(version: string): string {
	assertReleaseVersion(version);
	return PROVIDER_UPSERTED_V1_DATASCHEMA_TEMPLATE.replace('{version}', version);
}

/**
 * The same for medicine.upserted v1. It exists from contracts 0.2.0 on.
 */
export function medicineUpsertedDataschema(version: string): string {
	assertReleaseVersion(version);
	return MEDICINE_UPSERTED_V1_DATASCHEMA_TEMPLATE.replace('{version}', version);
}
