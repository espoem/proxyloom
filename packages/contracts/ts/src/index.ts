/**
 * Public TypeScript contracts and JSON Schemas for proxyloom.
 *
 * Types and schemas only — consumers bring their own JSON Schema validator.
 */

export type {
	GeoPoint,
	Ico,
	PlaceOfCareId,
	PostalCode,
	ProviderAddress,
	ProviderContacts,
	ProviderRecord,
} from './provider.record.v1.js';
export type { ContentHash, NaturalKey, ProviderUpsertedData, SourceAttribution } from './provider.upserted.data.v1.js';
export type { ProviderUpsertedEvent } from './provider.upserted.v1.js';
export {
	type JsonSchema,
	providerRecordV1Schema,
	providerUpsertedDataV1Schema,
	providerUpsertedV1Schema,
	schemas,
} from './schemas.js';

export const PROVIDER_UPSERTED_V1_TYPE = 'cz.espoem.proxyloom.provider.upserted.v1' as const;

export const PROVIDER_UPSERTED_V1_DATASCHEMA_TEMPLATE =
	'https://raw.githubusercontent.com/espoem/proxyloom/contracts-v{version}/packages/contracts/schema/provider.upserted.v1.json' as const;

/**
 * Build the immutable tag-pinned dataschema URL for a published contracts release version.
 */
export function providerUpsertedDataschema(version: string): string {
	// Same rule as the Python helper: a bare release version, never 'v0.1.0' or 'latest'.
	if (!/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(version)) {
		throw new RangeError(`contracts version must be MAJOR.MINOR.PATCH, got '${version}'`);
	}
	return PROVIDER_UPSERTED_V1_DATASCHEMA_TEMPLATE.replace('{version}', version);
}
