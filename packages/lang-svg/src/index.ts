import type { LanguagePlugin } from '@krasl/krasl/language';
import { SaxesParser } from 'saxes';
import type { SaxesTagNS } from 'saxes';

const plugin: LanguagePlugin = {
  id: 'svg',
  apiVersion: 1,
  resultType: 'string',
  syntax: { scan: 'markup', extensions: ['.svg'] },
  transform({ source }) {
    const parser = new SaxesParser({ xmlns: true });
    const elements: { root?: SaxesTagNS } = {};
    parser.on('opentag', (tag) => { elements.root ??= tag; });
    parser.on('doctype', () => { throw new Error('DOCTYPE declarations are not supported in SVG embeds'); });
    try {
      parser.write(source).close();
      const { root } = elements;
      if (root?.local !== 'svg' || (root.uri !== '' && root.uri !== 'http://www.w3.org/2000/svg')) {
        return { kind: 'error', message: 'expected an SVG root element' };
      }
      return { kind: 'value', value: source };
    } catch (error) {
      return { kind: 'error', message: error instanceof Error ? error.message : String(error), offset: parser.position };
    }
  },
};

export default plugin;
