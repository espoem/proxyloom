import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'cheerio';
import { describe, expect, it } from 'vitest';
import { districtOfList, extractProviderCandidate, NRPZS_SOURCE, websiteOf } from './nrpzs.js';
import { DISTRICT_BY_CODE } from './nrpzs-districts.js';
import { createRecordValidator } from './record-validator.js';

const squashText = (text: string) => text.replace(/\s+/g, ' ').trim();

const FIXTURES = join(import.meta.dirname, '..', 'fixtures');
const LIVE = join(FIXTURES, 'live-2026-12-09');

function site(file: string) {
	return load(readFileSync(join(FIXTURES, 'nrpzs', file), 'utf8'));
}

// The district filter of the fixture site's list pages.
const PRAHA = { district: 'Hlavní město Praha', region: 'Hlavní město Praha' };

function live(file: string) {
	return load(readFileSync(join(LIVE, file), 'utf8'));
}

// Pages captured from https://nrpzs.uzis.cz on 2026-12-09 (see fixtures/live-2026-12-09/README.md).
describe('extractProviderCandidate on live pages', () => {
	it('reads a full live detail page by its captions, with the district of its list', () => {
		expect(extractProviderCandidate(live('nrpzs-detail-130941-ordinace-d-s-r-o.html'), PRAHA)).toEqual({
			ico: '05440416',
			place_of_care_id: '130941',
			name: 'Ordinace D, s.r.o.',
			legal_name: 'Ordinace D, s.r.o.',
			provider_type: 'Sam.ord.prakt.lékaře pro děti a dorost',
			specialties: ['praktické lékařství pro děti a dorost'],
			care_forms: ['Ambulantní'],
			address: {
				region: 'Hlavní město Praha',
				district: 'Hlavní město Praha',
				municipality: 'Praha 6',
				postal_code: '16000',
				street: 'Dejvická',
				house_number: '919/38',
				country_code: 'CZ',
			},
			geo: { latitude: 50.099008506442, longitude: 14.398863894825 },
			contacts: { phone: '+420555000111', email: 'ordinace@example.test', website: 'http://www.ordinace-d.cz' },
		});
	});

	it('omits the contacts of a provider that publishes none', () => {
		const candidate = extractProviderCandidate(live('nrpzs-detail-160713-dentiro-ordinace-s-r-o.html'));
		expect(candidate).not.toHaveProperty('contacts');
		expect(candidate).toMatchObject({
			ico: '09846468',
			place_of_care_id: '160713',
			address: { municipality: 'Hradec Králové', postal_code: '50006', street: 'Na Brně', house_number: '370' },
		});
	});

	// The register links some sites without a scheme: `<a href="//www.mudrjanuszova.cz">` (captured 2026-12-09).
	it('gives a scheme-relative website the scheme of the page, so the record can pass the validator', () => {
		const candidate = extractProviderCandidate(
			live('nrpzs-detail-68951-1-zidenicka-s-r-o.html'),
			{ district: 'Brno-město', region: 'Jihomoravský kraj' },
			'https://nrpzs.uzis.cz/detail-68951-1-zidenicka-s-r-o.html',
		);
		expect(candidate['contacts']).toMatchObject({ website: 'https://www.mudrjanuszova.cz' });
		expect(createRecordValidator()(candidate)).toMatchObject({ valid: true });
	});

	it.each([
		['//www.example.cz', 'https://nrpzs.uzis.cz/detail-1.html', 'https://www.example.cz'],
		['//www.example.cz', 'http://127.0.0.1:8090/detail-1.html', 'http://www.example.cz'],
		['www.example.cz', 'https://nrpzs.uzis.cz/detail-1.html', 'http://www.example.cz'],
		['example.cz/ordinace?a=1', 'https://nrpzs.uzis.cz/detail-1.html', 'http://example.cz/ordinace?a=1'],
		['http://www.example.cz', 'https://nrpzs.uzis.cz/detail-1.html', 'http://www.example.cz'],
		['HTTPS://www.example.cz', 'https://nrpzs.uzis.cz/detail-1.html', 'HTTPS://www.example.cz'],
		['mailto:a@example.cz', 'https://nrpzs.uzis.cz/detail-1.html', 'mailto:a@example.cz'],
		['www.exa mple.cz', 'https://nrpzs.uzis.cz/detail-1.html', 'www.exa mple.cz'],
		['localhost', 'https://nrpzs.uzis.cz/detail-1.html', 'localhost'],
		['-a.example.cz', 'https://nrpzs.uzis.cz/detail-1.html', '-a.example.cz'],
		['ordinace.html', 'https://nrpzs.uzis.cz/detail-1.html', 'ordinace.html'],
		['//ordinace.html', 'https://nrpzs.uzis.cz/detail-1.html', '//ordinace.html'],
		['a.b', 'https://nrpzs.uzis.cz/detail-1.html', 'a.b'],
		['//evil', 'https://nrpzs.uzis.cz/detail-1.html', '//evil'],
		['///evil.cz', 'https://nrpzs.uzis.cz/detail-1.html', '///evil.cz'],
		['//user:pw@evil.cz', 'https://nrpzs.uzis.cz/detail-1.html', 'https://evil.cz'],
		['//user@evil.cz/path', 'https://nrpzs.uzis.cz/detail-1.html', 'https://evil.cz/path'],
		['//www.čeština.cz', 'https://nrpzs.uzis.cz/detail-1.html', 'https://www.xn--etina-gya30d.cz'],
		['www.čeština.cz', 'https://nrpzs.uzis.cz/detail-1.html', 'http://www.xn--etina-gya30d.cz'],
		['//1.2.3.4', 'https://nrpzs.uzis.cz/detail-1.html', '//1.2.3.4'],
		['//www.example.cz:8080', 'https://nrpzs.uzis.cz/detail-1.html', 'https://www.example.cz:8080'],
		['host:8080', 'https://nrpzs.uzis.cz/detail-1.html', 'host:8080'],
		['//a.cz\\b', 'https://nrpzs.uzis.cz/detail-1.html', '//a.cz\\b'],
	])('websiteOf(%j) on %s gives %j', (href, pageUrl, expected) => {
		expect(websiteOf(href, pageUrl)).toBe(expected);
	});

	it('scans a 50k-character host-like value in linear time', () => {
		const started = performance.now();
		websiteOf(`${'a.'.repeat(25_000)}!`, 'https://nrpzs.uzis.cz/');
		expect(performance.now() - started).toBeLessThan(200);
	});

	it('reads the provider of a sole practitioner under the place of care name', () => {
		expect(extractProviderCandidate(live('nrpzs-detail-33492-mudr-milan-stejfa-ordinace-orl.html'))).toMatchObject({
			ico: '49629387',
			place_of_care_id: '33492',
			name: 'MUDr. Milan Štejfa, ordinace ORL',
			legal_name: 'SOUKROMÁ ORDINACE ORL',
			provider_type: 'Samostatná ordinace lékaře specialisty',
		});
	});

	it('gives a live page a record the contract accepts once its list names the district', () => {
		const validate = createRecordValidator();
		const $ = live('nrpzs-detail-130941-ordinace-d-s-r-o.html');
		expect(validate(extractProviderCandidate($, PRAHA))).toMatchObject({ valid: true });
	});

	it('leaves region and district blank without a district, and the validator rejects the record', () => {
		// The live detail page prints neither: a record read outside a per-district list cannot be valid.
		const validation = createRecordValidator()(
			extractProviderCandidate(live('nrpzs-detail-130941-ordinace-d-s-r-o.html')),
		);
		const rejected = validation.valid ? [] : validation.issues.map((issue) => issue.path);
		expect(validation.valid).toBe(false);
		expect(new Set(rejected)).toEqual(new Set(['/address/region', '/address/district']));
	});

	it('takes the district of a result list from its selected okres option, region by the table', () => {
		expect(districtOfList(live('nrpzs-list-okres-brno-mesto.html'))).toEqual({
			district: 'Brno-město',
			region: 'Jihomoravský kraj',
		});
	});

	it('carries nothing from a free-text search, which selects no district', () => {
		expect(districtOfList(live('nrpzs-list.html'))).toBeUndefined();
	});

	it.each([
		['an unknown district code', '<select name="okres"><option value="CZ9999" selected>Nikde</option></select>'],
		['a blank selected option', '<select name="okres"><option value="CZ0642" selected> </option></select>'],
		['no selected option', '<select name="okres"><option value="CZ0642">Brno-město</option></select>'],
		[
			'two selected options, which a browser would resolve to the last',
			'<select name="okres"><option value="CZ0100" selected>Hlavní město Praha</option><option value="CZ0642" selected>Brno-město</option></select>',
		],
		[
			'a name that is not the name of its code',
			'<select name="okres"><option value="CZ0642" selected>Hlavní město Praha</option></select>',
		],
	])('carries nothing for %s', (_name, html) => {
		expect(districtOfList(load(html))).toBeUndefined();
	});

	it('links every result of the live district list and keeps the district through the pager', () => {
		const list = live('nrpzs-list-okres-brno-mesto.html');
		expect(list(NRPZS_SOURCE.detailLinkSelector)).toHaveLength(30);
		expect(list(NRPZS_SOURCE.listLinkSelector).attr('href')).toContain('okres=CZ0642');
	});

	it('links every result of the live list by its button, and pages with the arrow', () => {
		const list = live('nrpzs-list.html');
		const links = list(NRPZS_SOURCE.detailLinkSelector)
			.map((_, element) => list(element).attr('href'))
			.get();
		expect(links).toHaveLength(30);
		expect(links[0]).toBe('detail-33492-mudr-milan-stejfa-ordinace-orl.html');
		expect(list(NRPZS_SOURCE.listLinkSelector).attr('href')).toContain('page=2');
	});
});

