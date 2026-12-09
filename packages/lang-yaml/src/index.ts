import type { LanguagePlugin } from '@krasl/krasl/language';
import { parseDocument } from 'yaml';

const plugin: LanguagePlugin = {
  id: 'yaml',
  aliases: ['yml'],
  apiVersion: 1,
  syntax: { scan: 'yaml', extensions: ['.yaml', '.yml'] },
  transform({ source }) {
    const doc = parseDocument(source, { schema: 'core', uniqueKeys: true, stringKeys: true, prettyErrors: false });
    const problem = doc.errors[0] || doc.warnings[0];
    if (problem) return { kind: 'error', message: problem.message, offset: problem.pos[0] };
    return { kind: 'value', value: doc.toJS({ maxAliasCount: 0 }) };
  },
};

export default plugin;
