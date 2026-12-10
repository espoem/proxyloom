// Commit bodies are unwrapped paragraphs (house style), so only the header length is enforced.
export default {
	extends: ['@commitlint/config-conventional'],
	rules: {
		'body-max-line-length': [0],
		'footer-max-line-length': [0],
		// Acronym-led subjects ("AWS ...") are fine; only the cased forms are refused.
		'subject-case': [2, 'never', ['start-case', 'pascal-case', 'upper-case']],
	},
};
