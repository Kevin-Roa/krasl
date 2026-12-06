import MarkdownIt from 'markdown-it';

const markdown = new MarkdownIt('commonmark', { html: false });

/** @type {import('@krasl/krasl/language').LanguagePlugin} */
export default {
  id: 'md',
  aliases: ['markdown'],
  apiVersion: 1,
  resultType: 'string',
  transform({ source }) {
    return { kind: 'value', value: markdown.render(source) };
  },
};
