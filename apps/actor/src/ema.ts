import type { EmaAcknowledgement } from '@espoem/proxyloom-contracts';
import type { CheerioAPI } from 'cheerio';
import type { SourceAdapter } from './crawler.js';
import { definition, definitionOnce, listItems, setIfPresent, squash, textOf, type Selection } from './page-fields.js';

/**
 * The EMA legal notice: reproduction is allowed provided the source is acknowledged. Every record the Actor reads
 * from an EPAR page carries it, so the credit travels with the data into the pipeline.
 */
export const EMA_ACKNOWLEDGEMENT: EmaAcknowledgement = Object.freeze({
	source: 'ema',
	licence: 'EMA legal notice',
	notice_url: 'https://www.ema.europa.eu/en/about-us/legal-notice',
	credited_to: 'European Medicines Agency',
});

/** What the extractor hands to the validator: the shape of `MedicineRecord`, with no promise that it is valid. */
export type MedicineCandidate = Record<string, unknown>;

/** `08/02/2018` as the page writes a date. Disjoint classes, so the match is linear. */
const PAGE_DATE = /^([0-9]{2})\/([0-9]{2})\/([0-9]{4})$/;

/** The page's `dd/mm/yyyy` as `yyyy-mm-dd`. Anything else stays as written, so the validator rejects it. */
function isoDate(text: string): string {
	const match = PAGE_DATE.exec(text);
	return match === null ? text : `${match[3]}-${match[2]}-${match[1]}`;
}

/** The first line of a value that is followed by an address block: the holder's name, without its postal address. */
function leadingText($: CheerioAPI, value: Selection): string {
	const first = value.first().children('div').first().contents().first();
	return first.length > 0 && first.get(0)?.type === 'text' ? squash($(first).text()) : textOf(value);
}

/**
 * Reads one EPAR page into the shape of `MedicineRecord` (`medicine.record.v1`). Every value is found by the term the
 * page prints in its "Product details" and "Authorisation details" lists (`Name of medicine`, `EMA product number`)
 * and by the status the banner carries, never by position. It normalizes only what the layout implies (whitespace,
 * `dd/mm/yyyy` as an ISO date, the status in lower case) and never drops a malformed value, so the record validator
 * is the one place that rejects bad data. `pageUrl` is the page's own URL and becomes `epar_url`.
 */
export function extractMedicineCandidate($: CheerioAPI, pageUrl: string): MedicineCandidate {
	const therapeuticArea = definition($, 'Therapeutic area (MeSH)');
	const areas = listItems($, therapeuticArea);
	const status = $('[data-medicine-status]').first().attr('data-medicine-status') ?? textOf($('.status-title'));
	const candidate: MedicineCandidate = {
		product_number: definitionOnce($, 'EMA product number'),
		name: textOf(definition($, 'Name of medicine')) || squash($('h1').first().text()),
		active_substance: textOf(definition($, 'Active substance')),
		therapeutic_areas: areas.length > 0 || textOf(therapeuticArea) === '' ? areas : [textOf(therapeuticArea)],
		authorisation_status: squash(status).toLowerCase(),
		marketing_authorisation_holder: leadingText($, definition($, 'Marketing authorisation holder')),
		epar_url: pageUrl,
		acknowledgement: { ...EMA_ACKNOWLEDGEMENT },
	};
	setIfPresent(candidate, 'atc_code', textOf(definition($, 'Anatomical therapeutic chemical (ATC) code')));
	setIfPresent(candidate, 'authorised_on', isoDate(textOf(definition($, 'Marketing authorisation issued'))));
	return candidate;
}

export const EMA_SOURCE: SourceAdapter = {
	name: 'EMA',
	contract: 'medicine.record.v1',
	// The live site has no crawlable list: its search is disallowed for robots (403) and /en/medicines/human/EPAR is a
	// 404. A list page, where a run is given one, links the EPAR pages by their path.
	detailLinkSelector: 'a[href*="/medicines/human/EPAR/"]:not([href$="/EPAR/"]):not([href$="/EPAR"]):not([rel="next"])',
	listLinkSelector: 'a[rel="next"]',
	requiredFields: [
		'product_number',
		'name',
		'active_substance',
		'authorisation_status',
		'marketing_authorisation_holder',
	],
	optionalFields: ['therapeutic_areas', 'atc_code', 'authorised_on'],
	extract: extractMedicineCandidate,
};
