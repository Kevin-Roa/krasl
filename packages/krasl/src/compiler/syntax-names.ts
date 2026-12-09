export const KEYWORDS = new Set([
  'let', 'var', 'fn', 'return', 'if', 'elif', 'else', 'match', 'for', 'in', 'while', 'loop',
  'break', 'continue', 'try', 'catch', 'finally', 'throw', 'class', 'extends', 'self', 'super',
  'use', 'export', 'as', 'async', 'await', 'and', 'or', 'not', 'is', 'true', 'false', 'nil',
  'new', 'do', 'yield', 'static', 'defer',
]);

export type ForeignLanguage = 'js' | 'ts' | 'py' | 'r' | 'lua';
export const LANG_ALIASES: Readonly<Partial<Record<string, ForeignLanguage>>> = Object.assign(Object.create(null), {
  js: 'js', javascript: 'js',
  ts: 'ts', typescript: 'ts',
  jsx: 'js', tsx: 'ts',
  py: 'py', python: 'py',
  r: 'r',
  lua: 'lua',
});
