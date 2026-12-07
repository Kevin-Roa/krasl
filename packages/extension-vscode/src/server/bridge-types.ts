import { deref, type Type } from '@krasl/krasl/types';

const PRIMITIVES: Record<string, Record<string, string>> = {
  ts: { int: 'number', num: 'number', float: 'number', str: 'string', bool: 'boolean', nil: 'null', bigint: 'bigint' },
  py: { int: 'int', num: 'Union[int, float]', float: 'float', str: 'str', bool: 'bool', nil: 'None', bigint: 'int' },
  lua: { int: 'integer', num: 'number', float: 'number', str: 'string', bool: 'boolean', nil: 'nil', bigint: 'number' },
  r: { int: 'integer', num: 'numeric', float: 'numeric', str: 'character', bool: 'logical', nil: 'NULL', bigint: 'numeric' },
};

export function bridgeType(type: Type, language: string, depth = 0): string | null {
  const lang = language === 'js' ? 'ts' : language;
  const t = deref(type);
  if (depth > 3) return null;
  const primitive = PRIMITIVES[lang]?.[t.k === 'lit' ? t.base : t.k];
  if (primitive) return primitive;
  const any = lang === 'py' ? 'Any' : 'any';
  const show = (value: Type) => bridgeType(value, lang, depth + 1) ?? any;
  if (t.k === 'union' || t.k === 'inter') {
    if (lang === 'r') return null;
    const items = [...new Set(t.of.map(show))];
    if (items.length === 1) return items[0];
    return lang === 'py' ? 'Union[' + items.join(', ') + ']' : items.join(t.k === 'inter' && lang === 'ts' ? ' & ' : ' | ');
  }
  if (t.k === 'foreignInstance') return t.lang === lang ? t.name : null;
  if (t.k === 'tparam') return t.bound ? show(t.bound) : null;
  if (t.k === 'list' || t.k === 'set' || t.k === 'tuple') {
    const items = [...new Set((t.k === 'tuple' ? t.of : [t.of]).map(show))];
    if (lang === 'ts' && t.k === 'tuple') return '[' + t.of.map(show).join(', ') + ']';
    const item = items.length === 1 ? items[0] : lang === 'py' ? 'Union[' + items.join(', ') + ']' : items.join(' | ');
    if (lang === 'py') return (t.k === 'set' ? 'set' : 'list') + '[' + item + ']';
    if (lang === 'lua') return '(' + item + ')[]';
    if (lang === 'r') return items.length === 1 && item !== any ? item + ' vector' : 'list';
    return (t.k === 'set' ? 'Set' : 'Array') + '<' + item + '>';
  }
  if (t.k === 'dict') {
    if (lang === 'r') return 'named list';
    if (lang === 'lua') return 'table';
    if (lang === 'py') return 'dict[str, ' + (t.value ? show(t.value) : 'Any') + ']';
    if (t.fields?.size && t.fields.size <= 16) {
      return '{ ' + [...t.fields].map(([name, value]) => JSON.stringify(name) + (t.opt?.has(name) ? '?: ' : ': ') + show(value)).join('; ') + ' }';
    }
    return 'Record<string, ' + (t.value ? show(t.value) : any) + '>';
  }
  if (t.k === 'fn') {
    if (lang === 'r') return 'function';
    const ret = show(t.ret());
    const ps = t.params ?? [];
    if (lang === 'py') return 'Callable[[' + ps.map((p) => p.type ? show(p.type) : any).join(', ') + '], ' + ret + ']';
    const params = ps.map((p, i) => {
      const name = /^[A-Za-z_$]\w*$/.test(p.name) ? p.name : 'arg' + (i + 1);
      return (p.rest ? '...' : '') + name + (p.optional && !p.rest ? '?' : '') + ': ' + (p.type ? show(p.type) : any);
    });
    return lang === 'lua' ? 'fun(' + params.join(', ') + '): ' + ret : '(' + params.join(', ') + ') => ' + ret;
  }
  if (t.k === 'js' && lang === 'ts') {
    return t.name + (t.args?.length ? '<' + t.args.map(show).join(', ') + '>' : '');
  }
  return null;
}
