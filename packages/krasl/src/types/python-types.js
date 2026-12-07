// Python source and .pyi declarations. The parser never evaluates annotations or imports.
import { parser } from '@lezer/python';
import { ANY, BOOL, FLOAT, INT, NEVER, NIL, STR, TOP, UNKNOWN, deref, list, lit, mentionsTparam, setOf, subst, union, widen } from './model.js';
import { declarationLocation, foreignDeclaration, foreignNamespace } from './foreign-declarations.js';

/** @typedef {import('@lezer/common').SyntaxNode} SyntaxNode */
/** @typedef {import('./index.js').Type} Type */
/** @typedef {import('./index.js').TParam} TParam */
/** @typedef {import('./index.js').FunctionType} FunctionType */
/** @typedef {import('./index.js').ParamInfo} ParamInfo */
/** @typedef {import('./index.js').TypedExport} TypedExport */

const PRIMITIVES = new Map([
  ['str', STR], ['int', INT], ['float', FLOAT], ['bool', BOOL], ['None', NIL], ['NoneType', NIL],
  ['Any', ANY], ['object', TOP], ['Never', NEVER], ['NoReturn', NEVER],
  ['bytes', /** @type {Type} */ ({ k: 'js', name: 'Uint8Array' })],
  ['bytearray', /** @type {Type} */ ({ k: 'js', name: 'Uint8Array' })],
]);
const PUNCTUATION = new Set([':', ',', '[', ']', '(', ')', '{', '}', 'Comment', 'BitOp', 'AssignOp', 'type']);

