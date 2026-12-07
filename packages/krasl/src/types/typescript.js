// Node-only bridge. Inspect a TypeScript program without loading or executing its modules.
import { ts, getLibFiles } from '@ts-morph/common';
import { basename, dirname, join, resolve } from 'node:path';
import { ANY, UNKNOWN, TOP, NEVER, NIL, STR, NUM, BOOL, BIGINT, lit, union, intersect, subst } from './model.js';
import { jsType } from './jsglobals.js';
import { jsxValue } from './jsx-values.js';
import { projectBinding } from './infer.js';

/** @typedef {import('./index.js').Type} Type */
/** @typedef {import('./index.js').TParam} TParam */
/** @typedef {import('./index.js').FunctionType} FunctionType */

export function createTypeScriptHost() {
  const defaults = {
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true, target: ts.ScriptTarget.ES2022, noEmit: true, allowJs: true, jsx: ts.JsxEmit.Preserve,
  };
  const configurations = new Map();
  const projectOf = new Map();
  const resolutions = new Map();
  const modules = new Map();
  const watched = new Map();
  const libraries = new Map(getLibFiles().map((lib) => [lib.fileName, lib.text]));
  const libDirectory = resolve('/.krasl-typescript/lib');
  const library = (file) => dirname(resolve(file)) === libDirectory ? libraries.get(basename(file)) : undefined;
  const modified = (file) => ts.sys.getModifiedTime?.(file)?.getTime();
  const watch = (file) => { if (!watched.has(file)) watched.set(file, modified(file)); };
  const readConfig = (file) => { watch(file); return ts.sys.readFile(file); };
  const invalidate = () => {
    configurations.clear();
    projectOf.clear();
    resolutions.clear();
    modules.clear();
    watched.clear();
  };
  const optionsFor = (from) => {
    const dir = dirname(from);
    let project = projectOf.get(dir);
    if (project === undefined) {
      project = ts.findConfigFile(dir, ts.sys.fileExists) ?? '';
      projectOf.set(dir, project);
    }
    let options = configurations.get(project);
    if (!options) {
      const config = project && ts.readConfigFile(project, readConfig);
      options = config && !config.error
        ? { ...defaults, ...ts.parseJsonConfigFileContent(config.config, { ...ts.sys, readFile: readConfig }, dirname(project), undefined, project).options }
        : defaults;
      configurations.set(project, options);
    }
    return { dir, project, options };
  };
  /** @param {string} file @param {ts.CompilerOptions} options @param {string} language @param {string | null} [virtual] @param {{file:string, virtualFile:string, position:(off:number) => {line:number, character:number}} | null} [origin] */
  const load = (file, options, language, virtual = null, origin = null) => {
    const host = ts.createCompilerHost(options);
    const { fileExists, readFile, getSourceFile } = host;
    const overlay = (name) => virtual !== null && resolve(name) === resolve(file) ? virtual : library(name);
    host.getDefaultLibLocation = () => libDirectory;
    host.getDefaultLibFileName = (options) => join(libDirectory, ts.getDefaultLibFileName(options));
    host.fileExists = (file) => overlay(file) !== undefined || fileExists(file);
    host.readFile = (file) => {
      const text = overlay(file);
      if (text !== undefined) return text;
      if (file.endsWith('.json')) watch(file);
      return readFile(file);
    };
    host.getSourceFile = (file, version, onError, createNew) => {
      const text = overlay(file);
      return text === undefined ? getSourceFile(file, version, onError, createNew) : ts.createSourceFile(file, text, version);
    };
    const program = ts.createProgram([file], options, host);
    const checker = program.getTypeChecker();
    for (const dependency of program.getSourceFiles()) {
      if (!program.isSourceFileDefaultLibrary(dependency) && !(virtual !== null && resolve(dependency.fileName) === resolve(file))) watch(dependency.fileName);
    }
    const source = program.getSourceFile(file);
    const sym = source && checker.getSymbolAtLocation(source);
    return sym ? new TypeScriptTypes(checker, language, origin).export(sym) : null;
  };
  return {
    invalidate,
    refresh() {
      for (const [file, mtime] of watched) {
        if (modified(file) !== mtime) { invalidate(); return; }
      }
      // New files and configurations may change the resolution of a previously missing import.
      projectOf.clear();
      resolutions.clear();
    },
    /** @param {string} from @param {string} spec @param {string} [language] @returns {import('./index.js').TypedExport | null} */
    module(from, spec, language = 'ts') {
      const { dir, project, options } = optionsFor(from);
      let cache = resolutions.get(options);
      if (!cache) {
        cache = ts.createModuleResolutionCache(dir, ts.sys.useCaseSensitiveFileNames ? (s) => s : (s) => s.toLowerCase(), options);
        resolutions.set(options, cache);
      }
      const extension = /\.([cm]?[jt]s|[jt]sx)$/i;
      const local = /^\.{1,2}[/\\]/.test(spec) && extension.test(spec) ? resolve(dir, spec) : null;
      const file = local && ts.sys.fileExists(local) ? local
        : ts.resolveModuleName(spec, `${from}.ts`, options, ts.sys, cache, undefined, ts.ModuleKind.ESNext).resolvedModule?.resolvedFileName;
      if (!file || !extension.test(file)) return null;
      const key = `${language}\0${project}\0${resolve(file)}`;
      if (modules.has(key)) return modules.get(key);
      const result = load(file, language === 'js' ? { ...options, allowJs: true } : options, language);
      modules.set(key, result);
      return result;
    },
    fragment(from, lang, code, position) {
      const file = resolve(`${from}.embedded.${lang === 'ts' ? 'tsx' : 'jsx'}`);
      const { options } = optionsFor(from);
      const src = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
      const names = new Set();
      const remember = (name) => {
        if (ts.isIdentifier(name)) names.add(name.text);
        else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
          for (const element of name.elements) if (ts.isBindingElement(element)) remember(element.name);
        }
      };
      for (const node of src.statements) {
        if (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
        if (ts.isVariableStatement(node)) for (const decl of node.declarationList.declarations) remember(decl.name);
        else if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node)) {
          if (node.name) remember(node.name);
        }
      }
      if (!names.size && !ts.isExternalModule(src)) return null;
      const text = `${code}\nexport { ${[...names].join(', ')} };\n`;
      return load(file, { ...options, allowJs: true }, lang, text, { file: from, virtualFile: file, position });
    },
  };
}

