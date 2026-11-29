import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'cheerio';
import { describe, expect, it } from 'vitest';
import { extractProviderCandidate } from './nrpzs.js';

const SITE = join(import.meta.dirname, '..', 'fixtures', 'nrpzs');

function page(path: string) {
	return load(readFileSync(join(SITE, path, 'index.html'), 'utf8'));
}

describe('extractProviderCandidate', () => {
	it('reads a full detail page into the provider.record.v1 shape', () => {
		expect(extractProviderCandidate(page('poskytovatel/00064165-1001'))).toEqual({
			ico: '00064165',
			place_of_care_id: '1001',
			name: 'Ordinace praktického lékaře Hlavní',
			legal_name: 'MUDr. Jana Nováková s.r.o.',
			provider_type: 'Samostatná ordinace praktického lékaře',
			specialties: ['praktické lékařství'],
			care_forms: ['ambulantní péče'],
			address: {
				region: 'Hlavní město Praha',
				district: 'Hlavní město Praha',
				municipality: 'Praha',
				postal_code: '11000',
				street: 'Hlavní',
				house_number: '12',
				country_code: 'CZ',
			},
			geo: { latitude: 50.0875, longitude: 14.4214 },
			contacts: {
				phone: '+420 222 111 333',
				email: 'ordinace@example.test',
				website: 'https://ordinace.example.test/',
			},
		});
	});

	it('omits optional fields the page does not carry instead of writing null', () => {
		const candidate = extractProviderCandidate(page('poskytovatel/25697013-1002'));
		expect(candidate).not.toHaveProperty('legal_name');
		expect(candidate).not.toHaveProperty('geo');
		expect(candidate).not.toHaveProperty('contacts');
		expect(candidate['specialties']).toEqual(['kardiologie', 'vnitřní lékařství']);
	});

	it('normalizes a postal code written with an inner space', () => {
		expect(extractProviderCandidate(page('poskytovatel/25697013-1002'))['address']).toMatchObject({
			postal_code: '60200',
		});
	});

	it('leaves a whitespace-only name blank for the validator to reject', () => {
		expect(extractProviderCandidate(page('poskytovatel/00064165-2004'))['name']).toBe('');
	});

	it('keeps a malformed coordinate as text so the contract rejects it', () => {
		const $ = load(
			'<article data-misto-id="1"><dd data-field="souradnice" data-lat="abc" data-lon="14.4"></dd></article>',
		);
		expect(extractProviderCandidate($)['geo']).toEqual({ latitude: 'abc', longitude: 14.4 });
	});

	it('scans 50k whitespace characters in under 200 ms', () => {
		const $ = load(`<h1 data-field="nazev-zarizeni">${'  '.repeat(25_000)}x</h1>`);
		const started = performance.now();
		extractProviderCandidate($);
		expect(performance.now() - started).toBeLessThan(200);
	});
});
