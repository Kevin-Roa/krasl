// Checks the type annotations of the site's Krasl sources (part of `npm run typecheck`).
//
// Krasl parses annotations and then erases them; nothing checks them. This script adds the two
// checks that are possible without a type checker:
//   1. every function declaration (`fn name(...)`, exported or nested) annotates all of its
//      parameters and its return type;
//   2. every name used in an annotation exists: a Krasl builtin type, a platform (DOM / JS) type,
//      or a type exported from src/types.ts.
// It does not check that values match their annotations.
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
// the parser class itself (not part of @krasl/krasl's public API); loaded by URL so tsc doesn't
// type-check the compiler's sources as part of this project
const parserUrl = new URL('../../../packages/krasl/src/compiler/parser.js', import.meta.url).href;
const { Parser } = /** @type {{ Parser: any }} */ (await import(parserUrl));

const root = fileURLToPath(new URL('..', import.meta.url));
const src = join(root, 'src');

const KRASL = ['str', 'num', 'int', 'float', 'bool', 'list', 'dict', 'set', 'fn', 'nil', 'any'];
const PLATFORM = ['Promise', 'RegExp', 'RegExpExecArray', 'Map', 'Set', 'URLSearchParams', 'Event', 'KeyboardEvent',
  'MouseEvent', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'Element', 'Node'];

/** @returns {Set<string>} the type names src/types.ts exports (tsc has already checked the file) */
function exportedTypes() {
  const text = readFileSync(join(src, 'types.ts'), 'utf8');
  return new Set([...text.matchAll(/^export\s+(?:interface|type)\s+(\w+)/gm)].map((m) => m[1]));
}

/** @param {string} dir @returns {string[]} */
function kraslFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? kraslFiles(join(dir, e.name)) : e.name.endsWith('.krasl') ? [join(dir, e.name)] : []);
}

// Instrument the parser: record every top-level annotation, and how many parameters of each
// parameter list carried one. (Annotations are otherwise discarded while parsing.)
/** @type {{ text: string, line: number }[]} */
let annotations = [];
let depth = 0;
let paramAnnotations = 0;
const proto = /** @type {any} */ (Parser.prototype);
const parseType = proto.parseType;
proto.parseType = function (/** @type {unknown[]} */ ...args) {
  const line = this.tok.line;
  depth++;
  try {
    const text = parseType.apply(this, args);
    if (depth === 1) { annotations.push({ text, line }); paramAnnotations++; }
    return text;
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

const known = new Set([...KRASL, ...PLATFORM, ...exportedTypes()]);
/** @type {string[]} */
const errors = [];
let functions = 0;
let annotationCount = 0;

for (const file of kraslFiles(src)) {
  const name = relative(root, file).replaceAll('\\', '/');
  annotations = [];
  let ast;
  try {
    ast = new Parser(readFileSync(file, 'utf8'), file).parseProgram();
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
  for (const { text, line } of annotations) {
    annotationCount++;
    // drop string-literal types and the keys of {key: T} shapes, then every remaining name must exist
    const names = text.replace(/"[^"]*"|'[^']*'/g, '').replace(/([{,]\s*)[A-Za-z_]\w*\s*:/g, '$1');
    const words = names.match(/[A-Za-z_][\w.]*/g) ?? [];
    for (const w of words) if (!known.has(w.split('.')[0])) errors.push(`${name}:${line}: unknown type '${w}' in '${text}'`);
  }
}

if (errors.length) {
  console.error(errors.join('\n'));
  console.error(`\n${errors.length} problem(s) in Krasl type annotations`);
  process.exit(1);
}
console.log(`Krasl annotations OK: ${functions} functions fully annotated, ${annotationCount} annotations, all names resolve`);
