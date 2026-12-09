import type { LanguagePlugin } from '@krasl/krasl/language';
const plugin: LanguagePlugin = {
  id: 'scss',
  apiVersion: 1,
  transform() { return { kind: 'error', message: 'SCSS compilation requires the Node compiler or a bundler' }; },
};

export default plugin;
