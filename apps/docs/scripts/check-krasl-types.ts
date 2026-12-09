// Checks the site's Krasl sources (part of `npm run typecheck`):
//   1. every function declaration (`fn name(...)`, exported or nested) annotates all of its
//      parameters and its return type (a convention of this site);
//   2. the Krasl type checker (@krasl/krasl/types) reports no errors and no warnings. Types shared
//      with the TypeScript code come from src/types.ts through `use ts "./types.ts" { type X }`.
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@krasl/krasl/compiler';
import type { Program, Statement } from '@krasl/krasl/compiler';
import { createLanguageRegistry } from '@krasl/krasl/language';
import { checkFile, createNodeHost } from '@krasl/krasl/types/node';
import { languagePlugins } from '../language-plugins.js';

const root = fileURLToPath(new URL('../..', import.meta.url));
const src = join(root, 'src');

function kraslFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? kraslFiles(join(dir, e.name)) : e.name.endsWith('.krasl') ? [join(dir, e.name)] : []);
}

type FunctionDeclaration = Extract<Statement, { type: 'FnDecl' }>;

function isFunctionDeclaration(node: object): node is FunctionDeclaration {
  return 'type' in node && node.type === 'FnDecl';
}

function walkFunctions(node: unknown, visit: (fn: FunctionDeclaration) => void) {
  if (node === null || typeof node !== 'object') return;
  if (isFunctionDeclaration(node)) visit(node);
  for (const child of Object.values(node)) walkFunctions(child, visit);
}

const errors: string[] = [];
let functions = 0;
let files = 0;
const languageRegistry = createLanguageRegistry(languagePlugins);
const host = createNodeHost({ languageRegistry });

for (const file of kraslFiles(src)) {
  const name = relative(root, file).replaceAll('\\', '/');
  files++;
  let ast: Program;
  try {
    ast = parse(readFileSync(file, 'utf8'), file, { languageRegistry });
  } catch (e) {
    errors.push(e instanceof Error ? e.message : String(e));
    continue;
  }
  walkFunctions(ast, (n) => {
    functions++;
    if (n.params.some((param) => param.typeAnn == null)) errors.push(`${name}:${n.line}: fn ${n.name}: annotate every parameter`);
    if (n.ret == null) errors.push(`${name}:${n.line}: fn ${n.name}: annotate the return type (-> T)`);
  });
  for (const d of checkFile(file, { mode: 'basic', host })) {
    if (d.severity === 'error' || d.severity === 'warning') errors.push(`${name}:${d.line}:${d.column}: ${d.severity}: ${d.message} (${d.code})`);
  }
}

if (errors.length) {
  console.error(errors.join('\n'));
  console.error(`\n${errors.length} problem(s) in the site's Krasl sources`);
  process.exit(1);
}
console.log(`Krasl types OK: ${files} files type-check, ${functions} functions fully annotated`);
