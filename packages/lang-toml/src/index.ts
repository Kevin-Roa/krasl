import type { LanguagePlugin, LanguageValue } from '@krasl/krasl/language';
import { parse, TomlDate, TomlError } from 'smol-toml';
import type { TomlValue } from 'smol-toml';

function toValue(value: TomlValue): LanguageValue {
  if (value instanceof TomlDate) return value.toISOString();
  if (Array.isArray(value)) return value.map(toValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toValue(item)]));
  return value;
}

const plugin: LanguagePlugin = {
  id: 'toml',
  apiVersion: 1,
  syntax: { scan: 'toml', extensions: ['.toml'] },
  transform({ source }) {
    try {
      return { kind: 'value', value: toValue(parse(source, { integersAsBigInt: 'asNeeded' })) };
    } catch (error) {
      const offset = error instanceof TomlError
        ? source.split('\n').slice(0, error.line - 1).reduce((sum, line) => sum + line.length + 1, error.column - 1)
        : undefined;
      return { kind: 'error', message: error instanceof Error ? error.message : String(error), offset };
    }
  },
};

export default plugin;
