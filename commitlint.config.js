// Commit bodies are unwrapped paragraphs (house style), so only the header length is enforced. The limit is 120, not
// 100: the pushed squash header of #26 is 111 characters and pushed history is never rewritten.
export default {
	extends: ['@commitlint/config-conventional'],
	rules: {
		'body-max-line-length': [0],
		'footer-max-line-length': [0],
		'header-max-length': [2, 'always', 120],
		// Acronym-led subjects ("AWS ...") are fine; only the cased forms are refused.
		'subject-case': [2, 'never', ['start-case', 'pascal-case', 'upper-case']],
	},
};
