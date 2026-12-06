import { SaxesParser } from 'saxes';

/** @type {import('@krasl/krasl/language').LanguagePlugin} */
export default {
  id: 'svg',
  apiVersion: 1,
  resultType: 'string',
  transform({ source }) {
    const parser = new SaxesParser({ xmlns: true });
    let root;
    parser.on('opentag', (tag) => { root ??= tag; });
    parser.on('doctype', () => { throw new Error('DOCTYPE declarations are not supported in SVG embeds'); });
    try {
      parser.write(source).close();
      if (root?.local !== 'svg' || (root.uri !== '' && root.uri !== 'http://www.w3.org/2000/svg')) {
        return { kind: 'error', message: 'expected an SVG root element' };
      }
      return { kind: 'value', value: source };
    } catch (error) {
      return { kind: 'error', message: error.message, offset: parser.position };
    }
  },
};
