// Statically read declarations shared by the native-language import readers.
import { ANY, BOOL, INT, NIL, NUM, STR, TOP, UNKNOWN, dictOf, list, setOf, union } from './model.js';
import { splitTop } from './jsglobals.js';

/** @typedef {import('./index.js').Type} Type */
/** @typedef {import('./index.js').TypedExport} TypedExport */

/** @param {string} name @param {string} language @param {Map<string, TypedExport>} entries */
export function foreignNamespace(name, language, entries) {
  return {
    name, language, kind: /** @type {const} */ ('namespace'),
    child: (name) => entries.get(name) ?? null,
    names: () => [...entries.keys()],
    type: () => null,
    value: () => null,
  };
}

/**
 * @param {string} file @param {string} source @param {(offset: number) => { line: number, character: number }} [position]
 */
export function declarationLocation(file, source, position) {
  const at = position ?? ((offset) => {
    const before = source.slice(0, offset);
    const line = before.split('\n').length - 1;
    return { line, character: offset - before.lastIndexOf('\n') - 1 };
  });
  return (start, end) => () => ({ file, start: at(start), end: at(end) });
}

/** @param {string} language @param {string} name @param {Partial<TypedExport>} [info] @returns {TypedExport} */
export function foreignDeclaration(language, name, info = {}) {
  return { name, language, kind: 'value', names: () => [], child: () => null, type: () => null, value: () => null, ...info };
}

const atom = new Map([
  ['any', ANY], ['unknown', TOP], ['nil', NIL], ['NULL', NIL], ['None', NIL],
  ['number', NUM], ['numeric', NUM], ['double', NUM], ['num', NUM], ['integer', INT], ['int', INT],
  ['string', STR], ['character', STR], ['str', STR], ['boolean', BOOL], ['logical', BOOL], ['bool', BOOL],
]);

/** @param {string} expression @param {(name: string) => Type | null} lookup @returns {Type} */
export function commentType(expression, lookup) {
  const text = expression.trim();
  if (!text) return UNKNOWN;
  const alternatives = splitTop(text, '|');
  const read = (value) => commentType(value, lookup);
  if (alternatives.length > 1) return union(...alternatives.map(read));
  if (text.endsWith('?')) return union(read(text.slice(0, -1)), NIL);
  if (text.endsWith('[]')) return list(read(text.slice(0, -2)));
  if (text.startsWith('(') && text.endsWith(')')) return read(text.slice(1, -1));
  const table = /^(table|dict|list|set)[<[]([\s\S]+)[>\]]$/.exec(text);
  if (table) {
    const args = splitTop(table[2], ',').map(read);
    if (table[1] === 'list') return list(args[0]);
    if (table[1] === 'set') return setOf(args[0]);
    return { k: 'dict', fields: null, value: args.at(-1), key: args.length === 2 ? args[0] : STR, open: true };
  }
  const fn = /^(?:fun|fn)\((.*)\)\s*(?:->|:)\s*(.+)$/.exec(text);
  if (fn) {
    const params = splitTop(fn[1], ',').filter((p) => p.trim()).map((p, i) => {
      const m = /^\s*([\w]+)(\?)?\s*:\s*(.+)$/.exec(p);
      const name = m?.[1] ?? `arg${i + 1}`;
      return { name, label: name, optional: !!m?.[2], type: read(m?.[3] ?? p) };
    });
    return { k: 'fn', params, ret: () => read(fn[2]) };
  }
  if (text === 'table' || text === 'dict') return dictOf();
  if (text === 'function') return { k: 'fn', params: null, ret: () => UNKNOWN };
  return atom.get(text) ?? lookup(text) ?? UNKNOWN;
}
