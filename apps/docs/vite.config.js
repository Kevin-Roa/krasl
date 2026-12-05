import { defineConfig } from 'vite';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import krasl from '@krasl/plugin-vite';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const examplesDir = join(repo, 'examples');

// Runs every example once at build time so the gallery can show real output (CPython, R and Lua included).
/** @returns {import('vite').Plugin} */
function exampleOutputs() {
  const id = 'virtual:krasl-example-outputs';
  /** @type {Record<string, string | null> | null} */
  let cache = null;
  return {
    name: 'krasl-example-outputs',
    resolveId: (s) => (s === id ? '\0' + id : null),
    load(s) {
      if (s !== '\0' + id) return null;
      if (!cache) {
        cache = {};
        for (const f of readdirSync(examplesDir).filter((x) => x.endsWith('.krasl'))) {
          const r = spawnSync(process.execPath, [join(repo, 'packages', 'krasl', 'bin', 'krasl.js'), join(examplesDir, f)], {
            cwd: examplesDir, encoding: 'utf8', timeout: 60000,
          });
          cache[f] = r.status === 0 ? r.stdout : null;
        }
      }
      return `export default ${JSON.stringify(cache)};`;
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [krasl(), exampleOutputs()],
  server: { fs: { allow: [repo] } },
});
