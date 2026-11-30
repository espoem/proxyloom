import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'cheerio';
import { describe, expect, it } from 'vitest';
import { EMA_ACKNOWLEDGEMENT, EMA_SOURCE, extractMedicineCandidate } from './ema.js';
import { createMedicineValidator } from './record-validator.js';

const SITE = join(import.meta.dirname, '..', 'fixtures', 'ema', 'en', 'medicines', 'human', 'EPAR');
const URL_BASE = 'http://localhost:8080/en/medicines/human/EPAR';

function page(slug: string) {
	return load(readFileSync(join(SITE, slug, 'index.html'), 'utf8'));
}

describe('extractMedicineCandidate', () => {
	it('reads a full EPAR page into the medicine.record.v1 shape, with the EMA notice', () => {
		expect(extractMedicineCandidate(page('ozempic'), `${URL_BASE}/ozempic/`)).toEqual({
			product_number: 'EMEA/H/C/004174',
			name: 'Ozempic',
			active_substance: 'semaglutide',
			therapeutic_areas: ['Diabetes Mellitus, Type 2'],
			atc_code: 'A10BJ06',
			authorisation_status: 'authorised',
			authorised_on: '2018-02-08',
			marketing_authorisation_holder: 'Novo Nordisk A/S',
			epar_url: `${URL_BASE}/ozempic/`,
			acknowledgement: {
				source: 'ema',
				licence: 'EMA legal notice',
				notice_url: 'https://www.ema.europa.eu/en/about-us/legal-notice',
				credited_to: 'European Medicines Agency',
			},
		});
	});

	it('omits the optional fields a page does not show, rather than sending null', () => {
		const candidate = extractMedicineCandidate(page('example-all-zero'), `${URL_BASE}/example-all-zero/`);
		expect(candidate).not.toHaveProperty('atc_code');
		expect(candidate).not.toHaveProperty('authorised_on');
		expect(candidate['therapeutic_areas']).toEqual([]);
	});

	it('does not drop a malformed value: the validator is the one place that rejects', () => {
		const validate = createMedicineValidator();
		const zero = extractMedicineCandidate(page('example-all-zero'), `${URL_BASE}/example-all-zero/`);
		expect(zero['product_number']).toBe('EMEA/H/C/000000');
		expect(validate(zero)).toMatchObject({ valid: false });
		const pending = extractMedicineCandidate(page('example-pending'), `${URL_BASE}/example-pending/`);
		expect(pending['authorisation_status']).toBe('pending');
		expect(validate(pending)).toMatchObject({ valid: false, issues: [{ path: '/authorisation_status' }] });
	});

	it('gives every valid fixture page a record the contract accepts', () => {
		const validate = createMedicineValidator();
		for (const slug of ['ozempic', 'keytruda', 'comirnaty', 'wegovy', 'humira']) {
			expect(validate(extractMedicineCandidate(page(slug), `${URL_BASE}/${slug}/`))).toMatchObject({ valid: true });
		}
	});

	it('hands every record its own copy of the notice, which cannot be changed', () => {
		const candidate = extractMedicineCandidate(page('ozempic'), `${URL_BASE}/ozempic/`);
		(candidate['acknowledgement'] as Record<string, string>)['credited_to'] = 'Someone Else';
		expect(EMA_ACKNOWLEDGEMENT.credited_to).toBe('European Medicines Agency');
		expect(Object.isFrozen(EMA_ACKNOWLEDGEMENT)).toBe(true);
	});

	it('reads 50k characters of hostile page text in under 200 ms', () => {
		const filler = '  \n'.repeat(50_000 / 3);
		const $ = load(
			`<article data-product-number="EMEA/H/C/004174${filler}"><h1 data-field="name">${filler}</h1>` +
				`<ul data-field="therapeutic-areas"><li>${filler}</li></ul><dd data-field="status">${filler}</dd></article>`,
		);
		const started = performance.now();
		extractMedicineCandidate($, `${URL_BASE}/x/`);
		expect(performance.now() - started).toBeLessThan(200);
	});
});

describe('EMA_SOURCE', () => {
	it('names the contract and the links of the fixture list pages', () => {
		const list = load(readFileSync(join(SITE, 'index.html'), 'utf8'));
		expect(EMA_SOURCE.contract).toBe('medicine.record.v1');
		expect(list(EMA_SOURCE.detailLinkSelector).length).toBe(3);
		expect(list(EMA_SOURCE.listLinkSelector).length).toBe(1);
		const second = load(readFileSync(join(SITE, 'page-2', 'index.html'), 'utf8'));
		expect(second(EMA_SOURCE.detailLinkSelector).length).toBe(4);
		expect(second(EMA_SOURCE.listLinkSelector).attr('href')).toBe('/en/internal/export/');
	});
});