/** @param {SyntaxNode | null} node */
function children(node) {
  const out = [];
  for (let child = node?.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

/** @param {SyntaxNode | null} node */
function argumentsOf(node) { return children(node).filter((n) => !PUNCTUATION.has(n.name)); }

/** @param {SyntaxNode | null} node */
function annotationOf(node) { return argumentsOf(node?.getChild('TypeDef') ?? null)[0] ?? null; }

/**
 * @param {string} file @param {string} source
 * @param {(name: string) => TypedExport | null} module
 * @param {(offset: number) => { line: number, character: number }} [position]
 */
export function pythonDeclarations(file, source, module, position) {
  const reader = new PythonDeclarations(file, source, module, position);
  reader.scan();
  return foreignNamespace(file, 'py', reader.exports);
}

class PythonDeclarations {
  /** @param {string} file @param {string} source @param {(name: string) => TypedExport | null} module @param {(offset: number) => {line: number, character: number}} [position] */
  constructor(file, source, module, position) {
    this.source = source;
    this.module = module;
    this.location = declarationLocation(file, source, position);
    /** @type {Map<string, TypedExport>} */
    this.exports = new Map();
    /** @type {Map<string, { module: string, name?: string }>} */
    this.imports = new Map();
    /** @type {Map<string, TParam>} */
    this.typeVars = new Map();
    /** @type {Set<string>} */
    this.resolving = new Set();
  }

  /** @param {SyntaxNode | null | undefined} node */
  text(node) { return node ? this.source.slice(node.from, node.to) : ''; }

  /** @param {SyntaxNode} node */
  declaration(node) {
    const definition = node.getChild('ClassDefinition') ?? node.getChild('FunctionDefinition') ?? node;
    const decorators = node.getChildren('Decorator').map((d) => this.text(d).replace(/^@\s*/, '').split('(')[0].split('.').at(-1));
    return { definition, decorators, name: definition.getChild('VariableName') };
  }

  scan() {
    const nodes = children(parser.parse(this.source).topNode);
    /** @type {Map<string, SyntaxNode[]>} */
    const functions = new Map();
    for (const node of nodes) {
      if (node.name === 'ImportStatement') { this.readImport(this.text(node)); continue; }
      const { definition, name, decorators } = this.declaration(node);
      if (!name) continue;
      const key = this.text(name);
      if (definition.name === 'FunctionDefinition') {
        if (!functions.has(key)) functions.set(key, []);
        if (decorators.includes('overload') || !functions.get(key)?.length) functions.get(key)?.push(definition);
      } else if (definition.name === 'ClassDefinition') {
        this.exports.set(key, this.classEntry(key, name, definition));
      } else if (definition.name === 'AssignStatement' || definition.name === 'TypeDefinition') {
        const alias = definition.name === 'TypeDefinition' || this.text(annotationOf(definition)).split('.').at(-1) === 'TypeAlias';
        const initializer = definition.lastChild;
        const varCall = initializer?.name === 'CallExpression' && /(?:^|\.)TypeVar\s*\(/.test(this.text(initializer));
        if (varCall) {
          this.typeVars.set(key, { k: 'tparam', name: key, id: {} });
          continue;
        }
        if (alias) this.exports.set(key, this.aliasEntry(key, name, definition));
        else this.exports.set(key, foreignDeclaration('py', key, {
          definition: this.location(name.from, name.to),
          value: () => this.resolveOnce(key, () => this.value(definition)),
        }));
      }
    }
    for (const [key, declarations] of functions) {
      const name = declarations[0].getChild('VariableName');
      if (!name) continue;
      this.exports.set(key, foreignDeclaration('py', key, {
        definition: this.location(name.from, name.to),
        value: () => this.resolveOnce(key, () => {
          const signatures = declarations.map((n) => this.signature(n, key));
          return signatures.length === 1 ? signatures[0] : { ...signatures[0], overloads: signatures };
        }),
      }));
    }
    for (const [name, spec] of this.imports) {
      if (this.exports.has(name) || /^(typing|typing_extensions|collections\.abc)$/.test(spec.module)) continue;
      const get = () => this.importEntry(name);
      this.exports.set(name, foreignDeclaration('py', name, {
        definition: () => get()?.definition?.() ?? null,
        names: () => get()?.names() ?? [], child: (name) => get()?.child(name) ?? null,
        type: () => {
          if (this.resolving.has(name)) return null;
          this.resolving.add(name);
          try { return get()?.type() ?? null; } finally { this.resolving.delete(name); }
        },
        value: () => this.resolveOnce(name, () => get()?.value() ?? UNKNOWN),
      }));
    }
  }

  /** @param {string} code */
  readImport(code) {
    const match = /^\s*from\s+([\w.]+)\s+import\s+([\s\S]+)$/.exec(code);
    const names = (match ? match[2] : code.replace(/^\s*import\s+/, '')).replace(/[()]/g, '').split(',');
    for (const name of names) {
      const binding = /^\s*([\w.]+)(?:\s+as\s+(\w+))?\s*$/.exec(name);
      if (!binding) continue;
      if (match) this.imports.set(binding[2] ?? binding[1], { module: match[1], name: binding[1] });
      else this.imports.set(binding[2] ?? binding[1].split('.')[0], { module: binding[1] });
    }
  }

  /** @param {string} name */
  importEntry(name) {
    const spec = this.imports.get(name);
    if (!spec) return null;
    const module = this.module(spec.module);
    return spec.name ? module?.child(spec.name) ?? null : module;
  }

  /** @param {string} key @param {() => Type} build @returns {Type} */
  resolveOnce(key, build) {
    if (this.resolving.has(key)) return { k: 'ref', name: key, get: () => this.resolveOnce(key, build) };
    this.resolving.add(key);
    try { return build(); } finally { this.resolving.delete(key); }
  }

  /** @param {SyntaxNode} node @param {Map<string, TParam>} fallback */
  typeParams(node, fallback) {
    const locals = new Map(fallback);
    /** @type {TParam[]} */
    const params = [];
    for (const param of node.getChild('TypeParamList')?.getChildren('TypeParam') ?? []) {
      const name = this.text(param.getChild('VariableName'));
      if (!name) continue;
      /** @type {TParam} */
      const t = { k: 'tparam', name, id: {} };
      params.push(t);
      locals.set(name, t);
      const bound = annotationOf(param);
      if (bound) t.bound = this.annotation(bound, locals);
    }
    return { locals, params };
  }

  /** @param {string} key @param {SyntaxNode} name @param {SyntaxNode} node */
  aliasEntry(key, name, node) {
    const { locals, params } = this.typeParams(node, this.typeVars);
    return foreignDeclaration('py', key, {
      kind: 'type', definition: this.location(name.from, name.to),
      type: () => ({ type: this.resolveOnce(key, () => this.annotation(node.lastChild, locals)), tparams: params }),
    });
  }

  /** @param {string} key @param {SyntaxNode} name @param {SyntaxNode} node */
  classEntry(key, name, node) {
    const { locals, params } = this.typeParams(node, this.typeVars);
    const parentNodes = argumentsOf(node.getChild('ArgList')).filter((n) => n.name !== 'KeywordArg');
    for (const parent of parentNodes) {
      if (!/(?:^|\.)(?:Generic|Protocol)$/.test(this.text(parent.firstChild))) continue;
      for (const arg of argumentsOf(parent.getChild('Subscript'))) {
        const param = locals.get(this.text(arg));
        if (param && !params.includes(param)) params.push(param);
      }
    }
    const parents = () => parentNodes.map((n) => this.annotation(n, locals));
    const structural = parentNodes.some((n) => /(?:^|\.)(?:TypedDict|Protocol)$/.test(this.text(n)));
    const typedDict = parentNodes.some((n) => /(?:^|\.)TypedDict$/.test(this.text(n)));
    const optional = /total\s*=\s*False/.test(this.text(node.getChild('ArgList')));
    const definitions = children(node.getChild('Body')).map((n) => this.declaration(n));
    const ctor = definitions.find(({ name }) => this.text(name) === '__init__');
    const statics = new Map();
    /** @type {Map<string, Type> | null} */
    let shape = null;
    const fields = () => {
      if (shape) return shape;
      shape = new Map();
      for (const parent of parents()) {
        const t = deref(parent);
        if (t.k === 'foreignInstance') for (const [key, value] of t.fields()) shape.set(key, value);
        if (t.k === 'dict') for (const [key, value] of t.fields ?? []) shape.set(key, value);
      }
      for (const member of definitions) {
        const key = this.text(member.name);
        if (!key || key.startsWith('_')) continue;
        if (member.definition.name === 'AssignStatement') shape.set(key, this.value(member.definition, locals));
        else if (member.definition.name === 'FunctionDefinition') {
          const method = this.signature(member.definition, key, locals, !member.decorators.includes('staticmethod'));
          shape.set(key, member.decorators.includes('property') ? method.ret() : method);
        }
      }
      const self = this.text(ctor?.definition.getChild('ParamList')?.getChild('VariableName')) || 'self';
      for (const assignment of ctor?.definition.getChild('Body')?.getChildren('AssignStatement') ?? []) {
        const lhs = assignment.firstChild;
        if (lhs?.name !== 'MemberExpression' || this.text(lhs.firstChild) !== self) continue;
        const field = this.text(lhs.getChild('PropertyName'));
        if (!field || shape.has(field)) continue;
        const param = ctor && this.signature(ctor.definition, key, locals).params?.find((p) => p.name === this.text(assignment.lastChild));
        shape.set(field, annotationOf(assignment) ? this.value(assignment, locals) : param?.type ?? this.value(assignment, locals));
      }
      return shape;
    };
    /** @type {TypedExport} */
    const entry = foreignDeclaration('py', key, {
      kind: structural ? 'interface' : 'class', definition: this.location(name.from, name.to),
      names: () => [...statics.keys()], child: (name) => statics.get(name) ?? null,
      type: () => {
        if (!structural) return { type: instance, tparams: params };
        const opt = new Set();
        if (typedDict) for (const member of definitions) {
          const annotation = this.text(annotationOf(member.definition));
          if (member.name && ((!/^Required\[/.test(annotation) && optional) || /^NotRequired\[/.test(annotation))) opt.add(this.text(member.name));
        }
        return { type: { k: 'dict', fields: fields(), opt, decl: true }, tparams: params };
      },
      value: () => {
        const signature = ctor ? this.signature(ctor.definition, key, locals, true) : null;
        const args = signature?.params ?? (typedDict ? [...fields()].map(([name, type]) => ({ name, label: name, type, optional })) : null);
        return { k: 'fn', name: key, params: args, ret: () => entry.type()?.type ?? UNKNOWN, tparams: params, foreign: 'py', native: entry };
      },
    });
    /** @type {Type} */
    const instance = { k: 'foreignInstance', lang: 'py', name: key, declaration: entry, fields, bases: parents, args: params, alias: { name: key, declaration: { entry } } };
    for (const member of definitions) {
      if (!member.name || !member.decorators.some((d) => d === 'staticmethod' || d === 'classmethod')) continue;
      const key = this.text(member.name);
      statics.set(key, foreignDeclaration('py', key, {
        definition: this.location(member.name.from, member.name.to),
        value: () => this.signature(member.definition, key, locals, member.decorators.includes('classmethod')),
      }));
    }
    return entry;
  }

  /** @param {SyntaxNode} node @param {string} name @param {Map<string, TParam>} [outer] @param {boolean} [bound] @returns {FunctionType} */
  signature(node, name, outer = this.typeVars, bound = false) {
    const { locals, params: tparams } = this.typeParams(node, outer);
    /** @type {ParamInfo[]} */
    const params = [];
    let part = [];
    let keywordOnly = false;
    const add = () => {
      const n = part.find((p) => p.name === 'VariableName');
      if (!n) {
        if (part[0]?.name === '*') keywordOnly = true;
        part = [];
        return;
      }
      const key = this.text(n);
      const rest = part[0]?.name === '*';
      const kwargs = part[0]?.name === '**';
      const ann = part.find((p) => p.name === 'TypeDef');
      const defaults = part.findIndex((p) => p.name === 'AssignOp');
      const type = ann ? this.annotation(argumentsOf(ann)[0], locals) : defaults >= 0 ? this.expression(part[defaults + 1], locals) : UNKNOWN;
      params.push({ name: key, label: key, optional: defaults >= 0 || kwargs, rest, keywordOnly, keywordRest: kwargs, type: rest ? list(type) : type });
      if (rest) keywordOnly = true;
      part = [];
    };
    const paramList = node.getChild('ParamList');
    let end = paramList?.from ?? 0;
    for (const c of children(paramList)) {
      // Lezer omits Python's positional-only separator from the syntax tree.
      if (this.source.slice(end, c.from).trim() === '/') for (const p of params) p.positionalOnly = true;
      if (c.name === ',' || c.name === ')') add();
      else if (c.name !== '(') part.push(c);
      end = c.to;
    }
    if (bound) params.shift();
    const result = this.annotation(annotationOf(node), locals);
    const free = outer === this.typeVars ? [...this.typeVars.values()].filter((p) => {
      const ids = new Set([p.id]);
      return params.some((param) => param.type && mentionsTparam(param.type, ids)) || mentionsTparam(result, ids);
    }) : [];
    return { k: 'fn', name, params, tparams: [...tparams, ...free], ret: () => result, foreign: 'py' };
  }

  /** @param {SyntaxNode} node @param {Map<string, TParam>} [locals] @returns {Type} */
  value(node, locals = this.typeVars) {
    const ann = annotationOf(node);
    return ann ? this.annotation(ann, locals) : node.getChild('AssignOp') ? this.expression(node.lastChild, locals) : UNKNOWN;
  }

  /** @param {SyntaxNode | null | undefined} node @param {Map<string, TParam>} locals @returns {Type} */
  expression(node, locals) {
    if (!node) return UNKNOWN;
    if (node.name === 'Number') return /[.eEjJ]/.test(this.text(node)) ? FLOAT : INT;
    if (node.name === 'String') return STR;
    if (node.name === 'Boolean') return BOOL;
    if (node.name === 'None') return NIL;
    if (node.name === 'ArrayExpression' || node.name === 'TupleExpression') return list(union(...argumentsOf(node).map((n) => widen(this.expression(n, locals)))));
    if (node.name === 'CallExpression') {
      const name = this.text(node.firstChild);
      const fn = this.lookup(name)?.value();
      if (fn?.k === 'fn') return fn.ret();
    }
    return UNKNOWN;
  }

  /** @param {string} name @returns {TypedExport | null} */
  lookup(name) {
    const [head, ...rest] = name.split('.');
    let entry = this.exports.get(head) ?? this.importEntry(head);
    for (const key of rest) entry = entry?.child(key) ?? null;
    return entry ?? null;
  }

  /** @param {SyntaxNode | null | undefined} node @param {Map<string, TParam>} locals @returns {Type} */
  annotation(node, locals) {
    if (!node) return UNKNOWN;
    const text = this.text(node);
    if (node.name === 'String') {
      // Forward references are Python expressions in a string.
      const expr = text.match(/^(['"])(.*?)\1$/)?.[2];
      return expr ? this.resolveOnce(expr, () => {
        const forward = new PythonDeclarations('', expr, this.module);
        forward.exports = this.exports;
        forward.imports = this.imports;
        return forward.annotation(parser.parse(expr).topNode.firstChild?.firstChild, locals);
      }) : UNKNOWN;
    }
    if (node.name === 'BinaryExpression' && this.text(node.getChild('BitOp')) === '|') {
      return union(...argumentsOf(node).map((n) => this.annotation(n, locals)));
    }
    const subscript = node.getChild('Subscript');
    const raw = subscript ? this.text(node.firstChild) : text;
    const tail = raw.split('.').at(-1) ?? raw;
    const imported = this.imports.get(raw)?.name ?? tail;
    const args = argumentsOf(subscript);
    const read = (n) => this.annotation(n, locals);
    const first = () => args[0] ? read(args[0]) : UNKNOWN;
    if (locals.has(raw)) return /** @type {TParam} */ (locals.get(raw));
    if (!args.length && PRIMITIVES.has(imported) && (!raw.includes('.') || raw.startsWith('typing.') || raw.startsWith('builtins.'))) return /** @type {Type} */ (PRIMITIVES.get(imported));
    switch (imported) {
      case 'list': case 'List': case 'Sequence': case 'MutableSequence': case 'Iterable': return list(first());
      case 'set': case 'Set': case 'frozenset': case 'FrozenSet': return setOf(first());
      case 'dict': case 'Dict': case 'Mapping': case 'MutableMapping':
        return { k: 'dict', fields: null, value: args[1] ? read(args[1]) : UNKNOWN, key: first(), open: true };
      case 'tuple': case 'Tuple': return { k: 'list', of: args.length === 2 && args[1].name === 'Ellipsis' ? first() : union(...args.map(read)) };
      case 'Optional': return union(first(), NIL);
      case 'Union': return union(...args.map(read));
      case 'Required': case 'NotRequired': case 'Annotated': case 'ClassVar': case 'Final': return first();
      case 'Literal': return union(...args.map((arg) => {
        const text = this.text(arg);
        if (arg.name === 'Number' || /^-\d/.test(text)) return lit(Number(text.replaceAll('_', '')));
        if (arg.name === 'String') return lit(text.slice(1, -1));
        if (text === 'True' || text === 'False') return lit(text === 'True');
        return text === 'None' ? NIL : UNKNOWN;
      }));
      case 'Callable': {
        const inputs = args[0]?.name === 'ArrayExpression' ? argumentsOf(args[0]).map(read) : null;
        return { k: 'fn', params: inputs?.map((type, i) => ({ name: 'arg' + (i + 1), label: 'arg' + (i + 1), type })) ?? null,
          ret: () => args[1] ? read(args[1]) : UNKNOWN };
      }
    }
    const declaration = this.lookup(raw)?.type();
    if (declaration) {
      return declaration.tparams.length
        ? subst(declaration.type, new Map(declaration.tparams.map((p, i) => [p.id, args[i] ? read(args[i]) : p.def ?? UNKNOWN])))
        : declaration.type;
    }
    return UNKNOWN;
  }
}
