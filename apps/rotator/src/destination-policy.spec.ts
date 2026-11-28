import { checkDestinationPolicy, formatAuthority, normalizeBucketKey, normalizeHost } from './destination-policy.js';

describe('host and bucket normalization', () => {
	it('normalizes hostnames, trailing dots, case, and IPv6 brackets', () => {
		expect(normalizeHost('EXAMPLE.COM.')).toBe('example.com');
		expect(normalizeHost('[::1]')).toBe('::1');
		expect(normalizeHost('[FE80::1]')).toBe('fe80::1');
		expect(normalizeHost('127.0.0.1')).toBe('127.0.0.1');
	});

	it('normalizes bucket keys identically across HTTP and CONNECT default ports', () => {
		expect(normalizeBucketKey('example.com', 80)).toBe('example.com');
		expect(normalizeBucketKey('EXAMPLE.COM.', 443)).toBe('example.com');
		expect(normalizeBucketKey('example.com', 8080)).toBe('example.com:8080');
		expect(normalizeBucketKey('[::1]', 443)).toBe('::1');
		expect(normalizeBucketKey('::1', 8443)).toBe('[::1]:8443');
	});

	it('re-brackets IPv6 literals when formatting authorities', () => {
		expect(formatAuthority('::1', 443)).toBe('[::1]:443');
		expect(formatAuthority('[::1]', 8443)).toBe('[::1]:8443');
		expect(formatAuthority('example.com', 443)).toBe('example.com:443');
		expect(formatAuthority('127.0.0.1', 8080)).toBe('127.0.0.1:8080');
	});
});

describe('checkDestinationPolicy', () => {
	it('refuses loopback, link-local (including cloud metadata), and unspecified targets by default', () => {
		const blocked = [
			'127.0.0.1',
			'127.255.255.254',
			'localhost',
			'sub.localhost',
			'localhost.',
			'::1',
			'[::1]',
			'0:0:0:0:0:0:0:1',
			'::ffff:127.0.0.1',
			'::ffff:7f00:1',
			'169.254.169.254',
			'169.254.0.1',
			'::ffff:169.254.169.254',
			'fe80::1',
			'[fe80::1%eth0]',
			'febf::1234',
			'0.0.0.0',
			'0.1.2.3',
			'::',
			'[::]',
			'::ffff:0.0.0.0',
		];

		for (const host of blocked) {
			const result = checkDestinationPolicy(host, false);
			expect(result.allowed, `expected ${host} to be refused`).toBe(false);
		}
	});

	it('permits public hostnames and public IP addresses by default', () => {
		const allowed = ['nrpzs.uzis.cz', 'ema.europa.eu', '93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'];
		for (const host of allowed) {
			expect(checkDestinationPolicy(host, false)).toEqual({ allowed: true });
		}
	});

	it('permits private targets when allowPrivateTargets is true', () => {
		expect(checkDestinationPolicy('127.0.0.1', true)).toEqual({ allowed: true });
		expect(checkDestinationPolicy('::1', true)).toEqual({ allowed: true });
		expect(checkDestinationPolicy('169.254.169.254', true)).toEqual({ allowed: true });
		expect(checkDestinationPolicy('0.0.0.0', true)).toEqual({ allowed: true });
	});
});
