import type { LanguagePlugin } from '@krasl/krasl/language';
const plugin: LanguagePlugin = {
  id: 'mdx',
  apiVersion: 1,
  transform() { return { kind: 'error', message: 'MDX compilation requires the Node compiler or a bundler' }; },
};

export default plugin;
