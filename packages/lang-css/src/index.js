import { parse } from 'css-tree';

/** @type {import('@krasl/krasl/language').LanguagePlugin} */
export default {
  id: 'css',
  apiVersion: 1,
  resultType: 'string',
  transform({ source }) {
    try {
      parse(source, { onParseError(error) { throw error; } });
      return { kind: 'value', value: source };
    } catch (error) {
      return { kind: 'error', message: error.message, offset: error.offset };
    }
  },
};
