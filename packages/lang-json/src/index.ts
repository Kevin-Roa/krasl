import { parse, printParseErrorCode } from 'jsonc-parser';
import type { ParseError } from 'jsonc-parser';
import type { LanguagePlugin, LanguageValue } from '@krasl/krasl/language';

const json: LanguagePlugin = {
  id: 'json',
  apiVersion: 1,
  syntax: { scan: 'json', extensions: ['.json'] },
  transform({ source }) {
    try {
      return { kind: 'value', value: JSON.parse(source) as LanguageValue };
    } catch (error) {
      // V8 omits the location on some errors. The fallback parser runs only on invalid JSON.
      const errors: ParseError[] = [];
      parse(source, errors, { disallowComments: true, allowTrailingComma: false });
      const issue = errors[0];
      return {
        kind: 'error',
        message: issue ? `invalid JSON (${printParseErrorCode(issue.error)})` : (error instanceof Error ? error.message : String(error)).split('\n')[0],
        offset: issue?.offset,
      };
    }
  },
};

export default json;
