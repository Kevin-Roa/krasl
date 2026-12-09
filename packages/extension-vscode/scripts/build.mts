// Bundles the extension client and the language server (with the Krasl compiler inside) into dist/.
//
// Run via the build, build:dev, or watch workspace script.
import * as esbuild from 'esbuild';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const krasl = path.resolve(root, '../krasl/dist/node/src/compiler');
const watch = process.argv.includes('--watch');
const dev = watch || process.argv.includes('--dev');

fs.rmSync(path.join(root, 'dist'), { recursive: true, force: true });

const common: esbuild.BuildOptions = {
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
    'krasl-config-loader': path.join(krasl, '../config/load.js'),
  },
  // the compiler is ESM; `import.meta.url` only feeds optional file-system helpers
  define: { 'import.meta.url': '__krasl_import_meta_url' },
  banner: { js: 'var __krasl_import_meta_url = require("url").pathToFileURL(__filename).href;' },
};

const builds: esbuild.BuildOptions[] = [
  { ...common, entryPoints: { extension: 'src/client/extension.ts' }, outdir: 'dist', external: ['vscode'] },
  { ...common, entryPoints: { server: 'src/server/server.ts' }, outdir: 'dist' },
];

if (watch) {
  for (const b of builds) await (await esbuild.context(b)).watch();
} else {
  await Promise.all(builds.map((b) => esbuild.build(b)));
}