class TypeScriptTypes {
  /** @param {ts.TypeChecker} checker @param {string} language @param {{file:string, virtualFile:string, position:(off:number) => {line:number, character:number}} | null} origin */
  constructor(checker, language, origin) {
    this.checker = checker;
    this.language = language;
    this.origin = origin;
    /** @type {Map<ts.Type, Type>} */
    this.types = new Map();
    /** @type {Map<ts.Symbol, import('./index.js').TypedExport>} */
    this.exports = new Map();
  }

  /** @param {ts.Symbol} input @returns {import('./index.js').TypedExport} */
  export(input) {
    const { checker } = this;
    const sym = input.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(input) : input;
    const hit = this.exports.get(input);
    if (hit) return hit;
    const declaration = sym.valueDeclaration ?? sym.declarations?.[0];
    const name = input.getName();
    const declarations = sym.declarations ?? [];
    const typeOnly = input.declarations?.some((d) => ts.isExportSpecifier(d) && (d.isTypeOnly || d.parent.parent.isTypeOnly));
    const flags = sym.flags;
    /** @type {Map<string, ts.Symbol> | undefined} */
    let children;
    const childSymbols = () => {
      if (!children) {
        children = new Map();
        const runtimeExports = checker.getExportsOfModule(sym);
        for (const child of runtimeExports) children.set(child.getName(), child);
      }
      return children;
    };
    /** @type {import('./index.js').TypedExport} */
    const entry = {
      name,
      language: this.language,
      kind: flags & ts.SymbolFlags.TypeAlias ? 'type' : flags & ts.SymbolFlags.Interface ? 'interface'
        : flags & ts.SymbolFlags.Class ? 'class' : flags & ts.SymbolFlags.Enum ? 'enum'
          : flags & ts.SymbolFlags.Namespace ? 'namespace' : 'value',
      documentation: () => ts.displayPartsToString(sym.getDocumentationComment(checker)),
      definition: () => {
        const decl = declarations[0];
        if (!decl) return null;
        const named = /** @type {ts.NamedDeclaration} */ (decl).name ?? decl;
        const source = decl.getSourceFile();
        const origin = this.origin;
        if (origin && resolve(source.fileName) === origin.virtualFile) {
          return { file: origin.file, start: origin.position(named.getStart(source)), end: origin.position(named.getEnd()) };
        }
        return {
          file: source.fileName,
          start: source.getLineAndCharacterOfPosition(named.getStart(source)),
          end: source.getLineAndCharacterOfPosition(named.getEnd()),
        };
      },
      child: (name) => { const child = childSymbols().get(name); return child ? this.export(child) : null; },
      names: () => [...childSymbols().keys()],
      value: () => {
        if (typeOnly || !(sym.flags & ts.SymbolFlags.Value) || !declaration) return null;
        const type = this.convert(checker.getTypeOfSymbolAtLocation(sym, declaration));
        return type.k === 'any' ? this.jsxBinding(declaration, type) : type;
      },
      type: () => {
        if (!(sym.flags & ts.SymbolFlags.Type)) return null;
        const declared = checker.getDeclaredTypeOfSymbol(sym);
        const params = declarations.flatMap((n) =>
          ts.isInterfaceDeclaration(n) || ts.isClassDeclaration(n) || ts.isTypeAliasDeclaration(n) ? [...n.typeParameters ?? []] : []);
        const tparams = params.map((n) => this.convert(checker.getTypeAtLocation(n))).filter((t) => t.k === 'tparam');
        return { type: this.convert(declared), tparams };
      },
    };
    this.exports.set(input, entry);
    return entry;
  }

