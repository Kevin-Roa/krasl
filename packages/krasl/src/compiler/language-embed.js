import { KraslSyntaxError } from './lexer.js';

export function embedError(node, file, src, message, offset = 0) {
  let line = node.sourceLine, column = 1;
  if (Number.isInteger(offset)) {
    const end = Math.max(0, Math.min(offset, node.source.length));
    for (let i = 0; i < end; i++) {
      if (node.source[i] === '\n') { line++; column = 1; }
      else column++;
    }
  }
  return new KraslSyntaxError(`${node.tag}: ${message}`, file, line, column, src);
}

function literal(value) {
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

export function transformLanguageEmbed(node, registry, opts) {
  try {
    const plugin = registry.get(node.tag);
    const transform = registry.prepared(plugin);
    const out = transform({
      source: node.source,
      file: opts.file,
      line: node.sourceLine,
      column: 1,
      target: opts.target || 'node',
      host: opts.host || 'node',
      jsxImportSource: opts.jsxImportSource || 'react',
    });
    if (out?.kind === 'error') throw embedError(node, opts.file, opts.src, out.message, out.offset);
    if (out?.kind === 'value') return { ...out, code: `(${literal(out.value)})` };
    if (out?.kind === 'javascript' && typeof out.body === 'string') return out;
    throw new TypeError('expected a language transform result');
  } catch (error) {
    if (error instanceof KraslSyntaxError) throw error;
    throw embedError(node, opts.file, opts.src, error instanceof Error ? error.message : String(error));
  }
}
