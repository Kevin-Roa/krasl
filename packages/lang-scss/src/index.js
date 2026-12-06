import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileString } from 'sass';

/** @type {import('@krasl/krasl/language').LanguagePlugin} */
export default {
  id: 'scss',
  apiVersion: 1,
  resultType: 'string',
  transform({ source, file, host }) {
    if (host !== 'node') return { kind: 'error', message: 'SCSS compilation requires the Node compiler or a bundler' };
    const url = file.startsWith('file:') ? new URL(file) : pathToFileURL(resolve(file));
    try {
      const result = compileString(source, { url, syntax: 'scss' });
      const dependencies = result.loadedUrls.filter((dep) => dep.protocol === 'file:' && dep.href !== url.href).map(fileURLToPath);
      return { kind: 'value', value: result.css, dependencies };
    } catch (error) {
      const inEmbed = !error.span?.url || error.span.url.href === url.href;
      return { kind: 'error', message: inEmbed ? error.sassMessage || error.message : error.message, offset: inEmbed ? error.span?.start.offset : 0 };
    }
  },
};
