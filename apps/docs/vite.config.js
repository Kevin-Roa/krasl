import { defineConfig } from 'vite';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import krasl from '@krasl/plugin-vite';
import { languagePlugins } from './language-plugins.js';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const examplesDir = join(repo, 'examples');

// Runs every example once at build time so the gallery can show real output (CPython, R and Lua included).
// Each run gets KRASL_EXAMPLE_ARTIFACTS=<empty temp dir>; SVG files an example writes there become `images`.
// In builds each SVG is emitted as its own asset file (so the charts stay out of the JS bundle and load
// lazily through <img>); the dev server inlines them as data URLs.
/** @returns {import('vite').Plugin} */
function exampleOutputs() {
  const id = 'virtual:krasl-example-outputs';
  /** @type {Record<string, string | null> | null} */
  let cache = null;
  /** @type {Record<string, Array<{ name: string, svg: string }>>} */
  const images = {};
  let isBuild = false;
  return {
    name: 'krasl-example-outputs',
    configResolved(c) { isBuild = c.command === 'build'; },
    resolveId: (s) => (s === id ? '\0' + id : null),
    load(s) {
      if (s !== '\0' + id) return null;
      if (!cache) {
        cache = {};
        for (const f of readdirSync(examplesDir).filter((x) => x.endsWith('.krasl'))) {
          const artifacts = mkdtempSync(join(tmpdir(), 'krasl-example-'));
          try {
            const r = spawnSync(process.execPath, [join(repo, 'packages', 'krasl', 'bin', 'krasl.js'), join(examplesDir, f)], {
              cwd: examplesDir, encoding: 'utf8', timeout: 60000, env: { ...process.env, KRASL_EXAMPLE_ARTIFACTS: artifacts },
            });
            cache[f] = r.status === 0 ? r.stdout : null;
            const svgs = r.status === 0 ? readdirSync(artifacts).filter((x) => x.endsWith('.svg')).sort() : [];
            if (svgs.length) images[f] = svgs.map((name) => ({ name, svg: readFileSync(join(artifacts, name), 'utf8') }));
          } finally {
            rmSync(artifacts, { recursive: true, force: true });
          }
        }
      }
      const entries = Object.entries(images).map(([f, list]) => `${JSON.stringify(f)}: [${list.map(({ name, svg }) => {
        let url;
        if (isBuild) {
          const ref = this.emitFile({ type: 'asset', name: f.replace(/\.krasl$/, '') + '-' + name, source: svg });
          url = `import.meta.ROLLUP_FILE_URL_${ref}`;
        } else url = JSON.stringify('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg));
        return `{ name: ${JSON.stringify(name)}, url: ${url} }`;
      }).join(', ')}]`);
      return `export default ${JSON.stringify(cache)};
export const images = { ${entries.join(', ')} };`;
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [krasl({ languagePlugins }), exampleOutputs()],
  optimizeDeps: {
    // Pre-optimize dependencies behind the playground's lazy compiler and format imports.
    // Discovering them after the page loads can make Vite reload while a program is running.
    include: [
      '@krasl/krasl > @krasl/lang-jsx > sucrase',
      '@krasl/krasl > wasmoon',
      '@krasl/lang-css > css-tree',
      '@krasl/lang-html > parse5',
      '@krasl/lang-json > jsonc-parser',
      '@krasl/lang-md > markdown-it',
      '@krasl/lang-svg > saxes',
      '@krasl/lang-toml > smol-toml',
      '@krasl/lang-yaml > yaml',
    ],
  },
  server: { fs: { allow: [repo] } },
});
