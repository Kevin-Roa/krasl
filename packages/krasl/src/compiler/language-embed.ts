import type { LanguageEmbed } from './ast.js';
import type { LanguageRegistry, LanguageValue } from '../language.js';
import type { CompileOptions } from './options.js';
import { mapOffset, pluginHoles, pluginSyntax, rewriteHoles } from './plugin-syntax.js';
import type { ScopeSlot } from './plugin-syntax.js';

type BoundSlot = ScopeSlot & { expr: string }

import { KraslSyntaxError } from './lexer.js';

export interface ScopeBinding { name: string; expr: string }
export interface CompiledEmbed { kind: 'value' | 'javascript'; code: string; value?: LanguageValue; scopeParams?: { parameter: string; expr: string }[]; dependencies?: readonly string[]; body?: string; imports?: readonly { specifier: string; parameter: string }[]; sourceLines?: readonly (number | undefined)[] }

export function embedError(node: LanguageEmbed, file: string, src: string, message: string, offset = 0) {
  let line = node.sourceLine, column = node.sourceColumn || 1;
  if (Number.isInteger(offset)) {
    const end = Math.max(0, Math.min(offset, node.source.length));
    for (let i = 0; i < end; i++) {
      if (node.source[i] === '\n') { line++; column = node.sourceColumn || 1; }
      else column++;
    }
  }
  return new KraslSyntaxError(`${node.tag}: ${message}`, file, line, column, src);
}

function literal(value: unknown): string {
  switch (typeof value) {
    case 'number':
      if (Object.is(value, -0)) return '-0';
      if (Number.isNaN(value)) return '(0/0)';
      if (!Number.isFinite(value)) return value < 0 ? '-1e999' : '1e999';
      return String(value);
    case 'bigint': return `${value}n`;
    case 'boolean': case 'string': return JSON.stringify(value);
    case 'object': {
      if (value === null) return 'null';
      if (Array.isArray(value)) return `[${value.map(literal).join(',')}]`;
      if ([Object.prototype, null].includes(Object.getPrototypeOf(value))) {
        const entries = Object.entries(value).map(([key, item]) => {
          const name = JSON.stringify(key);
          return `${key === '__proto__' ? `[${name}]` : name}:${literal(item)}`;
        });
        return `{${entries.join(',')}}`;
      }
    }
  }
  throw new TypeError('expected a language value containing only data');
}

export function transformLanguageEmbed(node: LanguageEmbed, registry: LanguageRegistry | undefined, opts: Pick<CompileOptions, 'target' | 'host' | 'jsxImportSource'> & { file: string; src: string }, bindings: readonly ScopeBinding[] = []): CompiledEmbed {
  try {
    const plugin = registry?.get(node.tag);
    const transform = plugin && registry?.prepared(plugin);
    if (!transform) throw new TypeError('language transform is not loaded');
    const scan = pluginSyntax(plugin).scan;
    const wanted = new Set(node.form === 'file' ? [] : bindings.map((binding) => binding.name));
    const holes = wanted.size ? pluginHoles(scan, node.source).filter((hole) => wanted.has(hole.name)) : [];
    const rewritten = holes.length ? rewriteHoles(scan, node.source, holes) : undefined;
    const slots = (rewritten?.slots ?? []).map((slot) => ({ ...slot, expr: bindings.find((binding) => binding.name === slot.name)?.expr ?? 'null' }));
    const out = transform({
      source: rewritten?.source ?? node.source,
      file: opts.file,
      line: node.sourceLine,
      column: node.sourceColumn || 1,
      target: opts.target || 'node',
      host: opts.host || 'node',
      jsxImportSource: opts.jsxImportSource || 'react',
    });
    if (out?.kind === 'error') throw embedError(node, opts.file, opts.src, out.message, rewritten ? mapOffset(out.offset ?? 0, rewritten.edits) : out.offset);
    if (out?.kind === 'value') return { kind: 'value', value: out.value, dependencies: out.dependencies, code: `(${emitValue(out.value, slots)})` };
    if (out?.kind === 'javascript' && typeof out.body === 'string') {
      return { ...out, kind: 'javascript', code: '', scopeParams: slots.filter((slot) => slot.parameter).map((slot) => ({ parameter: slot.parameter as string, expr: slot.expr })) };
    }
    throw new TypeError('expected a language transform result');
  } catch (error) {
    if (error instanceof KraslSyntaxError) throw error;
    throw embedError(node, opts.file, opts.src, error instanceof Error ? error.message : String(error));
  }
}

function emitValue(value: unknown, slots: BoundSlot[]): string {
  if (!slots.length) return literal(value);
  const exact = new Map(slots.map((slot) => [slot.find, `(${slot.expr})`]));
  const walk = (item: unknown): string => {
    if (typeof item === 'string') {
      if (exact.has(item)) return exact.get(item) as string;
      if (slots.some((slot) => item.includes(slot.find))) return spliceText(item, slots);
      return JSON.stringify(item);
    }
    if (Array.isArray(item)) return `[${item.map(walk).join(',')}]`;
    if (item && typeof item === 'object') {
      const proto = Object.getPrototypeOf(item);
      if (proto === Object.prototype || proto === null) {
        return `{${Object.entries(item).map(([key, child]) => {
          const name = JSON.stringify(key);
          return `${key === '__proto__' ? `[${name}]` : name}:${walk(child)}`;
        }).join(',')}}`;
      }
    }
    return literal(item);
  };
  return walk(value);
}

function spliceText(value: string, slots: BoundSlot[]) {
  let text = value;
  const marks: string[] = [];
  slots.forEach((slot, index) => {
    if (!text.includes(slot.find)) return;
    text = text.split(slot.find).join(`\u0000${index}\u0000`);
    marks[index] = `(${slot.expr})`;
  });
  const bits = text.split(/\u0000(\d+)\u0000/);
  const pieces: string[] = [];
  for (let i = 0; i < bits.length; i++) {
    if (i % 2 === 0) { if (bits[i]) pieces.push(JSON.stringify(bits[i])); }
    else pieces.push(marks[Number(bits[i])]);
  }
  return pieces.join('+') || '""';
}
