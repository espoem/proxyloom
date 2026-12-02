import type { CheerioAPI } from 'cheerio';

/** Collapses every whitespace run (including NBSP) to one space and trims. A blank value comes back as `''`. */
export function squash(text: string): string {
	return text.replace(/\s+/g, ' ').trim();
}

/** The text of the first element with `data-field="name"`, squashed. */
export function field($: CheerioAPI, name: string): string {
	return squash($(`[data-field="${name}"]`).first().text());
}

/** The text of each `li` under `data-field="name"`, squashed. */
export function items($: CheerioAPI, name: string): string[] {
	return $(`[data-field="${name}"] li`)
		.map((_, element) => squash($(element).text()))
		.get();
}

/** Sets `key` only when `value` is not blank, so an absent optional field is omitted rather than `null`. */
export function setIfPresent(target: Record<string, unknown>, key: string, value: string): void {
	if (value !== '') {
		target[key] = value;
	}
}
