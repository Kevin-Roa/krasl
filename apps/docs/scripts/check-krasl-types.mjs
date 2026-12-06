// Checks the site's Krasl sources (part of `npm run typecheck`):
//   1. every function declaration (`fn name(...)`, exported or nested) annotates all of its
//      parameters and its return type (a convention of this site);
//   2. the Krasl type checker (@krasl/krasl/types) reports no errors and no warnings. Types shared
//      with the TypeScript code come from src/types.ts through `use ts "./types.ts" { type X }`.
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLanguageRegistry } from '@krasl/krasl/language';
import { languagePlugins } from '../language-plugins.js';
// the parser class itself (not part of @krasl/krasl's public API) and the type checker; loaded by
// URL so tsc doesn't type-check the compiler's sources as part of this project
const parserUrl = new URL('../../../packages/krasl/src/compiler/parser.js', import.meta.url).href;
const { Parser } = /** @type {{ Parser: any }} */ (await import(parserUrl));
const typesUrl = new URL('../../../packages/krasl/src/types/node.js', import.meta.url).href;
const { checkFile, createNodeHost } = /** @type {{ checkFile: any, createNodeHost: any }} */ (await import(typesUrl));

const root = fileURLToPath(new URL('..', import.meta.url));
const src = join(root, 'src');

/** @param {string} dir @returns {string[]} */
function kraslFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? kraslFiles(join(dir, e.name)) : e.name.endsWith('.krasl') ? [join(dir, e.name)] : []);
}

// Instrument the parser: count how many parameters of each parameter list carry an annotation.
let depth = 0;
let paramAnnotations = 0;
const proto = /** @type {any} */ (Parser.prototype);
const parseType = proto.parseType;
proto.parseType = function (/** @type {unknown[]} */ ...args) {
  depth++;
  try {
    const node = parseType.apply(this, args);
    if (depth === 1) paramAnnotations++;
    return node;
  } finally { depth--; }
};
const parseParams = proto.parseParams;
proto.parseParams = function (/** @type {unknown[]} */ ...args) {
  const saved = paramAnnotations;
  paramAnnotations = 0;
  try {
    const params = parseParams.apply(this, args);
    Object.defineProperty(params, 'annotated', { value: paramAnnotations });
    return params;
  } finally { paramAnnotations = saved; }
};

/** @param {unknown} node @param {(n: any) => void} visit */
function walk(node, visit) {
  if (Array.isArray(node)) { for (const n of node) walk(n, visit); return; }
  if (node === null || typeof node !== 'object') return;
  if ('type' in node && typeof node.type === 'string') visit(node);
  for (const v of Object.values(node)) walk(v, visit);
}

/** @type {string[]} */
const errors = [];
let functions = 0;
let files = 0;
const languageRegistry = createLanguageRegistry(languagePlugins);
const host = createNodeHost({ languageRegistry });

for (const file of kraslFiles(src)) {
  const name = relative(root, file).replaceAll('\\', '/');
  files++;
  let ast;
  try {
    ast = new Parser(readFileSync(file, 'utf8'), file, { languageRegistry }).parseProgram();
  } catch (e) {
    errors.push(String(/** @type {Error} */ (e).message ?? e));
    continue;
  }
  walk(ast, (n) => {
    if (n.type !== 'FnDecl') return;
    functions++;
    const params = /** @type {{ annotated?: number, length: number }} */ (n.params);
    if ((params.annotated ?? 0) < params.length) errors.push(`${name}:${n.line}: fn ${n.name}: annotate every parameter`);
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
