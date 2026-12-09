import type { LanguagePlugin } from '@krasl/krasl/language';
import MarkdownIt from 'markdown-it';

const markdown = new MarkdownIt('commonmark', { html: false });

const plugin: LanguagePlugin = {
  id: 'md',
  aliases: ['markdown'],
  apiVersion: 1,
  resultType: 'string',
  syntax: { scan: 'md', extensions: ['.md', '.markdown'] },
  transform({ source }) {
    return { kind: 'value', value: markdown.render(source) };
  },
};

export default plugin;
