import { describe, expect, it } from 'vitest';
import { startRotator } from './rotator-runtime.js';

describe('startRotator', () => {
	it('refuses to start without an upstream, so a platform run never crawls from its own address', async () => {
		await expect(startRotator({})).rejects.toThrow(/No upstream proxy configured/);
	});

	it('starts direct only when ROTATOR_ALLOW_DIRECT=true, on loopback and an ephemeral port', async () => {
		const rotator = await startRotator({ ROTATOR_ALLOW_DIRECT: 'true', ROTATOR_PORT: '9' });
		try {
			expect(rotator.url).toMatch(/^http:\/\/127\.0\.0\.1:[1-9][0-9]*$/);
			expect(rotator.url).not.toContain(':9');
		} finally {
			await rotator.close();
			await rotator.close();
		}
	});

	it('uses the Apify in-platform proxy variables as the upstream and keeps the password out of the summary', async () => {
		const password = 'p4ss/w0rd?#@secret';
		const rotator = await startRotator({
			APIFY_PROXY_HOSTNAME: 'proxy.apify.test',
			APIFY_PROXY_PORT: '8000',
			APIFY_PROXY_PASSWORD: password,
		});
		try {
			expect(rotator.summary).toContain('proxy.apify.test:8000');
			expect(rotator.summary).not.toContain('p4ss');
			expect(rotator.summary).not.toContain('secret');
			expect(rotator.url).not.toContain('secret');
		} finally {
			await rotator.close();
		}
	});

	it('rejects a half-configured Apify proxy without echoing the password', async () => {
		const error = await startRotator({ APIFY_PROXY_PASSWORD: 'hunter2-secret' }).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).not.toContain('hunter2');
	});
});
