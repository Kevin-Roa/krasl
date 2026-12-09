import type { LanguageRegistry, LanguageValue } from '../language.js';
import { pluginHoles, pluginSyntax, resolvePluginPath, rewriteHoles } from '../compiler/plugin-syntax.js';
import { ANY, BIGINT, FLOAT, NIL, STR, UNKNOWN, deref, lit, list, show, union } from './model.js';
import { jsxElement } from './jsx-values.js';
import type { Type, TypedExport } from './index.js';

const CORE = new Set(['krasl', 'js', 'ts', 'py', 'r', 'lua']);

export function isPluginLang(registry: LanguageRegistry | undefined, lang: string) {
  return !!registry?.get(lang) && !CORE.has(lang);
}

/** Type of an embed body. String and MDX plugins do not need to run. Data plugins use their loaded transform. */
export function pluginSourceType(registry: LanguageRegistry | undefined, tag: string, source: string, lookup: (name: string) => Type | null, file = '<krasl>'): Type {
  const plugin = registry?.get(tag);
  if (!plugin) return ANY;
  if (plugin.resultType === 'string') return STR;
  if (pluginSyntax(plugin).scan === 'mdx') return componentType();
  const transform = registry?.prepared(plugin);
  if (!transform) return ANY;
  const scan = pluginSyntax(plugin).scan;
  const holes = pluginHoles(scan, source).filter((hole) => lookup(hole.name));
  const rewritten = holes.length ? rewriteHoles(scan, source, holes) : undefined;
  const slots = new Map<string, Type>();
  for (const slot of rewritten?.slots ?? []) {
    const type = lookup(slot.name);
    if (type) slots.set(slot.find, type);
  }
  try {
    const out = transform({
      source: rewritten?.source ?? source,
      file, line: 1, column: 1, target: 'node', host: 'node', jsxImportSource: 'react',
    });
    if (out?.kind === 'value') return valueType(out.value, slots);
    if (out?.kind === 'javascript') return componentType();
  } catch { /* an invalid embed stays untyped */ }
  return ANY;
}

/** Type of `use <plugin> "./file"`, or null when the file cannot be read. */
export function pluginFileType(registry: LanguageRegistry | undefined, tag: string, fromFile: string | null, spec: string, name: string | null, read: ((file: string) => string | null) | undefined): Type | null {
  const plugin = registry?.get(tag);
  if (!plugin || !fromFile || !read) return null;
  let path: string;
  try { path = resolvePluginPath(fromFile, spec, tag, pluginSyntax(plugin).extensions ?? [`.${plugin.id}`]); }
  catch { return null; }
  let source: string | null;
  try { source = read(path); } catch { source = null; }
  if (source == null) return null;
  const type = pluginSourceType(registry, tag, source.replace(/\r\n/g, '\n'), () => null, path);
  if (name === null) return type;
  if (type.k === 'dict' && type.fields?.has(name)) return type.fields.get(name) ?? UNKNOWN;
  return UNKNOWN;
}

/** Keys of a plugin file, so `use json "./settings.json" { }` can list `title` and `draft`. */
export function pluginModuleExport(spec: string, type: Type): TypedExport | null {
  const value = deref(type);
  if (value.k !== 'dict' || !value.fields?.size) return null;
  const fields = value.fields;
  const child = (name: string): TypedExport | null => fields.has(name) ? {
    name, kind: 'value', language: 'krasl',
    child: () => null, names: () => [], type: () => null,
    value: () => fields.get(name) ?? null,
    documentation: () => `${name}: ${show(fields.get(name) ?? ANY)}`,
  } : null;
  return {
    name: spec, kind: 'namespace', language: 'krasl',
    names: () => [...fields.keys()], child, type: () => null, value: () => value,
  };
}

function componentType(): Type {
  return {
    k: 'fn',
    params: [{ name: 'props', label: 'props', optional: true, type: { k: 'dict', fields: null, value: ANY, open: true } }],
    ret: () => jsxElement(),
  };
}

function valueType(value: LanguageValue, slots: Map<string, Type>): Type {
  switch (typeof value) {
    case 'string':
      if (slots.has(value)) return slots.get(value) as Type;
      if ([...slots.keys()].some((find) => value.includes(find))) return STR;
      return lit(value);
    case 'number': return Number.isFinite(value) ? lit(value) : FLOAT;
    case 'bigint': return BIGINT;
    case 'boolean': return lit(value);
    case 'object': {
      if (value === null) return NIL;
      if (Array.isArray(value)) return list(value.length ? union(...value.map((item) => valueType(item, slots))) : UNKNOWN);
      const fields = new Map<string, Type>();
      for (const [key, item] of Object.entries(value)) fields.set(key, valueType(item, slots));
      return { k: 'dict', fields, decl: true };
    }
    default: return ANY;
  }
}
