import { parse, TomlDate } from 'smol-toml';

function toValue(value) {
  if (value instanceof TomlDate) return value.toISOString();
  if (Array.isArray(value)) return value.map(toValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toValue(item)]));
  return value;
}

/** @type {import('@krasl/krasl/language').LanguagePlugin} */
export default {
  id: 'toml',
  apiVersion: 1,
  transform({ source }) {
    try {
      return { kind: 'value', value: toValue(parse(source, { integersAsBigInt: 'asNeeded' })) };
    } catch (error) {
      return { kind: 'error', message: error.message, offset: error.ptr };
    }
  },
};
