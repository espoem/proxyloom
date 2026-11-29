// Commit bodies are unwrapped paragraphs (house style), so only the header length is enforced.
export default {
  extends: ['@commitlint/config-conventional'],
  rules: { 'body-max-line-length': [0], 'footer-max-line-length': [0] },
};
