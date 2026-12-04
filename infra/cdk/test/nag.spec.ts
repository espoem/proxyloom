import { describe, expect, it } from 'vitest';
import { ACCEPTED, registerNag } from '../lib/nag.ts';
import { buildApp } from '../lib/proxyloom-app.ts';

const SHA = '0123456789abcdef0123456789abcdef01234567';

function build() {
	const app = buildApp({ imageTag: SHA });
	registerNag(app);
	return app;
}

describe('cdk-nag AwsSolutions', () => {
	// Two synths with the full rule pack take 30 s and more on a busy machine, so the default 5 s is far too short.
	it('finds nothing unacknowledged in any stack', { timeout: 180_000 }, () => {
		expect(() => build().synth()).not.toThrow();
	});

	it('gives every acknowledged rule a reason of a full sentence', () => {
		for (const rules of Object.values(ACCEPTED)) {
			for (const rule of rules) expect(rule.reason.length).toBeGreaterThan(40);
		}
	});

	it('is a gate: a rule that is not acknowledged would fail the synth', { timeout: 180_000 }, () => {
		const saved = ACCEPTED['proxyloom-demo']!.splice(0);
		try {
			expect(() => build().synth()).toThrow(/AwsSolutions/);
		} finally {
			ACCEPTED['proxyloom-demo']!.push(...saved);
		}
	});
});