  /** @param {ts.BindingElement} binding @returns {import('./index.js').PathSeg | null} */
  bindingKey(binding) {
    if (ts.isArrayBindingPattern(binding.parent)) {
      const index = binding.parent.elements.indexOf(binding);
      return binding.dotDotDotToken ? { rest: true, from: index } : index;
    }
    if (binding.dotDotDotToken) {
      const omit = binding.parent.elements.filter((part) => !part.dotDotDotToken).map((part) => this.bindingKey(part));
      return omit.every((key) => typeof key === 'string') ? { rest: true, omit } : null;
    }
    const name = binding.propertyName ?? binding.name;
    return ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : null;
  }

  /** @param {ts.Node} declaration @param {Type} fallback @returns {Type} */
  jsxBinding(declaration, fallback) {
    if (declaration.getSourceFile().languageVariant !== ts.LanguageVariant.JSX) return fallback;
    const path = [];
    let root = declaration;
    while (ts.isBindingElement(root)) {
      const key = this.bindingKey(root);
      if (key === null) return fallback;
      path.unshift({ key, initializer: root.initializer });
      root = root.parent.parent;
    }
    if (!ts.isVariableDeclaration(root) || !root.initializer || root.type || ts.getJSDocType(root)) return fallback;
    let value = this.jsxResult(root.initializer, 'expr', UNKNOWN);
    if (value.k === 'unknown') return fallback;
    for (const step of path) {
      const def = step.initializer && this.convert(this.checker.getTypeAtLocation(step.initializer));
      value = projectBinding(value, step.key, def);
    }
    return value;
  }

