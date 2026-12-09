// Vite resolves Node-only packages to their diagnostic entries in the browser.
// The compiler invokes loaders only for embeds it encounters.
import type { LanguagePlugin } from '@krasl/krasl/language';

function lazyLanguage(id: string, importer: () => Promise<{ default: LanguagePlugin }>, metadata: Pick<LanguagePlugin, 'aliases' | 'resultType' | 'syntax'> = {}): LanguagePlugin {
  return {
    id, apiVersion: 1, ...metadata,
    async load() {
      const { default: plugin } = await importer();
      return plugin.transform ?? plugin.load();
    },
  };
}

export const languagePlugins: readonly LanguagePlugin[] = [
  lazyLanguage('css', () => import('@krasl/lang-css'), { resultType: 'string', syntax: { scan: 'css', extensions: ['.css'] } }),
  lazyLanguage('scss', () => import('@krasl/lang-scss'), { resultType: 'string', syntax: { scan: 'scss', extensions: ['.scss'] } }),
  lazyLanguage('html', () => import('@krasl/lang-html'), { resultType: 'string', syntax: { scan: 'markup', extensions: ['.html'] } }),
  lazyLanguage('json', () => import('@krasl/lang-json'), { syntax: { scan: 'json', extensions: ['.json'] } }),
  lazyLanguage('yaml', () => import('@krasl/lang-yaml'), { aliases: ['yml'], syntax: { scan: 'yaml', extensions: ['.yaml', '.yml'] } }),
  lazyLanguage('toml', () => import('@krasl/lang-toml'), { syntax: { scan: 'toml', extensions: ['.toml'] } }),
  lazyLanguage('md', () => import('@krasl/lang-md'), { aliases: ['markdown'], resultType: 'string', syntax: { scan: 'md', extensions: ['.md', '.markdown'] } }),
  lazyLanguage('mdx', () => import('@krasl/lang-mdx'), { syntax: { scan: 'mdx', extensions: ['.mdx'] } }),
  lazyLanguage('svg', () => import('@krasl/lang-svg'), { resultType: 'string', syntax: { scan: 'markup', extensions: ['.svg'] } }),
];
