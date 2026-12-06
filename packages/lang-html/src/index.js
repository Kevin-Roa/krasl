import { parseFragment } from 'parse5';

/** @type {import('@krasl/krasl/language').LanguagePlugin} */
export default {
  id: 'html',
  apiVersion: 1,
  resultType: 'string',
  transform({ source }) {
    let issue;
    parseFragment(source, { onParseError(error) { issue ??= error; } });
    if (issue) return { kind: 'error', message: issue.code, offset: issue.startOffset };
    return { kind: 'value', value: source };
  },
};
