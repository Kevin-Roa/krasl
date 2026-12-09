#!/usr/bin/env node
// Bundles the Krasl documentation (apps/docs/content/*.md) and the example
// programs (examples/*.krasl) into this package, so the published server can
// serve them without access to the monorepo.
//
//   node dist/scripts/copy-docs.js
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const repoRoot = resolve(pkgDir, '..', '..');

/** Copy every file in `from` whose name ends with `ext` into `to` (replacing `to`). */
function copyFlat(from: string, to: string, ext: string): number {
  if (!existsSync(from)) throw new Error(`copy-docs: source directory not found: ${from}`);
  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  let n = 0;
  for (const name of readdirSync(from).sort()) {
    if (!name.endsWith(ext)) continue;
    cpSync(join(from, name), join(to, name));
    n++;
  }
  return n;
}

const docs = copyFlat(join(repoRoot, 'apps', 'docs', 'content'), join(pkgDir, 'docs'), '.md');
const examples = copyFlat(join(repoRoot, 'examples'), join(pkgDir, 'examples'), '.krasl');
console.log(`@krasl/mcp: bundled ${docs} docs pages and ${examples} examples`);