describe('extractProviderCandidate on the fixture site', () => {
	it('reads a full detail page into the provider.record.v1 shape', () => {
		expect(extractProviderCandidate(site('detail-1001-ordinace-praktickeho-lekare-hlavni.html'), PRAHA)).toEqual({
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
		const candidate = extractProviderCandidate(site('detail-1002-kardiologicka-ambulance-brno.html'));
		expect(candidate).not.toHaveProperty('legal_name');
		expect(candidate).not.toHaveProperty('geo');
		expect(candidate).not.toHaveProperty('contacts');
		expect(candidate['specialties']).toEqual(['kardiologie', 'vnitřní lékařství']);
	});

	it('normalizes a postal code written with an inner space', () => {
		expect(
			extractProviderCandidate(site('detail-1002-kardiologicka-ambulance-brno.html'), PRAHA)['address'],
		).toMatchObject({
			postal_code: '60200',
		});
	});

	it('leaves a whitespace-only name blank for the validator to reject', () => {
		expect(extractProviderCandidate(site('detail-2004-bez-nazvu.html'))['name']).toBe('');
	});

	it('gives every valid fixture page a record the contract accepts', () => {
		const validate = createRecordValidator();
		for (const file of [
			'detail-1001-ordinace-praktickeho-lekare-hlavni.html',
			'detail-1002-kardiologicka-ambulance-brno.html',
			'detail-1003-detska-poliklinika-ostrava.html',
		]) {
			expect(validate(extractProviderCandidate(site(file), PRAHA))).toMatchObject({ valid: true });
		}
	});
});

// The hostile-input table: a value that does not parse stays visible to the validator, never silently fixed or dropped.
const hostilePage = (body: string) => load(`<div id="body-inner">${body}</div>`);
const labelled = (caption: string, value: string) => `<label>${caption}:</label><p>${value}</p>`;

describe('extractProviderCandidate on hostile pages', () => {
	const page = hostilePage;
	const label = labelled;

	it('reads an identifying caption stated twice with the same value, and refuses two different values', () => {
		const same = page(label('IČO', '05440416') + label('IČO', '05440416'));
		expect(extractProviderCandidate(same)['ico']).toBe('05440416');
		const conflicting = page(
			label('IČO', '00000000') + label('IČO', '05440416') + label('ID záznamu', '1') + label('ID záznamu', '2'),
		);
		expect(extractProviderCandidate(conflicting)).toMatchObject({ ico: '', place_of_care_id: '' });
	});

	it('keeps a malformed coordinate as text so the contract rejects it', () => {
		const $ = page('<script>marker = L.marker(L.latLng(abc, 14.4));</script>');
		expect(extractProviderCandidate($)).not.toHaveProperty('geo');
		const dotted = page('<script>marker = L.marker(L.latLng(1.2.3, 14.4));</script>');
		expect(extractProviderCandidate(dotted)['geo']).toEqual({ latitude: '1.2.3', longitude: 14.4 });
	});

	it.each([
		['a trailing newline in the ICO', label('IČO', '05440416\n'), 'ico', '05440416'],
		['a control character in the name', '<h1>Ordinace\u0001</h1>', 'name', 'Ordinace\u0001'],
		['a C1 control in the place id', label('ID záznamu', '12\u008534'), 'place_of_care_id', '12\u008534'],
		['a whitespace-only provider type', label('Druh zařízení', '   '), 'provider_type', ''],
		['an all-zero place id', label('ID záznamu', '0'), 'place_of_care_id', '0'],
	])('passes %s on for the validator', (_name, body, field, expected) => {
		expect(extractProviderCandidate(page(body))[field]).toBe(expected);
	});

	it('keeps an address line without a postal code whole, for the validator to reject', () => {
		const candidate = extractProviderCandidate(page(label('Adresa poskytování', 'Dejvická 1<br />Praha')));
		expect(candidate['address']).toMatchObject({ municipality: 'Praha', postal_code: '' });
	});

	it('refuses a script that is not an e-mail call', () => {
		const $ = page(label('E-mail', '<script>alert(1)</script>'));
		expect(extractProviderCandidate($)).not.toHaveProperty('contacts');
	});

	it('scans 50k whitespace characters in under 200 ms', () => {
		const filler = '  '.repeat(25_000);
		const $ = page(
			`<h1>${filler}x</h1>${label('Adresa poskytování', `${filler}<br />${filler}`)}` +
				`<script>${filler}L.latLng(${filler}</script>`,
		);
		const started = performance.now();
		extractProviderCandidate($);
		expect(performance.now() - started).toBeLessThan(200);
	});

	it('scans 50k digits and dots in a coordinate script in under 200 ms', () => {
		const $ = page(`<script>L.latLng(${'1.'.repeat(25_000)}</script>`);
		const started = performance.now();
		extractProviderCandidate($);
		expect(performance.now() - started).toBeLessThan(200);
	});
});

describe('DISTRICT_BY_CODE', () => {
	const form = live('nrpzs-list.html');
	const regionOfCode = new Map(
		form('select[name="okres"] option[data-krajcode]')
			.map(
				(_, option) => [[form(option).attr('value') ?? '', `CZ${form(option).attr('data-krajcode') ?? ''}`]] as const,
			)
			.get(),
	);

	it('has every district the live search form offers, and no other', () => {
		expect(new Set(DISTRICT_BY_CODE.keys())).toEqual(new Set(regionOfCode.keys()));
		expect(DISTRICT_BY_CODE.size).toBe(77);
	});

	it('names the region the form names for each district', () => {
		const regionName = new Map(
			form('select[name="kraj"] option')
				.map((_, option) => [[form(option).attr('value') ?? '', form(option).text().trim()]] as const)
				.get(),
		);
		for (const [code, { region }] of DISTRICT_BY_CODE) {
			expect(region).toBe(regionName.get(regionOfCode.get(code) ?? ''));
		}
	});

	it('names the district as the form does for each code', () => {
		const nameOfCode = new Map(
			form('select[name="okres"] option[data-krajcode]')
				.map((_, option) => [[form(option).attr('value') ?? '', squashText(form(option).text())]] as const)
				.get(),
		);
		for (const [code, { district }] of DISTRICT_BY_CODE) {
			expect(district).toBe(nameOfCode.get(code));
		}
	});

	it('follows the code rule: a district code starts with the NUTS 3 code of its region', () => {
		for (const code of DISTRICT_BY_CODE.keys()) {
			expect(code).toMatch(/^CZ[0-9]{3}[0-9A-Z]$/);
			expect(regionOfCode.get(code)).toBe(code.slice(0, 5));
		}
		expect(new Set([...DISTRICT_BY_CODE.values()].map(({ region }) => region)).size).toBe(14);
	});
});
