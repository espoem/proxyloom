import { readFileSync } from 'node:fs';

import {
	ACCURACY_EVALUATED_V1_TYPE,
	CRAWL_FINISHED_V1_TYPE,
	crawlFinishedDataschema,
	crawlFinishedDataV1Schema,
	crawlFinishedV1Schema,
	accuracyEvaluatedDataschema,
	accuracyEvaluatedDataV1Schema,
	accuracyEvaluatedV1Schema,
	MEDICINE_UPSERTED_V1_TYPE,
	medicineRecordV1Schema,
	medicineUpsertedDataV1Schema,
	medicineUpsertedDataschema,
	medicineUpsertedV1Schema,
	PROVIDER_UPSERTED_V1_TYPE,
	providerRecordV1Schema,
	providerUpsertedDataV1Schema,
	providerUpsertedDataschema,
	providerUpsertedV1Schema,
	schemas,
	type MedicineUpsertedEvent,
	type ProviderUpsertedEvent,
} from './index.js';

describe('@espoem/proxyloom-contracts', () => {
	it('exports the accuracy.evaluated schemas and its tag-pinned dataschema helper', () => {
		for (const [stem, schema] of [
			['accuracy.evaluated.data.v1', accuracyEvaluatedDataV1Schema],
			['accuracy.evaluated.v1', accuracyEvaluatedV1Schema],
		] as const) {
			const packaged = JSON.parse(readFileSync(new URL(`../schema/${stem}.json`, import.meta.url), 'utf8')) as unknown;
			expect(schema).toEqual(packaged);
			expect(schemas[stem]).toBe(schema);
		}
		expect(ACCURACY_EVALUATED_V1_TYPE).toBe('cz.espoem.proxyloom.accuracy.evaluated.v1');
		expect(accuracyEvaluatedDataschema('0.2.0')).toContain('/contracts-v0.2.0/');
		expect(() => accuracyEvaluatedDataschema('latest')).toThrow(RangeError);
	});

	it('exports the crawl.finished schemas and its tag-pinned dataschema helper', () => {
		for (const [stem, schema] of [
			['crawl.finished.data.v1', crawlFinishedDataV1Schema],
			['crawl.finished.v1', crawlFinishedV1Schema],
		] as const) {
			const packaged = JSON.parse(readFileSync(new URL(`../schema/${stem}.json`, import.meta.url), 'utf8')) as unknown;
			expect(schema).toEqual(packaged);
			expect(schemas[stem]).toBe(schema);
		}
		expect(CRAWL_FINISHED_V1_TYPE).toBe('cz.espoem.proxyloom.crawl.finished.v1');
		expect(crawlFinishedDataschema('0.2.0')).toContain('/contracts-v0.2.0/');
		expect(() => crawlFinishedDataschema('v0.2.0')).toThrow(RangeError);
	});

	it('exports draft 2020-12 JSON Schemas matching the packaged and canonical schema files', () => {
		const packaged = JSON.parse(
			readFileSync(new URL('../schema/provider.upserted.v1.json', import.meta.url), 'utf8'),
		) as Record<string, unknown>;

		expect(providerUpsertedV1Schema['$schema']).toBe('https://json-schema.org/draft/2020-12/schema');
		expect(providerUpsertedV1Schema).toEqual(packaged);
		for (const stem of Object.keys(schemas)) {
			const canonical = readFileSync(new URL(`../../schema/${stem}.json`, import.meta.url), 'utf8');
			const tsCopy = readFileSync(new URL(`../schema/${stem}.json`, import.meta.url), 'utf8');
			expect(tsCopy).toBe(canonical);
		}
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

describe('medicine contracts (EMA)', () => {
	it('exports the three medicine schemas, equal to the packaged files', () => {
		for (const [stem, schema] of [
			['medicine.record.v1', medicineRecordV1Schema],
			['medicine.upserted.data.v1', medicineUpsertedDataV1Schema],
			['medicine.upserted.v1', medicineUpsertedV1Schema],
		] as const) {
			const packaged = JSON.parse(readFileSync(new URL(`../schema/${stem}.json`, import.meta.url), 'utf8')) as unknown;
			expect(schema).toEqual(packaged);
			expect(schemas[stem]).toBe(schema);
		}
	});

	it('types a realistic medicine.upserted v1 CloudEvent and builds its dataschema URL', () => {
		const event: MedicineUpsertedEvent = {
			specversion: '1.0',
			id: 'ema:EMEA/H/C/004174:1',
			source: 'https://proxyloom/normalizer',
			type: MEDICINE_UPSERTED_V1_TYPE,
			time: '2026-11-30T09:00:00Z',
			datacontenttype: 'application/json',
			dataschema: medicineUpsertedDataschema('0.2.0'),
			data: {
				natural_key: 'ema:EMEA/H/C/004174',
				version: 1,
				content_hash: `sha256:${'a'.repeat(64)}`,
				medicine: {
					product_number: 'EMEA/H/C/004174',
					name: 'Ozempic',
					active_substance: 'semaglutide',
					authorisation_status: 'authorised',
					marketing_authorisation_holder: 'Novo Nordisk A/S',
					epar_url: 'https://www.ema.europa.eu/en/medicines/human/EPAR/ozempic',
					acknowledgement: {
						source: 'ema',
						licence: 'EMA legal notice',
						notice_url: 'https://www.ema.europa.eu/en/about-us/legal-notice',
						credited_to: 'European Medicines Agency',
					},
				},
				retrieved_at: '2026-11-30T08:55:00Z',
			},
		};
		expect(event.dataschema).toBe(
			'https://raw.githubusercontent.com/espoem/proxyloom/contracts-v0.2.0/packages/contracts/schema/medicine.upserted.v1.json',
		);
	});

	it('rejects anything but a bare release version, like the provider helper', () => {
		expect(() => medicineUpsertedDataschema('v0.2.0')).toThrow(RangeError);
		expect(() => medicineUpsertedDataschema('01.2.3')).toThrow(RangeError);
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
