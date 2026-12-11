import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { medicineRecordV1Schema, providerRecordV1Schema, type JsonSchema } from '@espoem/proxyloom-contracts';
import { describe, expect, it } from 'vitest';

interface View {
	transformation: { fields: string[] };
	display: { properties: Record<string, unknown> };
}

const spec = JSON.parse(readFileSync(join(import.meta.dirname, '..', '.actor', 'actor.json'), 'utf8')) as {
	environmentVariables?: Record<string, string>;
	storages: { dataset: { views: Record<string, View> } };
};
const propertiesOf = (schema: JsonSchema): string[] => Object.keys((schema as { properties: object }).properties);

describe('the dataset views of the Actor cover both Sources', () => {
	it.each([
		['places', providerRecordV1Schema],
		['medicines', medicineRecordV1Schema],
	] as [string, JsonSchema][])('the %s view shows only fields its contract has', (name, schema) => {
		const view = spec.storages.dataset.views[name];
		expect(view).toBeDefined();
		const known = propertiesOf(schema);
		const shown = view?.transformation.fields ?? [];
		expect(shown.length).toBeGreaterThan(0);
		expect(shown.filter((field) => !known.includes(field))).toEqual([]);
		expect(Object.keys(view?.display.properties ?? {}).filter((field) => !shown.includes(field))).toEqual([]);
	});
});

// Both Sources refuse the free plan's datacenter proxy: nrpzs.uzis.cz drops the CONNECT and EMA answers 403 (deploy 6,
// 2026-12-11). A Czech residential exit fetched both (probe run ofld5yyhKfbwE0vzP). `apify push` sets these variables
// on the version, and the next build picks them up (ADR 0004).
describe('the platform run reaches the Sources', () => {
	it('asks Apify Proxy for a Czech residential exit', () =>
		expect(spec.environmentVariables?.['APIFY_PROXY_USERNAME']).toBe('groups-RESIDENTIAL,country-CZ'));
});
