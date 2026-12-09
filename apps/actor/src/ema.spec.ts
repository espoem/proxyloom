import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'cheerio';
import { describe, expect, it } from 'vitest';
import { EMA_ACKNOWLEDGEMENT, EMA_SOURCE, extractMedicineCandidate } from './ema.js';
import { createMedicineValidator } from './record-validator.js';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures');
const SITE = join(FIXTURES, 'ema', 'en', 'medicines', 'human', 'EPAR');
const LIVE = join(FIXTURES, 'live-2026-12-09');
const URL_BASE = 'http://localhost:8080/en/medicines/human/EPAR';
const LIVE_BASE = 'https://www.ema.europa.eu/en/medicines/human/EPAR';

function page(slug: string) {
	return load(readFileSync(join(SITE, slug, 'index.html'), 'utf8'));
}

function live(slug: string) {
	return load(readFileSync(join(LIVE, `ema-epar-${slug}.html`), 'utf8'));
}

const NOTICE = {
	source: 'ema',
	licence: 'EMA legal notice',
	notice_url: 'https://www.ema.europa.eu/en/about-us/legal-notice',
	credited_to: 'European Medicines Agency',
};

// Pages captured from https://www.ema.europa.eu on 2026-12-09 (see fixtures/live-2026-12-09/README.md).
describe('extractMedicineCandidate on live EPAR pages', () => {
	it('reads a live EPAR page by its terms, with the EMA notice', () => {
		expect(extractMedicineCandidate(live('ozempic'), `${LIVE_BASE}/ozempic`)).toEqual({
			product_number: 'EMEA/H/C/004174',
			name: 'Ozempic',
			active_substance: 'semaglutide',
			therapeutic_areas: ['Diabetes Mellitus'],
			atc_code: 'A10BJ06',
			authorisation_status: 'authorised',
			authorised_on: '2018-02-08',
			marketing_authorisation_holder: 'Novo Nordisk A/S',
			epar_url: `${LIVE_BASE}/ozempic`,
			acknowledgement: NOTICE,
		});
	});

	it('reads several therapeutic areas and a holder with an ampersand', () => {
		const candidate = extractMedicineCandidate(live('keytruda'), `${LIVE_BASE}/keytruda`);
		expect(candidate['therapeutic_areas']).toHaveLength(8);
		expect(candidate['therapeutic_areas']).toContain('Squamous Cell Carcinoma of Head and Neck');
		expect(candidate['marketing_authorisation_holder']).toBe('Merck Sharp & Dohme B.V.');
	});

	it('gives every live page a record the contract accepts', () => {
		const validate = createMedicineValidator();
		for (const slug of ['ozempic', 'keytruda', 'humira']) {
			expect(validate(extractMedicineCandidate(live(slug), `${LIVE_BASE}/${slug}`))).toMatchObject({ valid: true });
		}
	});
});

describe('extractMedicineCandidate on the fixture site', () => {
	it('reads a full EPAR page into the medicine.record.v1 shape', () => {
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
			acknowledgement: NOTICE,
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
});

// The hostile-input table: a value that does not parse stays visible to the validator, never silently fixed or dropped.
const term = (caption: string, value: string) => `<dl><dt><div>${caption}</div></dt><dd><div>${value}</div></dd></dl>`;

describe('extractMedicineCandidate on hostile pages', () => {
	const url = `${URL_BASE}/x/`;

	it('refuses a product number stated twice with different values, and accepts the same one twice', () => {
		const same = load(
			`${term('EMA product number', 'EMEA/H/C/004174')}${term('EMA product number', 'EMEA/H/C/004174')}`,
		);
		expect(extractMedicineCandidate(same, url)['product_number']).toBe('EMEA/H/C/004174');
		const conflicting = load(
			`${term('EMA product number', 'EMEA/H/C/000001')}${term('EMA product number', 'EMEA/H/C/004174')}`,
		);
		expect(extractMedicineCandidate(conflicting, url)['product_number']).toBe('');
	});

	it.each([
		['a date in another format', term('Marketing authorisation issued', '2018-02-08'), 'authorised_on', '2018-02-08'],
		['an impossible date', term('Marketing authorisation issued', '31/02/2018'), 'authorised_on', '2018-02-31'],
		[
			'a date with a trailing newline',
			term('Marketing authorisation issued', '08/02/2018\n'),
			'authorised_on',
			'2018-02-08',
		],
		[
			'a product number with a control character',
			term('EMA product number', 'EMEA/H/C/004174\u0001'),
			'product_number',
			'EMEA/H/C/004174\u0001',
		],
		['a C1 control in the name', term('Name of medicine', 'Oz\u0085empic'), 'name', 'Oz\u0085empic'],
		['a whitespace-only substance', term('Active substance', '   '), 'active_substance', ''],
	])('passes %s on for the validator', (_name, body, field, expected) => {
		expect(extractMedicineCandidate(load(body), url)[field]).toBe(expected);
	});

	it('takes the status from the banner and lower-cases it', () => {
		const $ = load('<div data-medicine-status="Withdrawn"></div>');
		expect(extractMedicineCandidate($, url)['authorisation_status']).toBe('withdrawn');
	});

	it('reads 50k characters of hostile page text in under 200 ms', () => {
		const filler = '  \n'.repeat(50_000 / 3);
		const $ = load(
			term('EMA product number', `EMEA/H/C/004174${filler}`) +
				term('Name of medicine', filler) +
				term('Therapeutic area (MeSH)', `<ul><li>${filler}</li></ul>`) +
				term('Marketing authorisation issued', `${'1/'.repeat(25_000)}`),
		);
		const started = performance.now();
		extractMedicineCandidate($, url);
		expect(performance.now() - started).toBeLessThan(200);
	});
});

describe('EMA_SOURCE', () => {
	it('names the contract and the links of the fixture list pages', () => {
		const list = load(readFileSync(join(SITE, 'index.html'), 'utf8'));
		expect(EMA_SOURCE.contract).toBe('medicine.record.v1');
		// The header link to the list itself is not an EPAR page.
		expect(list(EMA_SOURCE.detailLinkSelector).length).toBe(3);
		expect(list(EMA_SOURCE.listLinkSelector).length).toBe(1);
		const second = load(readFileSync(join(SITE, 'page-2', 'index.html'), 'utf8'));
		expect(second(EMA_SOURCE.detailLinkSelector).length).toBe(4);
		expect(second(EMA_SOURCE.listLinkSelector).attr('href')).toBe('/en/internal/export/');
	});

	it('requires the fields the contract requires of a medicine', () => {
		expect(EMA_SOURCE.requiredFields).toEqual([
			'product_number',
			'name',
			'active_substance',
			'authorisation_status',
			'marketing_authorisation_holder',
		]);
	});
});