  /** @param {ts.Node} node @param {'expr' | 'body'} form @param {Type} fallback @param {number} [depth] @returns {Type} */
  jsxResult(node, form, fallback, depth = 0) {
    if (depth > 12 || node.getSourceFile().languageVariant !== ts.LanguageVariant.JSX) return fallback;
    if (form === 'expr' && ts.isPropertyAccessExpression(node) && !node.questionDotToken) {
      const source = this.jsxResult(node.expression, form, UNKNOWN, depth + 1);
      return source.k === 'unknown' ? fallback : projectBinding(source, node.name.text);
    }
    if (form === 'expr' && ts.isIdentifier(node)) {
      const target = this.checker.getSymbolAtLocation(node)?.valueDeclaration;
      if (target && ts.isVariableDeclaration(target) && target.initializer && !target.type && !ts.getJSDocType(target) &&
          ts.isVariableDeclarationList(target.parent) && target.parent.flags & ts.NodeFlags.Const) {
        return this.jsxResult(target.initializer, form, fallback, depth + 1);
      }
    }
    const body = ts.isBlock(node) ? node.getText().slice(1, -1) : node.getText();
    if (!/<[A-Za-z_$>]/.test(body)) return fallback;
    const { checker } = this;
    return jsxValue(body, form, (name) => {
      const [head, ...rest] = name.split('.');
      const symbol = checker.resolveName(head, node, ts.SymbolFlags.Value, false);
      if (!symbol) return UNKNOWN;
      let type = checker.getTypeOfSymbolAtLocation(symbol, node);
      for (const key of rest) {
        const member = checker.getPropertyOfType(type, key);
        if (!member) return UNKNOWN;
        type = checker.getTypeOfSymbolAtLocation(member, node);
      }
      return this.convert(type);
    }) ?? fallback;
  }

  /** @param {ts.Type} source @returns {Type} */
  convert(source) {
    const hit = this.types.get(source);
    if (hit) return hit;
    // Keep recursive properties lazy while their containing shape is being converted.
    const name = source.aliasSymbol?.name ?? source.symbol?.name ?? 'recursive type';
    const read = () => this.types.get(source) ?? UNKNOWN;
    this.types.set(source, { k: 'ref', name, get: read, subst: (map) => ({ k: 'ref', name, get: () => subst(read(), map) }) });
    let result = this.convertType(source);
    const symbol = source.aliasSymbol ?? source.symbol;
    if (symbol && (symbol.flags & (ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Interface | ts.SymbolFlags.Class | ts.SymbolFlags.Enum)) &&
        !symbol.declarations?.some((d) => /[/\\]lib\.[^/\\]+\.d\.ts$/.test(d.getSourceFile().fileName))) {
      const ref = /** @type {ts.TypeReference} */ (source);
      const args = source.aliasTypeArguments ?? (ref.target ? this.checker.getTypeArguments(ref) : []);
      result = { ...result, alias: { name: symbol.name, args: args.map((a) => this.convert(a)), declaration: { entry: this.export(symbol) } } };
    }
    this.types.set(source, result);
    return result;
  }

