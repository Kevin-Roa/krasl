import type { LanguagePlugin } from '@krasl/krasl/language';
import { parseFragment } from 'parse5';
import type { ParserError } from 'parse5';

const plugin: LanguagePlugin = {
  id: 'html',
  apiVersion: 1,
  resultType: 'string',
  syntax: { scan: 'markup', extensions: ['.html'] },
  transform({ source }) {
    const diagnostics: { first?: ParserError } = {};
    parseFragment(source, { onParseError(error) { diagnostics.first ??= error; } });
    const issue = diagnostics.first;
    if (issue) return { kind: 'error', message: issue.code, offset: issue.startOffset };
    return { kind: 'value', value: source };
  },
};

export default plugin;
