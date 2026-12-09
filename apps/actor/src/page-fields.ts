import type { CheerioAPI } from 'cheerio';

/** A set of elements, as `$(...)` and `.find(...)` return it. */
export type Selection = ReturnType<CheerioAPI>;

/** Collapses every whitespace run (including NBSP) to one space and trims. A blank value comes back as `''`. */
export function squash(text: string): string {
	return text.replace(/\s+/g, ' ').trim();
}

/** A label or term as the pages write it: squashed, lower case, with no trailing colon. */
function normalizeLabel(text: string): string {
	return squash(text).replace(/:$/, '').toLowerCase();
}

/**
 * The first element among `candidates` whose text is `label` (case-insensitive, trailing colon ignored). Pages
 * repeat a label in several tabs, and the first one is the summary block at the top.
 */
function firstLabelled($: CheerioAPI, candidates: string, label: string): Selection | undefined {
	const wanted = normalizeLabel(label);
	const match = $(candidates)
		.filter((_, element) => normalizeLabel($(element).text()) === wanted)
		.first();
	return match.length > 0 ? match : undefined;
}

/** The `p` that follows a `label` reading `label`: how NRPZS pairs a caption with its value. */
export function labelled($: CheerioAPI, label: string): Selection {
	return firstLabelled($, 'label', label)?.next('p') ?? $([]);
}

/** The `dd` that follows a `dt` reading `term`: how EMA pairs a caption with its value. */
export function definition($: CheerioAPI, term: string): Selection {
	return firstLabelled($, 'dt', term)?.next('dd') ?? $([]);
}

/**
 * The value of an identifying field (`IČO`, `ID záznamu`) that the page must state once: the pages repeat a caption in
 * several tabs with the same value, but two different values under one caption leave no way to tell which is the
 * provider's. Then the value is blank, which the drift guard reports.
 */
export function labelledOnce($: CheerioAPI, label: string): string {
	return uniqueValue($, 'label', label, 'p');
}

/** The `dd` text of a term the page must state once, as `labelledOnce` does for NRPZS. */
export function definitionOnce($: CheerioAPI, term: string): string {
	return uniqueValue($, 'dt', term, 'dd');
}

function uniqueValue($: CheerioAPI, captions: string, caption: string, value: 'p' | 'dd'): string {
	const wanted = normalizeLabel(caption);
	const values = new Set(
		$(captions)
			.filter((_, element) => normalizeLabel($(element).text()) === wanted)
			.map((_, element) => squash($(element).next(value).text()))
			.get(),
	);
	return values.size === 1 ? [...values][0]! : '';
}

/** The text of `element`, squashed. An empty selection gives `''`. */
export function textOf(element: Selection): string {
	return squash(element.first().text());
}

/** The text of each `li` in `element`, squashed, with blanks dropped. */
export function listItems($: CheerioAPI, element: Selection): string[] {
	return element
		.find('li')
		.map((_, item) => squash($(item).text()))
		.get()
		.filter((item) => item !== '');
}

/** Sets `key` only when `value` is not blank, so an absent optional field is omitted rather than `null`. */
export function setIfPresent(target: Record<string, unknown>, key: string, value: string): void {
	if (value !== '') {
		target[key] = value;
	}
}