  /** @param {ts.Type} source @returns {Type} */
  convertType(source) {
    const { checker } = this;
    const f = source.flags;
    if (f & ts.TypeFlags.Any) return ANY;
    if (f & ts.TypeFlags.Unknown) return TOP;
    if (f & ts.TypeFlags.Never) return NEVER;
    if (f & (ts.TypeFlags.Void | ts.TypeFlags.Undefined | ts.TypeFlags.Null)) return NIL;
    if (source.isLiteral() && (typeof source.value === 'number' || typeof source.value === 'string')) return lit(source.value);
    if (f & ts.TypeFlags.BooleanLiteral) return lit(checker.typeToString(source) === 'true');
    if (f & ts.TypeFlags.StringLike) return STR;
    if (f & ts.TypeFlags.NumberLike) return NUM;
    if (f & ts.TypeFlags.BooleanLike) return BOOL;
    if (f & ts.TypeFlags.BigIntLike) return BIGINT;
    if (source.isUnion()) return union(...source.types.map((t) => this.convert(t)));
    if (source.isIntersection()) return intersect(...source.types.map((t) => this.convert(t)));
    if (f & ts.TypeFlags.TypeParameter) {
      const parameter = /** @type {ts.TypeParameter} */ (source);
      /** @type {TParam} */
      const p = { k: 'tparam', id: source, name: source.symbol?.name ?? checker.typeToString(source) };
      this.types.set(source, p);
      const constraint = parameter.getConstraint();
      const fallback = parameter.getDefault();
      if (constraint && constraint !== source) p.bound = this.convert(constraint);
      if (fallback && fallback !== source) p.def = this.convert(fallback);
      return p;
    }
    if (!(f & (ts.TypeFlags.Object | ts.TypeFlags.NonPrimitive))) return UNKNOWN;
    const reference = /** @type {ts.TypeReference} */ (source);
    const args = reference.target ? checker.getTypeArguments(reference) : [];
    const name = source.symbol?.name;
    if (checker.isTupleType(source)) {
      const target = /** @type {ts.TupleType} */ (reference.target);
      const values = args.map((a, i) => target.elementFlags[i] & ts.ElementFlags.Optional ? union(this.convert(a), NIL) : this.convert(a));
      const rest = target.elementFlags.findIndex((flag) => flag & ts.ElementFlags.Variable);
      if (rest !== -1 && rest !== values.length - 1) return { k: 'list', of: union(...values), ro: target.readonly };
      return { k: 'tuple', of: rest === -1 ? values : values.slice(0, rest), rest: rest === -1 ? undefined : values[rest], ro: target.readonly };
    }
    if (checker.isArrayType(source)) return { k: 'list', of: args[0] ? this.convert(args[0]) : UNKNOWN, ro: name === 'ReadonlyArray' };
    if (name && jsType(name) && source.symbol?.declarations?.some((n) => /^lib\..*\.d\.ts$/.test(n.getSourceFile().fileName.split(/[/\\]/).at(-1) ?? ''))) {
      return { k: 'js', name, args: args.map((a) => this.convert(a)) };
    }
    const calls = source.getCallSignatures();
    const constructors = source.getConstructSignatures();
    if (calls.length || constructors.length) {
      const signatures = (calls.length ? calls : constructors).map((sig) => this.signature(sig, name));
      return { ...signatures[0], overloads: signatures.length > 1 ? signatures : undefined, constructOnly: !calls.length };
    }
    const fields = new Map();
    const opt = new Set();
    const ro = new Set();
    const methods = new Set();
    for (const p of checker.getPropertiesOfType(source)) {
      const decl = p.valueDeclaration ?? p.declarations?.[0];
      if (decl && ts.canHaveModifiers(decl) && ts.getModifiers(decl)?.some((m) => m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword)) continue;
      const prop = p.getName();
      if (prop.startsWith('__@') || prop.startsWith('#')) continue;
      const optional = !!(p.flags & ts.SymbolFlags.Optional);
      if (optional) opt.add(prop);
      if (p.flags & ts.SymbolFlags.Method) methods.add(prop);
      if (decl && ts.canHaveModifiers(decl) && ts.getModifiers(decl)?.some((m) => m.kind === ts.SyntaxKind.ReadonlyKeyword)) ro.add(prop);
      const field = checker.getTypeOfSymbol(p);
      // Optionality already represents an absent property. Keep explicit null
      // separate so a destructuring default can fill absence without removing it.
      const present = optional && field.isUnion()
        ? union(...field.types.filter((t) => !(t.flags & ts.TypeFlags.Undefined)).map((t) => this.convert(t)))
        : this.convert(field);
      fields.set(prop, present);
    }
    const indexes = checker.getIndexInfosOfType(source);
    const key = indexes.length ? union(...indexes.map((i) => this.convert(i.keyType))) : undefined;
    const value = indexes.length ? union(...indexes.map((i) => this.convert(i.type))) : undefined;
    return { k: 'dict', fields, opt, ro, methods, key, value, decl: true };
  }

  /** @param {ts.Signature} sig @param {string} [name] @returns {FunctionType} */
  signature(sig, name) {
    const tparams = sig.getTypeParameters()?.map((p) => this.convert(p)).filter((p) => p.k === 'tparam');
    const params = sig.getParameters().map((p) => {
      const n = p.valueDeclaration;
      const parameter = n && ts.isParameter(n) ? n : undefined;
      return {
        name: p.name, label: p.name, type: this.convert(this.checker.getTypeOfSymbol(p)),
        optional: !!(parameter?.questionToken || parameter?.initializer || (p.flags & ts.SymbolFlags.Optional)),
        rest: !!parameter?.dotDotDotToken,
      };
    });
    return { k: 'fn', name, params, tparams, ret: () => {
      const type = this.convert(sig.getReturnType());
      const decl = sig.getDeclaration();
      if (type.k !== 'any' || !decl || !('body' in decl) || !decl.body || decl.type || ts.getJSDocReturnType(decl)) return type;
      return this.jsxResult(decl.body, ts.isBlock(decl.body) ? 'body' : 'expr', type);
    } };
  }
}
