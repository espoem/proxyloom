import type { EmaAcknowledgement } from '@espoem/proxyloom-contracts';
import type { CheerioAPI } from 'cheerio';
import type { SourceAdapter } from './crawler.js';
import { field, items, setIfPresent } from './page-fields.js';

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

/**
 * Reads one EPAR page into the shape of `MedicineRecord` (`medicine.record.v1`). It normalizes only what the page
 * layout implies (whitespace, the status label's case) and never drops a malformed value, so the record validator is
 * the single place that rejects bad data. `pageUrl` is the page's own URL and becomes `epar_url`.
 */
export function extractMedicineCandidate($: CheerioAPI, pageUrl: string): MedicineCandidate {
	const candidate: MedicineCandidate = {
		product_number: ($('[data-product-number]').first().attr('data-product-number') ?? '').trim(),
		name: field($, 'name'),
		active_substance: field($, 'active-substance'),
		therapeutic_areas: items($, 'therapeutic-areas'),
		// The page shows "Authorised"; the contract's enum is lower case.
		authorisation_status: field($, 'status').toLowerCase(),
		marketing_authorisation_holder: field($, 'marketing-authorisation-holder'),
		epar_url: pageUrl,
		acknowledgement: { ...EMA_ACKNOWLEDGEMENT },
	};
	setIfPresent(candidate, 'atc_code', field($, 'atc-code'));
	setIfPresent(
		candidate,
		'authorised_on',
		($('[data-field="authorisation-date"]').first().attr('data-date') ?? '').trim(),
	);
	return candidate;
}

export const EMA_SOURCE: SourceAdapter = {
	name: 'EMA',
	contract: 'medicine.record.v1',
	detailLinkSelector: 'a.epar-link',
	// The next page and the internal export that robots.txt disallows.
	listLinkSelector: 'a[rel="next"], a.export',
	extract: extractMedicineCandidate,
};
