import { formatSafeConfigSummary, loadConfig, parseHostRates, parseRateSpec } from './config.js';

const configError = (env: Record<string, string>): string => {
	try {
		loadConfig(env);
	} catch (error) {
		return String(error);
	}
	return '';
};

describe('parseRateSpec', () => {
	it('parses per-second, per-minute, and per-hour rates with optional burst', () => {
		expect(parseRateSpec('1/s')).toEqual({ rate: 1, periodMs: 1_000, burst: 1 });
		expect(parseRateSpec('10/m')).toEqual({ rate: 10, periodMs: 60_000, burst: 1 });
		expect(parseRateSpec('120/h:burst=4')).toEqual({ rate: 120, periodMs: 3_600_000, burst: 4 });
		expect(parseRateSpec('0.5/s', 2)).toEqual({ rate: 0.5, periodMs: 1_000, burst: 2 });
	});

	it('rejects malformed rate specs', () => {
		expect(() => parseRateSpec('fast')).toThrow(RangeError);
		expect(() => parseRateSpec('0/s')).toThrow(RangeError);
		expect(() => parseRateSpec('1/d')).toThrow(RangeError);
		expect(() => parseRateSpec('1/s:burst=0')).toThrow(RangeError);
	});
});

describe('parseHostRates', () => {
	it('parses comma-separated host=rate entries and normalizes hostnames to lowercase', () => {
		const map = parseHostRates('NRPZS.uzis.cz=1/s, ema.europa.eu=2/s:burst=3');
		expect(map.get('nrpzs.uzis.cz')).toEqual({ rate: 1, periodMs: 1_000, burst: 1 });
		expect(map.get('ema.europa.eu')).toEqual({ rate: 2, periodMs: 1_000, burst: 3 });
	});

	it('rejects entries missing host or rate', () => {
		expect(() => parseHostRates('nrpzs.uzis.cz')).toThrow(RangeError);
		expect(() => parseHostRates('=1/s')).toThrow(RangeError);
	});

	it.each(['nrpzs\u0001.uzis.cz=1/s', 'nrpzs\u0085.uzis.cz=1/s', 'nrpzs\u007f.uzis.cz=1/s', 'nrpzs uzis.cz=1/s'])(
		'rejects a host with whitespace or a control character (%j)',
		(value) => {
			expect(() => parseHostRates(value)).toThrow(RangeError);
		},
	);
});

