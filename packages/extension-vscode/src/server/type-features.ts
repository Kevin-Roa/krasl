import {
  type Analysis, type Sym, type Type, type TypeDeclaration, type TypedExport,
  deref, inferFor, matchOpenBackIn, positionAt, resolveType, tokenIndexBefore,
} from '@krasl/krasl/types';

const TYPE_KINDS = new Set(['type', 'interface', 'typeParam', 'class', 'enum', 'enumMember', 'namespace']);

export function isTypeDeclaration(target: TypeDeclaration): boolean {
  if ('entry' in target) return target.entry.kind ? target.entry.kind !== 'value' : !!target.entry.type() || target.entry.names().length > 0;
  return !target.sym || TYPE_KINDS.has(target.sym.kind);
}

export function isLocalType(sym: Sym): boolean {
  return TYPE_KINDS.has(sym.kind);
}

/** The qualified name preceding a dot where another component is being written. */
export function qualifierBefore(a: Analysis, start: number): string[] {
  const tokens = a.tokens;
  const parts: string[] = [];
  let i = tokenIndexBefore(a, start);
  while (tokens[i]?.t === 'op' && tokens[i].v === '.') {
    const qualifier = tokens[i - 1];
    if (qualifier?.t !== 'id') break;
    parts.unshift(qualifier.v);
    i -= 2;
  }
  return parts;
}

export function resolveTypePath(a: Analysis, parts: string[], at: number): TypeDeclaration | null {
  const [head, ...tail] = parts;
  const sym = head && resolveType(a, head, at);
  return sym ? inferFor(a).typeDeclaration(sym, tail) : null;
}

/**
 * A named type under the cursor and the exact range of that type, including written generic
 * arguments. Leave a namespace qualifier as a separate symbol when hovering over it.
 */
export function typeReference(a: Analysis, word: { word: string; start: number; end: number }) {
  const parts = [...qualifierBefore(a, word.start), word.word];
  const tokens = a.tokens;
  const index = tokenIndexBefore(a, word.start + 1);
  if (tokens[index]?.s !== word.start) return null;
  const target = resolveTypePath(a, parts, word.start);
  const following = tokens[index + 1];
  if (following?.t === 'op' && following.v === '.') return { target, written: parts.join('.'), type: null };
  let end = word.end;
  if (following?.t === 'op' && following.v === '[' && !following.nl) {
    let depth = 1;
    for (let i = index + 2; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.t === 'op' && t.v === '[') depth++;
      else if (t.t === 'op' && t.v === ']' && --depth === 0) { end = t.e; break; }
    }
  }
  const start = tokens[index - 2 * (parts.length - 1)].s;
  const written = a.src.slice(start, end);
  return { target, written, type: inferFor(a).typeInRange({ start, end }) };
}

/** Type positions include the empty space before or inside an incomplete annotation. */
export function inTypePosition(a: Analysis, off: number): boolean {
  if ([...a.annotations, ...a.typePositions].some(([s, e]) => s <= off && off <= e)) return true;
  const tokens = a.tokens;
  const k = tokenIndexBefore(a, off);
  const prev = tokens[k];
  if (!prev) return false;
  const line = a.src.slice(a.lineStarts[positionAt(a, off).line], off);
  if (/^\s*(?:export\s+)?type\s+\w+(?:\[[^\]]*\])?\s*=\s*$/.test(line)) return true;
  if (/^\s*(?:export\s+)?interface\s+\w+(?:\[[^\]]*\])?\s+extends\s*$/.test(line)) return true;
  if (prev.t === 'op' && prev.v === '->') return true;
  if ((prev.t === 'kw' && prev.v === 'as' && !/^\s*(use|export)\b/.test(line)) ||
      (prev.t === 'id' && (prev.v === 'satisfies' || prev.v === 'implements'))) return true;
  if (prev.t !== 'op' || prev.v !== ':') return false;
  const name = tokens[k - 1], before = tokens[k - 2];
  if (!name || name.t !== 'id') return false;
  if (before?.t === 'kw' && (before.v === 'let' || before.v === 'var')) return true;
  // Incomplete function parameter lists can be identified by their opening parenthesis.
  for (let i = k - 1; i >= 0; i--) {
    const t = tokens[i];
    if (t.t !== 'op') continue;
    if (t.v === ')' || t.v === ']' || t.v === '}') { i = matchOpenBackIn(tokens, i); continue; }
    if (t.v === '(') return tokens[i - 1]?.v === 'fn' || tokens[i - 2]?.v === 'fn';
    if (t.v === '{' || t.v === ';') break;
  }
  return false;
}

export function typeDefinitions(type: Type, seen = new Set<Type>()): TypeDeclaration[] {
  if (seen.has(type)) return [];
  seen.add(type);
  if (type.alias?.declaration) return [type.alias.declaration];
  const t = deref(type);
  if (t !== type) return typeDefinitions(t, seen);
  if (t.k === 'class' || t.k === 'instance' || t.k === 'namespace') return [{ analysis: t.a, sym: t.sym }];
  if (t.k === 'union' || t.k === 'inter' || t.k === 'tuple') return t.of.flatMap((part) => typeDefinitions(part, seen));
  if (t.k === 'list' || t.k === 'set') return typeDefinitions(t.of, seen);
  if (t.k === 'fn') return typeDefinitions(t.ret(), seen);
  return [];
}

export function foreignDeclarationKind(entry: TypedExport): NonNullable<TypedExport['kind']> {
  return entry.kind ?? (entry.type() ? 'type' : entry.names().length ? 'namespace' : 'value');
}
