// Vite resolves Node-only packages to their diagnostic entries in the browser.
// The compiler invokes loaders only for embeds it encounters.
/** @typedef {import('@krasl/krasl/language').LanguagePlugin} LanguagePlugin */

/**
 * @param {string} id
 * @param {() => Promise<{ default: LanguagePlugin }>} importer
 * @param {Pick<LanguagePlugin, 'aliases' | 'resultType'>} [metadata]
 * @returns {LanguagePlugin}
 */
function lazyLanguage(id, importer, metadata = {}) {
  return {
    id, apiVersion: 1, ...metadata,
    async load() {
      const { default: plugin } = await importer();
      return plugin.transform ?? plugin.load();
    },
  };
}

/** @type {readonly import('@krasl/krasl/language').LanguagePlugin[]} */
export const languagePlugins = [
  lazyLanguage('css', () => import('@krasl/lang-css'), { resultType: 'string' }),
  lazyLanguage('scss', () => import('@krasl/lang-scss'), { resultType: 'string' }),
  lazyLanguage('html', () => import('@krasl/lang-html'), { resultType: 'string' }),
  lazyLanguage('json', () => import('@krasl/lang-json')),
  lazyLanguage('yaml', () => import('@krasl/lang-yaml'), { aliases: ['yml'] }),
  lazyLanguage('toml', () => import('@krasl/lang-toml')),
  lazyLanguage('md', () => import('@krasl/lang-md'), { aliases: ['markdown'], resultType: 'string' }),
  lazyLanguage('mdx', () => import('@krasl/lang-mdx')),
  lazyLanguage('svg', () => import('@krasl/lang-svg'), { resultType: 'string' }),
];
