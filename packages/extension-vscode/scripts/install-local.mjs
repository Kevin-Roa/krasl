// Installs the packaged .vsix into the local VS Code (`code --install-extension <vsix> --force`).
// Set KRASL_CODE_CLI to use another CLI (e.g. `code-insiders`, `cursor`, `codium`).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const vsix = path.join(root, `krasl-vscode-${version}.vsix`);
if (!fs.existsSync(vsix)) {
  console.error(`${path.basename(vsix)} not found: run \`npm run package\` first`);
  process.exit(1);
}
const cli = process.env.KRASL_CODE_CLI || 'code';
const r = spawnSync(cli, ['--install-extension', vsix, '--force'], { stdio: 'inherit', shell: process.platform === 'win32' });
process.exit(r.status ?? 1);
