import { redactCredentialsInText } from './logger.js';

describe('redactCredentialsInText', () => {
	const cases: Array<{ name: string; text: string; secrets: string[]; keeps: string[] }> = [
		{
			name: 'password containing / and +',
			text: 'Invalid upstream URL: http://auto:ab/cd+ef@proxy:8000',
			secrets: ['auto', 'ab/cd', 'cd+ef'],
			keeps: ['proxy:8000'],
		},
		{
			name: 'percent-encoded password',
			text: 'failed http://u:p%40ss@h:1 now',
			secrets: ['u:p', 'p%40ss'],
			keeps: ['h:1', 'now'],
		},
		{
			name: 'password containing ? # = : @',
			text: 'x https://user:a?b#c=d:e@f@egress.local:8443/path y',
			secrets: ['user', 'a?b', 'c=d', 'd:e', 'f@egress'],
			keeps: ['egress.local:8443', ' y'],
		},
		{
			name: 'quoted URL in a JSON-like message',
			text: 'target "http://auto:ab/cd+ef@proxy:8000" bad',
			secrets: ['auto', 'cd+ef'],
			keeps: ['proxy:8000'],
		},
		{ name: 'bare userinfo', text: 'user:hunter2@host.example refused', secrets: ['hunter2'], keeps: ['host.example'] },
	];

	it.each(cases)('redacts $name', ({ text, secrets, keeps }) => {
		const redacted = redactCredentialsInText(text);
		for (const secret of secrets) {
			expect(redacted, `leaked ${secret}`).not.toContain(secret);
		}
		for (const keep of keeps) {
			expect(redacted).toContain(keep);
		}
		expect(redacted).toContain('[REDACTED]@');
	});

	it('leaves text without credentials untouched', () => {
		expect(redactCredentialsInText('GET http://example.com/a?b=c failed')).toBe('GET http://example.com/a?b=c failed');
	});
});

describe('redactCredentialsInText performance', () => {
	it.each([
		['many scheme-like characters', 'A'.repeat(50_000)],
		['many dots and colons', `${'a:'.repeat(25_000)}x`],
		['a scheme with no @', `http://${'a'.repeat(50_000)}`],
	])('stays linear on %s', (_name, text) => {
		const started = performance.now();
		redactCredentialsInText(text);
		expect(performance.now() - started).toBeLessThan(200);
	});
});
