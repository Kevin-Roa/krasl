import type { LanguagePlugin } from '@krasl/krasl/language';
import { parse } from 'css-tree';

const plugin: LanguagePlugin = {
  id: 'css',
  apiVersion: 1,
  resultType: 'string',
  syntax: { scan: 'css', extensions: ['.css'] },
  transform({ source }) {
    try {
      parse(source, { onParseError(error) { throw error; } });
      return { kind: 'value', value: source };
    } catch (error) {
      const offset = error instanceof Error && 'offset' in error && typeof error.offset === 'number' ? error.offset : undefined;
      return { kind: 'error', message: error instanceof Error ? error.message : String(error), offset };
    }
  },
};

export default plugin;
