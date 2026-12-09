import { describe, expect, it } from 'vitest';
import { parseIngestTarget } from './ingest.js';

describe('parseIngestTarget', () => {
	it('returns undefined when neither variable is set', () => {
		expect(parseIngestTarget({})).toBeUndefined();
		expect(parseIngestTarget({ INGEST_URL: ' ', INGEST_TOKEN: '' })).toBeUndefined();
	});

	it('reads a valid pair', () => {
		expect(parseIngestTarget({ INGEST_URL: 'http://ingest:8080', INGEST_TOKEN: 't' })).toEqual({
			url: 'http://ingest:8080',
			token: 't',
		});
	});

	it.each([
		['URL without a token', { INGEST_URL: 'http://ingest:8080' }],
		['token without a URL', { INGEST_TOKEN: 't' }],
		['a non-http URL', { INGEST_URL: 'file:///etc/passwd', INGEST_TOKEN: 't' }],
		['a token with a newline', { INGEST_URL: 'http://ingest', INGEST_TOKEN: 'a\nb' }],
		['a token with a C1 control', { INGEST_URL: 'http://ingest', INGEST_TOKEN: 'a\u0085b' }],
		['a whitespace-only token', { INGEST_URL: 'http://ingest', INGEST_TOKEN: '   ' }],
	])('refuses %s without echoing the token', (_name, env) => {
		expect(() => parseIngestTarget(env)).toThrow(RangeError);
		expect(() => parseIngestTarget(env)).not.toThrow(/secret|a\nb/);
	});
});
