import { readFileSync } from 'node:fs';

import {
	PROVIDER_UPSERTED_V1_TYPE,
	providerRecordV1Schema,
	providerUpsertedDataV1Schema,
	providerUpsertedDataschema,
	providerUpsertedV1Schema,
	schemas,
	type ProviderUpsertedEvent,
} from './index.js';

describe('@espoem/proxyloom-contracts', () => {
	it('exports draft 2020-12 JSON Schemas matching the packaged schema files', () => {
		const packaged = JSON.parse(
			readFileSync(new URL('../schema/provider.upserted.v1.json', import.meta.url), 'utf8'),
		) as Record<string, unknown>;

		expect(providerUpsertedV1Schema['$schema']).toBe('https://json-schema.org/draft/2020-12/schema');
		expect(providerUpsertedV1Schema).toEqual(packaged);
		expect(schemas['provider.record.v1']).toBe(providerRecordV1Schema);
		expect(schemas['provider.upserted.data.v1']).toBe(providerUpsertedDataV1Schema);
		expect(schemas['provider.upserted.v1']).toBe(providerUpsertedV1Schema);
	});

	it('types a realistic provider.upserted v1 CloudEvent and builds its dataschema URL', () => {
		const event: ProviderUpsertedEvent = {
			specversion: '1.0',
			id: 'evt-nrpzs-00064165-1000012345-v1',
			source: 'urn:proxyloom:normalizer',
			type: PROVIDER_UPSERTED_V1_TYPE,
			time: '2026-11-28T12:00:00Z',
			datacontenttype: 'application/json',
			dataschema: providerUpsertedDataschema('0.1.0'),
			data: {
				natural_key: 'nrpzs:00064165:1000012345',
				version: 1,
				content_hash: `sha256:${'a'.repeat(64)}`,
				provider: {
					ico: '00064165',
					place_of_care_id: '1000012345',
					name: 'Všeobecná fakultní nemocnice v Praze',
					provider_type: 'Fakultní nemocnice',
					specialties: ['vnitřní lékařství', 'kardiologie'],
					address: {
						region: 'Hlavní město Praha',
						district: 'Hlavní město Praha',
						municipality: 'Praha',
						postal_code: '12808',
						country_code: 'CZ',
					},
				},
				attribution: {
					source_name: 'NRPZS (ÚZIS ČR)',
					licence: 'CC BY 4.0',
					retrieved_at: '2026-11-28T11:55:00Z',
				},
			},
		};

		expect(event.type).toBe('cz.espoem.proxyloom.provider.upserted.v1');
		expect(event.dataschema).toBe(
			'https://raw.githubusercontent.com/espoem/proxyloom/contracts-v0.1.0/packages/contracts/schema/provider.upserted.v1.json',
		);
	});
});

describe('providerUpsertedDataschema', () => {
	it('rejects anything but a bare release version, as the Python helper does', () => {
		expect(() => providerUpsertedDataschema('v0.1.0')).toThrow(RangeError);
		expect(() => providerUpsertedDataschema('latest')).toThrow(RangeError);
		expect(providerUpsertedDataschema('0.1.0')).toContain('/contracts-v0.1.0/');
	});

	it('rejects leading-zero version components', () => {
		expect(() => providerUpsertedDataschema('01.2.3')).toThrow(RangeError);
	});
});
