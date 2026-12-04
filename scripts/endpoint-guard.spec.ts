import { assertLocalEndpoint } from './endpoint-guard.ts';

describe('assertLocalEndpoint', () => {
	it('accepts localhost and 127.0.0.1 with a port', () => {
		for (const endpoint of ['http://localhost:4566', 'http://127.0.0.1:4566/', 'http://localhost:1']) {
			expect(() => assertLocalEndpoint(endpoint, false)).not.toThrow();
		}
	});

	it('refuses remote hosts and userinfo, path, scheme and look-alike bypasses', () => {
		for (const endpoint of [
			'https://cognito-idp.eu-north-1.amazonaws.com',
			'http://localhost@evil.example:4566',
			'http://localhost:4566@evil.example',
			'http://localhost.evil.example:4566',
			'http://evil.example/localhost:4566',
			'https://localhost:4566',
			'http://localhost:4566/path',
			'http://localhost',
			'http://[::1]:4566',
			'',
		]) {
			expect(() => assertLocalEndpoint(endpoint, false)).toThrow('AWS_ENDPOINT_URL must point at a local floci');
		}
	});

	it('lets an explicit opt-in use a remote endpoint', () => {
		expect(() => assertLocalEndpoint('https://cognito-idp.eu-north-1.amazonaws.com', true)).not.toThrow();
	});
});
