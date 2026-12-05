// Bundles the extension client and the language server (with the Krasl compiler inside) into dist/.
//
//   node scripts/build.mjs           # release: minified, no source maps
//   node scripts/build.mjs --dev     # source maps, not minified
//   node scripts/build.mjs --watch   # dev build, rebuilt on change
import * as esbuild from 'esbuild';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const krasl = path.resolve(root, '../krasl/src/compiler');
const watch = process.argv.includes('--watch');
const dev = watch || process.argv.includes('--dev');

fs.rmSync(path.join(root, 'dist'), { recursive: true, force: true });

/** @type {esbuild.BuildOptions} */
const common = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  minify: !dev,
  sourcemap: dev ? 'linked' : false,
  logLevel: 'info',
  absWorkingDir: root,
  // compiler internals that @krasl/krasl does not export
  alias: {
    'krasl-lexer': path.join(krasl, 'lexer.js'),
    'krasl-builtins': path.join(krasl, 'builtins-list.js'),
    'krasl-parser': path.join(krasl, 'parser.js'),
  },
  // the compiler is ESM; `import.meta.url` only feeds optional file-system helpers
  define: { 'import.meta.url': '__krasl_import_meta_url' },
  banner: { js: 'var __krasl_import_meta_url = require("url").pathToFileURL(__filename).href;' },
};

const builds = [
  { ...common, entryPoints: { extension: 'src/client/extension.ts' }, outdir: 'dist', external: ['vscode'] },
  { ...common, entryPoints: { server: 'src/server/server.ts' }, outdir: 'dist' },
];

if (watch) {
  for (const b of builds) await (await esbuild.context(b)).watch();
} else {
  await Promise.all(builds.map((b) => esbuild.build(b)));
}
