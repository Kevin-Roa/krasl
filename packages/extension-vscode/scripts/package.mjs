// Packages the extension as a .vsix (run `npm run build` first; `npm run package` does both).
//
// vsce rejects scoped npm names like `@krasl/extension-vscode` and would try to resolve
// workspace dependencies, so the extension is staged in a temporary folder with a rewritten
// package.json (name `krasl-vscode`, no scripts or devDependencies) and only the files the
// extension needs: everything it runs is bundled in dist/.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

const NAME = 'krasl-vscode';
const FILES = ['dist/extension.js', 'dist/server.js', 'syntaxes', 'language-configuration.json', 'icon.png', 'file-icon.svg', 'README.md', 'LICENSE', '.vscodeignore'];

for (const f of ['dist/extension.js', 'dist/server.js']) {
  if (!fs.existsSync(path.join(root, f))) { console.error(`missing ${f}: run \`npm run build\` first`); process.exit(1); }
}

const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'krasl-vsce-'));
try {
  for (const f of FILES) {
    const from = path.join(root, f);
    if (!fs.existsSync(from)) { console.warn(`skipping missing ${f}`); continue; }
    fs.cpSync(from, path.join(stage, f), { recursive: true });
  }
  const { scripts, devDependencies, dependencies, private: _private, ...rest } = pkg;
  void scripts; void devDependencies; void dependencies; void _private;
  const staged = { ...rest, name: NAME, publisher: pkg.publisher || 'krasl' };
  fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify(staged, null, 2) + '\n');

  const out = path.join(root, `${NAME}-${pkg.version}.vsix`);
  const vsce = path.join(path.dirname(require.resolve('@vscode/vsce/package.json')), 'vsce');
  const r = spawnSync(process.execPath, [vsce, 'package', '--no-dependencies', '--out', out], { cwd: stage, stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);

  const size = (fs.statSync(out).size / 1024).toFixed(0);
  console.log(`\n${path.relative(process.cwd(), out)} (${size} KB) - install with \`npm run install-local\``);
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
