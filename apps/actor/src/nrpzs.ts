import type { CheerioAPI } from 'cheerio';
import type { ListContext, SourceAdapter } from './crawler.js';
import { REGION_BY_DISTRICT_CODE } from './nrpzs-districts.js';
import { labelled, setIfPresent, squash, textOf, type Selection } from './page-fields.js';

/** What the extractor hands to the validator: the shape of `ProviderRecord`, with no promise that it is valid. */
export type ProviderCandidate = Record<string, unknown>;

/** The marker the detail page draws on its map: `L.latLng(50.099, 14.398)`. Disjoint classes, so the scan is linear. */
const LAT_LNG = /L\.latLng\(\s*(-?[0-9.]+)\s*,\s*(-?[0-9.]+)\s*\)/;
/** The obfuscated e-mail the page writes with a script: `Mailto("name", "example.org")`. */
const MAILTO = /Mailto\(\s*"([^"]*)"\s*,\s*"([^"]*)"\s*\)/;
/** `16000 Praha 6`: the postal code (with the space the site sometimes writes) and the municipality. */
const POSTAL_LINE = /^([0-9]{3} ?[0-9]{2}) (.+)$/;

/**
 * The district a result list was filtered to: the selected option of its `okres` filter. The region comes from the
 * committed district table by the option's code. A list with no district selected (a free-text search) carries nothing.
 */
export function districtOfList($: CheerioAPI): ListContext | undefined {
	const option = $('select[name="okres"] option[selected]').first();
	const district = squash(option.text());
	const region = REGION_BY_DISTRICT_CODE.get(option.attr('value') ?? '');
	return district === '' || region === undefined ? undefined : { district, region };
}

/** The lines of a paragraph that a `br` breaks, squashed, with blank lines dropped. */
function linesOf($: CheerioAPI, paragraph: Selection): string[] {
	const lines: string[] = [];
	let current = '';
	for (const node of paragraph.first().contents().toArray()) {
		if (node.type === 'tag' && node.name === 'br') {
			lines.push(current);
			current = '';
		} else {
			current += $(node).text();
		}
	}
	lines.push(current);
	return lines.map(squash).filter((line) => line !== '');
}

/** Splits `Božkovská 2967/4` at its last space into the street and the building number. No digit-led tail: all street. */
function splitStreet(line: string): { street: string; houseNumber: string } {
	const cut = line.lastIndexOf(' ');
	const tail = cut < 0 ? '' : line.slice(cut + 1);
	return /^[0-9]/.test(tail) ? { street: line.slice(0, cut), houseNumber: tail } : { street: line, houseNumber: '' };
}

/**
 * The address block of the page: the street line (optional) and the last line, `PSČ municipality`. A line that does not
 * fit stays whole in `municipality` and a missing postal code stays empty, so the validator is the one to reject it.
 */
function readAddress($: CheerioAPI, context: ListContext): Record<string, unknown> {
	const lines = linesOf($, labelled($, 'Adresa poskytování'));
	const last = lines.at(-1) ?? '';
	const postal = POSTAL_LINE.exec(last);
	const address: Record<string, unknown> = {
		region: context['region'] ?? '',
		district: context['district'] ?? '',
		municipality: postal?.[2] ?? last,
		postal_code: (postal?.[1] ?? '').replace(' ', ''),
		country_code: 'CZ',
	};
	if (lines.length > 1) {
		const { street, houseNumber } = splitStreet(lines[0] ?? '');
		setIfPresent(address, 'street', street);
		setIfPresent(address, 'house_number', houseNumber);
	}
	return address;
}

const unique = (values: string[]): string[] => [...new Set(values.filter((value) => value !== ''))];

/** A coordinate that is not a number stays a string, so the contract's `number` type rejects it. */
const toCoordinate = (raw: string | undefined): number | string =>
	Number.isFinite(Number(raw)) && raw !== '' ? Number(raw) : (raw ?? '');

/** The forms and the care fields from the table headed "Forma péče" and "Obor péče": a `th` per form, a `td` per field. */
function readCare($: CheerioAPI): { careForms: string[]; specialties: string[] } {
	const table = $('table')
		.filter((_, element) => $(element).find('thead th').first().text().trim() === 'Forma péče')
		.first();
	return {
		careForms: unique(
			table
				.find('tbody tr th')
				.map((_, cell) => squash($(cell).text()))
				.get(),
		),
		specialties: unique(
			table
				.find('tbody tr td')
				.map((_, cell) => squash($(cell).text()))
				.get(),
		),
	};
}

function readGeo($: CheerioAPI): Record<string, unknown> | undefined {
	const script = $('script')
		.toArray()
		.map((element) => $(element).html() ?? '')
		.find((code) => LAT_LNG.test(code));
	const match = script === undefined ? null : LAT_LNG.exec(script);
	if (match === null) {
		return undefined;
	}
	return { latitude: toCoordinate(match[1]), longitude: toCoordinate(match[2]) };
}

/** A host name with at least one dot and an optional path, no scheme: `www.example.cz/ordinace`. */
const BARE_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?:[/?#]\S*)?$/i;

/**
 * The address of a provider's own site, as the page links it. A scheme-relative link (`//www.example.cz`, which the
 * register publishes) takes the scheme of the page, as a browser resolves it. A bare host name (`www.example.cz`) gets
 * `http://`, the scheme that cannot refuse a site that has no certificate. Anything else is returned as written, so
 * the record validator rejects it.
 */
export function websiteOf(href: string, pageUrl: string): string {
	if (href.startsWith('//')) {
		return `${new URL(pageUrl).protocol}${href}`;
	}
	return BARE_HOST.test(href) ? `http://${href}` : href;
}

function readContacts($: CheerioAPI, pageUrl: string): Record<string, unknown> | undefined {
	const contacts: Record<string, unknown> = {};
	setIfPresent(contacts, 'phone', textOf(labelled($, 'Telefon')));
	const mail = MAILTO.exec(labelled($, 'E-mail').first().find('script').html() ?? '');
	if (mail !== null) {
		contacts['email'] = `${mail[1] ?? ''}@${mail[2] ?? ''}`;
	}
	const href = (labelled($, 'Web').first().find('a').attr('href') ?? '').trim();
	setIfPresent(contacts, 'website', href === '' ? '' : websiteOf(href, pageUrl));
	return Object.keys(contacts).length > 0 ? contacts : undefined;
}

/**
 * Reads one NRPZS place-of-care detail page into the shape of `ProviderRecord` (`provider.record.v1`). Every value is
 * found by the caption the page prints (`Název poskytovatele:`, `IČO:`), never by position or by an invented attribute.
 * It normalizes only what the layout implies (whitespace, the postal code's inner space, the street and the number
 * that share a line) and never drops a malformed value, so the record validator is the one place that rejects bad data.
 *
 * The live detail page prints no region and no district, so they come from `context`, the district filter of the
 * result list the page was linked from (`districtOfList`). Without it the record lacks both and the validator rejects it.
 */
export function extractProviderCandidate(
	$: CheerioAPI,
	context: ListContext = {},
	pageUrl = 'https://nrpzs.uzis.cz/',
): ProviderCandidate {
	const care = readCare($);
	const candidate: ProviderCandidate = {
		ico: textOf(labelled($, 'IČO')),
		place_of_care_id: textOf(labelled($, 'ID záznamu')),
		name: squash($('h1').first().text()),
		provider_type: textOf(labelled($, 'Druh zařízení')) || textOf(labelled($, 'Druh poskytovatele')),
		specialties: care.specialties,
		care_forms: care.careForms,
		address: readAddress($, context),
	};
	setIfPresent(candidate, 'legal_name', textOf(labelled($, 'Název poskytovatele')));
	const geo = readGeo($);
	if (geo !== undefined) {
		candidate['geo'] = geo;
	}
	const contacts = readContacts($, pageUrl);
	if (contacts !== undefined) {
		candidate['contacts'] = contacts;
	}
	return candidate;
}

export const NRPZS_SOURCE: SourceAdapter = {
	name: 'NRPZS',
	contract: 'provider.record.v1',
	// A result row links its provider with the "Zobrazit detail" button.
	detailLinkSelector: 'a.button[href^="detail-"], a.button[href^="/detail-"]',
	// The pager's "next" arrow. The export link needs a script and is not a link at all.
	listLinkSelector: 'ul.pagination li.arrow a',
	requiredFields: [
		'ico',
		'place_of_care_id',
		'name',
		'provider_type',
		'specialties',
		'address.region',
		'address.district',
		'address.postal_code',
	],
	optionalFields: ['legal_name', 'care_forms', 'geo.latitude', 'geo.longitude', 'contacts'],
	listContext: districtOfList,
	extract: ($, pageUrl, context) => extractProviderCandidate($, context, pageUrl),
};
