import {
	checkDestinationPolicy,
	checkResolvedAddresses,
	formatAuthority,
	normalizeHost,
} from './destination-policy.js';

describe('host and bucket normalization', () => {
	it('normalizes hostnames, trailing dots, case, and IPv6 brackets', () => {
		expect(normalizeHost('EXAMPLE.COM.')).toBe('example.com');
		expect(normalizeHost('[::1]')).toBe('::1');
		expect(normalizeHost('[FE80::1]')).toBe('fe80::1');
		expect(normalizeHost('127.0.0.1')).toBe('127.0.0.1');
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

describe('IPv6 transition forms and hostnames (F6)', () => {
	const blocked: Array<[string, string]> = [
		['IPv4-compatible loopback', '::127.0.0.1'],
		['IPv4-compatible loopback (hex)', '::7f00:1'],
		['IPv4-compatible metadata', '::169.254.169.254'],
		['IPv4-compatible 0.0.0.2', '::2'],
		['SIIT loopback', '::ffff:0:127.0.0.1'],
		['SIIT loopback (hex)', '::ffff:0:7f00:1'],
		['NAT64 loopback', '64:ff9b::7f00:1'],
		['NAT64 loopback (dotted)', '64:ff9b::127.0.0.1'],
		['NAT64 metadata', '64:ff9b::a9fe:a9fe'],
		['NAT64 metadata (bracketed)', '[64:ff9b::169.254.169.254]'],
		['local-use NAT64 loopback (RFC 8215)', '64:ff9b:1::127.0.0.1'],
		['local-use NAT64 metadata (RFC 8215)', '64:ff9b:1::169.254.169.254'],
		['local-use NAT64 metadata, RFC 6052 /48 layout', '64:ff9b:1:a9fe:a9:fe00:0:0'],
		['6to4 loopback', '2002:7f00:1::'],
		['6to4 metadata', '2002:a9fe:a9fe::1'],
		['6to4 unspecified net', '2002:0:1::'],
		['site-local fec0::/10', 'fec0::1'],
		['site-local upper edge', 'feff::1'],
		['unique-local fc00::/7', 'fc00::1'],
		['unique-local fd', 'fd12:3456:789a::1'],
		['hostname ip6-localhost', 'ip6-localhost'],
		['hostname ip6-loopback', 'ip6-loopback'],
		['hostname ip6-loopback with dot and case', 'IP6-Loopback.'],
	];

	it.each(blocked)('refuses %s (%s)', (_name, host) => {
		expect(checkDestinationPolicy(host, false).allowed).toBe(false);
	});

	const allowed: Array<[string, string]> = [
		['IPv4-compatible public', '::8.8.8.8'],
		['NAT64 public', '64:ff9b::808:808'],
		['local-use NAT64 public', '64:ff9b:1:808:8:800:808:808'],
		['6to4 public', '2002:808:808::1'],
		['global unicast', '2606:4700:4700::1111'],
		['just outside fc00::/7', 'fe00::1'],
		['just outside fec0::/10', 'ff02::1'],
	];

	it.each(allowed)('permits %s (%s)', (_name, host) => {
		expect(checkDestinationPolicy(host, false)).toEqual({ allowed: true });
	});

	it('permits the transition forms when allowPrivateTargets is true', () => {
		expect(checkDestinationPolicy('64:ff9b::7f00:1', true)).toEqual({ allowed: true });
	});
});

describe('checkResolvedAddresses (F2)', () => {
	it('refuses when any resolved address is blocked', () => {
		expect(checkResolvedAddresses(['93.184.216.34', '127.0.0.1'], false).allowed).toBe(false);
		expect(checkResolvedAddresses(['169.254.169.254'], false).allowed).toBe(false);
		expect(checkResolvedAddresses(['2606:4700::1111', '64:ff9b::7f00:1'], false).allowed).toBe(false);
	});

	it('permits an all-public set and any set when private targets are allowed', () => {
		expect(checkResolvedAddresses(['93.184.216.34', '2606:4700::1111'], false)).toEqual({ allowed: true });
		expect(checkResolvedAddresses(['127.0.0.1'], true)).toEqual({ allowed: true });
	});

	it('refuses an empty address set', () => {
		expect(checkResolvedAddresses([], false).allowed).toBe(false);
	});
});

describe('normalizeHost trailing dots', () => {
	it('strips trailing dots without slowing down on many of them', () => {
		const started = performance.now();
		expect(normalizeHost(`example.com${'.'.repeat(50_000)}`)).toBe('example.com');
		expect(performance.now() - started).toBeLessThan(200);
	});
});
