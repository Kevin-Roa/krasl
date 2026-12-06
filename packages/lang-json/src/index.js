import { parse, printParseErrorCode } from 'jsonc-parser';

/** @type {import('@krasl/krasl/language').LanguagePlugin} */
const json = {
  id: 'json',
  apiVersion: 1,
  transform({ source }) {
    try {
      return { kind: 'value', value: JSON.parse(source) };
    } catch (error) {
      // V8 omits the location on some errors. The fallback parser runs only on invalid JSON.
      const errors = [];
      parse(source, errors, { disallowComments: true, allowTrailingComma: false });
      const issue = errors[0];
      return {
        kind: 'error',
        message: issue ? `invalid JSON (${printParseErrorCode(issue.error)})` : error.message.split('\n')[0],
        offset: issue?.offset,
      };
    }
  },
};

export default json;