describe('loadConfig', () => {
	it('uses safe defaults when environment is empty', () => {
		const config = loadConfig({});
		expect(config.host).toBe('127.0.0.1');
		expect(config.port).toBe(8080);
		expect(config.upstreams).toEqual([]);
		expect(config.allowDirectWhenEmpty).toBe(true);
		expect(config.allowPrivateTargets).toBe(false);
		expect(config.defaultRate).toEqual({ rate: 5, periodMs: 1_000, burst: 1 });
		expect(config.valkeyUrl).toBeUndefined();
	});

	it('parses explicit upstreams, per-host rates, default rate, and Valkey URL', () => {
		const config = loadConfig({
			ROTATOR_PORT: '9090',
			ROTATOR_UPSTREAMS: 'http://127.0.0.1:8881, http://127.0.0.1:8882',
			ROTATOR_RATE: 'nrpzs.uzis.cz=1/s,ema.europa.eu=3/m:burst=2',
			ROTATOR_DEFAULT_RATE: '2/s',
			ROTATOR_DEFAULT_BURST: '2',
			ROTATOR_VALKEY_URL: 'valkey://127.0.0.1:6379',
			ROTATOR_ALLOW_DIRECT: 'false',
			ROTATOR_ALLOW_PRIVATE_TARGETS: 'true',
		});

		expect(config.port).toBe(9090);
		expect(config.upstreams).toEqual(['http://127.0.0.1:8881', 'http://127.0.0.1:8882']);
		expect(config.hostRates.get('nrpzs.uzis.cz')).toEqual({ rate: 1, periodMs: 1_000, burst: 2 });
		expect(config.hostRates.get('ema.europa.eu')).toEqual({ rate: 3, periodMs: 60_000, burst: 2 });
		expect(config.defaultRate).toEqual({ rate: 2, periodMs: 1_000, burst: 2 });
		expect(config.valkeyUrl).toBe('valkey://127.0.0.1:6379');
		expect(config.allowDirectWhenEmpty).toBe(false);
		expect(config.allowPrivateTargets).toBe(true);
	});

	it('builds an Apify Proxy upstream from APIFY_PROXY_* env vars and never leaks the password', () => {
		const config = loadConfig({
			APIFY_PROXY_HOSTNAME: 'proxy.apify.local',
			APIFY_PROXY_PORT: '8000',
			APIFY_PROXY_PASSWORD: 'very-secret-apify-password',
		});

		expect(config.upstreams).toEqual(['http://auto:very-secret-apify-password@proxy.apify.local:8000']);
		const summary = formatSafeConfigSummary(config);
		expect(summary).toContain('http://proxy.apify.local:8000');
		expect(summary).not.toContain('very-secret-apify-password');
	});

	it('rejects partial Apify Proxy env configuration and invalid ports', () => {
		expect(() => loadConfig({ APIFY_PROXY_HOSTNAME: 'proxy.apify.local' })).toThrow(RangeError);
		expect(() => loadConfig({ ROTATOR_PORT: '70000' })).toThrow(RangeError);
		expect(() => loadConfig({ ROTATOR_ALLOW_DIRECT: 'maybe' })).toThrow(RangeError);
	});

	it('redacts credentials when ROTATOR_UPSTREAMS contains a malformed credentialed URL', () => {
		let thrown: unknown;
		try {
			loadConfig({ ROTATOR_UPSTREAMS: 'http://auto:leaked-secret-value@proxy.internal:8888:bad' });
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(RangeError);
		const message = thrown instanceof Error ? thrown.message : String(thrown);
		expect(message).not.toContain('leaked-secret-value');
	});

	it('reports the ROTATOR_UPSTREAMS index and no URL text for an unparsable upstream', () => {
		expect(() => loadConfig({ ROTATOR_UPSTREAMS: 'http://ok.local:1,http://auto:ab/cd+ef@proxy:8000' })).toThrow(
			'Invalid upstream URL at ROTATOR_UPSTREAMS index 1',
		);
	});

	it('rejects port-qualified ROTATOR_RATE hosts because budgets apply to the host across all ports', () => {
		expect(() => loadConfig({ ROTATOR_RATE: 'example.com:8443=1/s' })).toThrow(/across all ports/);
		expect(loadConfig({ ROTATOR_RATE: 'example.com=1/s' }).hostRates.has('example.com')).toBe(true);
	});

	it('never echoes credentials from ROTATOR_VALKEY_URL in a config error', () => {
		for (const url of ['ftp://user:s3cret@cache:21', 'redis://user:s3cret@cache:badport']) {
			let message = '';
			try {
				loadConfig({ ROTATOR_VALKEY_URL: url });
			} catch (error) {
				message = String(error);
			}
			expect(message).toContain('ROTATOR_VALKEY_URL');
			expect(message).not.toContain('s3cret');
		}
	});

	it('names the variable and the rule for out-of-range numbers, booleans and modes', () => {
		expect(() => loadConfig({ ROTATOR_PORT: '70000' })).toThrow(/ROTATOR_PORT.*at most 65535/s);
		expect(() => loadConfig({ ROTATOR_PORT: '-1' })).toThrow(/ROTATOR_PORT.*non-negative integer/s);
		expect(() => loadConfig({ ROTATOR_ALLOW_DIRECT: 'maybe' })).toThrow(/ROTATOR_ALLOW_DIRECT.*"true" or "false"/s);
		expect(() => loadConfig({ ROTATOR_RATE_LIMIT_MODE: 'burst' })).toThrow(
			/ROTATOR_RATE_LIMIT_MODE.*"wait" or "reject"/s,
		);
		expect(loadConfig({ ROTATOR_RATE_LIMIT_MODE: 'REJECT', ROTATOR_ALLOW_DIRECT: 'FALSE' })).toMatchObject({
			rateLimitMode: 'reject',
			allowDirectWhenEmpty: false,
		});
	});

	it('never echoes rate values in config errors', () => {
		const entry = configError({ ROTATOR_RATE: 'user:s3cret@host=bad' });
		expect(entry).toContain('ROTATOR_RATE entry at index 0');
		expect(entry).not.toContain('s3cret');
		const defaultRate = configError({ ROTATOR_DEFAULT_RATE: 's3cret/x' });
		expect(defaultRate).toContain('ROTATOR_DEFAULT_RATE');
		expect(defaultRate).not.toContain('s3cret');
		expect(configError({ ROTATOR_RATE: 'ok.example=1/s,s3cret=nope' })).not.toContain('s3cret');
	});
});
