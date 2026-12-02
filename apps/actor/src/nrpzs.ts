import type { CheerioAPI } from 'cheerio';
import type { SourceAdapter } from './crawler.js';
import { field, items, setIfPresent, squash } from './page-fields.js';

/** What the extractor hands to the validator: the shape of `ProviderRecord`, with no promise that it is valid. */
export type ProviderCandidate = Record<string, unknown>;

function part($: CheerioAPI, name: string): string {
	return squash($(`[data-part="${name}"]`).first().text());
}

function coordinate(raw: string | undefined): number | string {
	const parsed = Number(raw);
	// A non-numeric value stays a string so the contract's `number` type rejects it instead of NaN passing as null.
	return raw !== undefined && raw.trim() !== '' && Number.isFinite(parsed) ? parsed : (raw ?? '');
}

/**
 * Reads one NRPZS place-of-care detail page into the shape of `ProviderRecord` (`provider.record.v1`).
 * It normalizes only what the page layout implies (whitespace, the postal code's inner space) and never drops
 * a malformed value, so the record validator is the single place that rejects bad data.
 */
export function extractProviderCandidate($: CheerioAPI): ProviderCandidate {
	const address: Record<string, unknown> = {
		region: part($, 'kraj'),
		district: part($, 'okres'),
		municipality: part($, 'obec'),
		postal_code: part($, 'psc').replace(/\s/g, ''),
		country_code: 'CZ',
	};
	setIfPresent(address, 'street', part($, 'ulice'));
	setIfPresent(address, 'house_number', part($, 'cislo-domovni-orientacni'));

	const candidate: ProviderCandidate = {
		ico: field($, 'ico'),
		place_of_care_id: ($('[data-misto-id]').first().attr('data-misto-id') ?? '').trim(),
		name: field($, 'nazev-zarizeni'),
		provider_type: field($, 'druh-zarizeni'),
		specialties: items($, 'obory-pece'),
		care_forms: items($, 'formy-pece'),
		address,
	};
	setIfPresent(candidate, 'legal_name', field($, 'nazev-poskytovatele'));

	const geo = $('[data-field="souradnice"]').first();
	if (geo.length > 0) {
		candidate['geo'] = { latitude: coordinate(geo.attr('data-lat')), longitude: coordinate(geo.attr('data-lon')) };
	}

	const contacts: Record<string, unknown> = {};
	setIfPresent(contacts, 'phone', part($, 'telefon'));
	setIfPresent(contacts, 'email', part($, 'email'));
	setIfPresent(contacts, 'website', ($('[data-part="web"]').first().attr('href') ?? '').trim());
	if (Object.keys(contacts).length > 0) {
		candidate['contacts'] = contacts;
	}
	return candidate;
}

export const NRPZS_SOURCE: SourceAdapter = {
	name: 'NRPZS',
	contract: 'provider.record.v1',
	detailLinkSelector: 'a.detail',
	// The next page and the internal export that robots.txt disallows.
	listLinkSelector: 'a[rel="next"], a.export',
	extract: ($) => extractProviderCandidate($),
};
