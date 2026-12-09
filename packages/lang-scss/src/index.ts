import type { LanguagePlugin } from '@krasl/krasl/language';
import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileString, Exception } from 'sass';

function canonicalPath(url: URL) {
  const file = fileURLToPath(url);
  try { return realpathSync.native(file); } catch { /* the embedded source may be unsaved */ }
  try { return join(realpathSync.native(dirname(file)), basename(file)); } catch { return file; }
}

const pathKey = (file: string) => process.platform === 'win32' ? file.toLowerCase() : file;

const plugin: LanguagePlugin = {
  id: 'scss',
  apiVersion: 1,
  resultType: 'string',
  syntax: { scan: 'scss', extensions: ['.scss'] },
  transform({ source, file, host }) {
    if (host !== 'node') return { kind: 'error', message: 'SCSS compilation requires the Node compiler or a bundler' };
    const url = file.startsWith('file:') ? new URL(file) : pathToFileURL(resolve(file));
    const entry = pathKey(canonicalPath(url));
    try {
      const result = compileString(source, { url, syntax: 'scss' });
      const dependencies = new Map<string, string>();
      for (const dep of result.loadedUrls) {
        if (dep.protocol !== 'file:') continue;
        const path = canonicalPath(dep);
        const key = pathKey(path);
        if (key !== entry) dependencies.set(key, path);
      }
      return { kind: 'value', value: result.css, dependencies: [...dependencies.values()] };
    } catch (error) {
      if (!(error instanceof Exception)) return { kind: 'error', message: error instanceof Error ? error.message : String(error) };
      const errorUrl = error.span?.url;
      const inEmbed = !errorUrl || (errorUrl.protocol === 'file:' && pathKey(canonicalPath(errorUrl)) === entry);
      return { kind: 'error', message: inEmbed ? error.sassMessage || error.message : error.message, offset: inEmbed ? error.span?.start.offset : 0 };
    }
  },
};

export default plugin;
