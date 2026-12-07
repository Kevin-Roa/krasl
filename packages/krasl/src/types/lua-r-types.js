import { parse as parseLua } from 'luaparse';
import { scanForeign } from '../compiler/foreign.js';
import { BOOL, NIL, NUM, STR, UNKNOWN, deref, list, union } from './model.js';
import { splitTop } from './jsglobals.js';
import { commentType, declarationLocation, foreignDeclaration, foreignNamespace } from './foreign-declarations.js';

/** @typedef {import('./index.js').Type} Type */
/** @typedef {import('./index.js').TypedExport} TypedExport */
/** @typedef {import('./index.js').ParamInfo} ParamInfo */

/** @param {object} node @returns {[number, number]} */
function bounds(node) { return /** @type {{range?: [number, number]}} */ (node).range ?? [0, 0]; }

function docLines(source, start, pattern) {
  const rows = [];
  let end = source.lastIndexOf('\n', start - 1);
  while (end >= 0) {
    const begin = source.lastIndexOf('\n', end - 1) + 1;
    const line = pattern.exec(source.slice(begin, end));
    if (!line) break;
    rows.unshift({ text: line[1].trim(), start: begin });
    if (!begin) break;
    end = begin - 1;
  }
  return rows;
}

/** @param {string} file @param {string} source @param {(offset: number) => {line: number, character: number}} [position] */
export function luaDeclarations(file, source, position) {
  let syntax;
  try { syntax = parseLua(source, { luaVersion: '5.3', comments: true, ranges: true }); }
  catch { return null; }
  const where = declarationLocation(file, source, position);
  /** @type {Map<string, TypedExport>} */
  const values = new Map(), types = new Map();
  /** @type {Map<string, Map<string, TypedExport>>} */
  const tables = new Map();
  const classFields = new Map();
  const resolving = new Set();
  const read = (text) => commentType(text, (name) => {
    if (resolving.has(name)) return UNKNOWN;
    resolving.add(name);
    try { return types.get(name)?.type()?.type ?? null; } finally { resolving.delete(name); }
  });

  /** @param {import('luaparse').Node | undefined} node @returns {Type} */
  const expression = (node) => {
    switch (node?.type) {
      case 'Identifier': return values.get(node.name)?.value() ?? UNKNOWN;
      case 'StringLiteral': return STR;
      case 'BooleanLiteral': return BOOL;
      case 'NumericLiteral': return NUM;
      case 'NilLiteral': return NIL;
      default: return UNKNOWN;
    }
  };
  const doc = (node) => docLines(source, node.range?.[0] ?? 0, /^\s*---\s?(.*)$/);
  const documentation = (rows) => () => rows.map((row) => row.text).filter((line) => !line.startsWith('@')).join('\n');
  const tableEntry = (name, node, members) => foreignDeclaration('lua', name, {
    kind: 'namespace',
    definition: where(...(node.range ?? [0, 0])),
    names: () => [...members.keys()],
    child: (name) => members.get(name) ?? null,
    value: () => ({ k: 'dict', fields: new Map([...members].map(([name, entry]) => [name, entry.value() ?? UNKNOWN])), decl: false }),
  });
  /** @param {import('luaparse').TableConstructorExpression} node @returns {Map<string, TypedExport>} */
  const tableMembers = (node) => {
    /** @type {Map<string, TypedExport>} */
    const members = new Map();
    for (const field of node.fields) {
      if (field.type !== 'TableKeyString' && (field.type !== 'TableKey' || field.key.type !== 'StringLiteral')) continue;
      const key = field.key.type === 'Identifier' ? field.key.name : field.key.type === 'StringLiteral'
        ? source.slice(...bounds(field.key)).slice(1, -1) : '';
      if (!key) continue;
      const value = field.value;
      const aliased = value.type === 'Identifier' ? values.get(value.name) : undefined;
      if (aliased) members.set(key, aliased);
      else if (value.type === 'TableConstructorExpression') members.set(key, tableEntry(key, field.key, tableMembers(value)));
      else if (value.type === 'FunctionDeclaration') members.set(key, callable(key, field.key, value, doc(field)));
      else members.set(key, foreignDeclaration('lua', key, { value: () => expression(value), definition: where(...bounds(field.key)) }));
    }
    return members;
  };

  /** @param {string} name @param {import('luaparse').Node} key @param {import('luaparse').FunctionDeclaration} fn */
  function callable(name, key, fn, rows) {
    const details = rows.map(({ text }) => text);
    const annotated = new Map();
    for (const text of details) {
      const m = /^@param\s+([\w.]+)(\?)?\s+(.+)$/.exec(text);
      if (m) annotated.set(m[1], { type: m[3].split(/\s+#/)[0], optional: !!m[2] });
    }
    const result = details.find((t) => t.startsWith('@return '))?.slice(8).split(/\s+#/)[0] ?? '';
    return foreignDeclaration('lua', name, {
      definition: where(...bounds(key)), documentation: documentation(rows),
      value: () => ({
        k: 'fn', name, foreign: 'lua',
        params: annotated.size ? fn.parameters.map((p) => {
          const name = p.type === 'VarargLiteral' ? '...' : p.name;
          const annotation = annotated.get(name);
          const type = annotation ? read(annotation.type) : UNKNOWN;
          return { name, label: name, optional: annotation?.optional, rest: name === '...', type: name === '...' ? list(type) : type };
        }) : null,
        ret: () => {
          const part = splitTop(result, ',')[0];
          const type = read(part);
          return type.k === 'unknown' ? read(part.replace(/\s+\w+$/, '')) : type;
        },
      }),
    });
  }

  // Type aliases can be declared in a comment without a corresponding Lua value.
  for (const comment of syntax.comments ?? []) {
    const m = /^-?\s*@alias\s+(\w+)\s+(.+)$/.exec(comment.value);
    if (!m) continue;
    const start = (comment.range?.[0] ?? 0) + comment.raw.indexOf(m[1], comment.raw.indexOf('@alias') + '@alias'.length);
    const entry = foreignDeclaration('lua', m[1], {
      kind: 'type', definition: where(start, start + m[1].length),
      type: () => ({ type: read(m[2]), tparams: [] }),
    });
    types.set(m[1], entry);
  }
  for (const stmt of syntax.body) {
    if (stmt.type === 'LocalStatement' || stmt.type === 'AssignmentStatement') {
      const rows = doc(stmt);
      const classRow = rows.find(({ text }) => /^@class\s+/.test(text));
      const className = classRow && /^@class\s+([\w.]+)(?:\s*:\s*([\w.]+))?/.exec(classRow.text);
      const explicit = rows.find(({ text }) => /^@type\s+/.test(text))?.text.slice(6);
      for (const [i, id] of stmt.variables.entries()) {
        const init = stmt.init[i];
        if (id.type !== 'Identifier') continue;
        const name = id.name;
        const members = init?.type === 'TableConstructorExpression' ? tableMembers(init) : new Map();
        if (init?.type === 'TableConstructorExpression') tables.set(name, members);
        if (className && classRow) {
          const fields = new Map();
          classFields.set(name, fields);
          for (const { text } of rows) {
            const m = /^@field\s+(?:(public|private|protected|package)\s+)?(\w+)(\?)?\s+(.+)$/.exec(text);
            if (m && (!m[1] || m[1] === 'public')) fields.set(m[2], { type: m[4].split(/\s+#/)[0], optional: !!m[3] });
          }
          const start = source.indexOf(className[1], classRow.start);
          const entry = {
            ...tableEntry(name, id, members), kind: /** @type {const} */ ('class'), name: className[1],
            definition: where(start, start + className[1].length), documentation: documentation(rows),
            type: () => {
              const parent = className[2] ? deref(read(className[2])) : UNKNOWN;
              const properties = new Map(parent.k === 'dict' ? parent.fields ?? [] : []);
              const opt = new Set(parent.k === 'dict' ? parent.opt : undefined);
              for (const [key, field] of fields) {
                properties.set(key, typeof field.type === 'string' ? read(field.type) : field.type.value() ?? UNKNOWN);
                if (field.optional) opt.add(key);
              }
              return { type: /** @type {Type} */ ({ k: 'dict', fields: properties, opt, decl: true }), tparams: [] };
            },
          };
          values.set(name, entry);
          types.set(className[1], entry);
        } else if (init?.type === 'TableConstructorExpression') values.set(name, tableEntry(name, id, members));
        else if (init?.type === 'FunctionDeclaration') values.set(name, callable(name, id, init, rows));
        else values.set(name, foreignDeclaration('lua', name, {
          definition: where(...(id.range ?? [0, 0])), value: () => explicit ? read(explicit) : expression(init),
        }));
      }
    } else if (stmt.type === 'FunctionDeclaration' && stmt.identifier) {
      const id = stmt.identifier;
      if (id.type === 'Identifier') values.set(id.name, callable(id.name, id, stmt, doc(stmt)));
      if (id.type === 'MemberExpression' && id.base.type === 'Identifier') {
        const name = id.identifier.name;
        const entry = callable(name, id.identifier, stmt, doc(stmt));
        tables.get(id.base.name)?.set(name, entry);
        if (id.indexer === ':') classFields.get(id.base.name)?.set(name, { type: entry, optional: false });
      }
    }
  }
  const output = syntax.body.find((s) => s.type === 'ReturnStatement');
  const result = output?.type === 'ReturnStatement' ? output.arguments[0] : null;
  const entries = result?.type === 'Identifier' ? tables.get(result.name) : result?.type === 'TableConstructorExpression' ? tableMembers(result) : null;
  return foreignNamespace(file, 'lua', new Map([...types, ...(entries ?? values)]));
}

/** @param {string} file @param {string} source @param {(offset: number) => {line: number, character: number}} [position] */
export function rDeclarations(file, source, position) {
  const where = declarationLocation(file, source, position);
  const { tokens } = scanForeign('r', source);
  /** @type {Map<string, TypedExport>} */
  const entries = new Map();
  const read = (text) => commentType(text, (name) => entries.get(name)?.type()?.type ?? null);
  const describedType = (text) => {
    const term = text.trim().replace(/^(?:a|an)\s+/i, '').replace(/\.$/, '');
    const quoted = /^\x60([^\x60]+)\x60/.exec(term);
    if (quoted) return read(quoted[1]);
    const vector = /^(numeric|integer|character|logical)\s+vector\b/i.exec(term);
    if (vector) { const element = read(vector[1].toLowerCase()); return union(element, list(element)); }
    const scalar = /^(numeric|integer|character|logical|number|string|boolean)(?:\s+scalar)?$/i.exec(term);
    return scalar ? read(scalar[1].toLowerCase()) : read(term);
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.depth || t.t !== 'id' || t.interp) continue;
    const assign = tokens[i + 1];
    const assigned = assign?.t === 'op' && ['<-', '='].includes(assign.v);
    const first = assigned ? i + 2 : i;
    const init = tokens[first + 1]?.v === '::' ? tokens[first + 2] : tokens[first];
    if (init?.v === 'setClass') {
      const start = init.s + 'setClass'.length;
      const name = /^\s*\(\s*["']([\w.]+)["']/.exec(source.slice(start))?.[1];
      if (!name) continue;
      const end = tokens.findIndex((node, j) => j > i && node.v === ')' && node.depth === 0);
      if (end < 0) continue;
      const call = source.slice(start, tokens[end].s);
      const slots = /\bslots\s*=\s*c\s*\(([^)]*)\)/.exec(call)?.[1] ?? '';
      const fields = new Map();
      for (const field of slots.split(',')) {
        const m = /^\s*([\w.]+)\s*=\s*["']([\w.]+)["']\s*$/.exec(field);
        if (m) fields.set(m[1], m[2]);
      }
      const offset = assigned ? t.s : source.indexOf(name, start);
      const key = assigned ? t.v : name;
      /** @type {TypedExport} */
      const entry = foreignDeclaration('r', name, {
        kind: assigned ? 'class' : 'type', definition: where(offset, offset + key.length),
        type: () => ({ type: instance, tparams: [] }),
        value: () => assigned ? {
          k: 'fn', name, foreign: 'r', params: [...fields].map(([name, type]) => ({ name, label: name, optional: true, type: read(type) })),
          ret: () => instance,
        } : null,
      });
      /** @type {Type} */
      const instance = { k: 'foreignInstance', lang: 'r', name, declaration: entry, fields: () => new Map([...fields].map(([name, native]) => [name, read(native)])), alias: { name, declaration: { entry } } };
      entries.set(key, entry);
      if (key !== name) entries.set(name, { ...entry, kind: 'type', value: () => null });
      i = end;
      continue;
    }
    if (!assigned || init?.v !== 'function') continue;
    const rows = docLines(source, t.s, /^\s*#'\s?(.*)$/);
    if (!rows.length) continue;
    const end = tokens.findIndex((token, j) => j > i && token.depth === 0 && token.v === ')');
    if (end < 0 || tokens[i + 3]?.v !== '(') continue;
    const annotated = new Map();
    let result = '';
    for (const { text } of rows) {
      const param = /^@param\s+([\w.]+)\s+(.+)$/.exec(text);
      if (param) annotated.set(param[1], param[2]);
      const returns = /^@returns?\s+(.+)$/.exec(text);
      if (returns) result = returns[1];
    }
    const parts = splitTop(source.slice(tokens[i + 3].s + 1, tokens[end].s), ',');
    /** @returns {ParamInfo[]} */
    const params = () => parts.flatMap((part) => {
      const m = /^\s*([\w.]+)\s*(=)?/.exec(part);
      if (!m) return [];
      const name = m[1], type = describedType(annotated.get(name) ?? '');
      return [{ name, label: name, optional: !!m[2], rest: name === '...', type: name === '...' ? list(type) : type }];
    });
    entries.set(t.v, foreignDeclaration('r', t.v, {
      definition: where(t.s, t.s + t.v.length), documentation: () => rows.filter(({ text }) => !text.startsWith('@')).map(({ text }) => text).join('\n'),
      value: () => ({ k: 'fn', name: t.v, params: params(), foreign: 'r', ret: () => describedType(result) }),
    }));
    i = end;
  }
  return foreignNamespace(file, 'r', entries);
}
