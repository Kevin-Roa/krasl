// Names provided by the Krasl runtime prelude (`__k.builtins`).
// The compiler imports only the ones a module actually uses.
export const BUILTIN_NAMES = new Set([
  'print', 'eprint', 'len', 'range', 'str', 'num', 'int', 'float', 'bool', 'list', 'dict', 'set',
  'type', 'keys', 'values', 'entries', 'items', 'map', 'filter', 'reduce', 'sum', 'min', 'max',
  'abs', 'round', 'floor', 'ceil', 'sqrt', 'sorted', 'reversed', 'zip', 'enumerate', 'any', 'all',
  'join', 'split', 'repr', 'input', 'sleep', 'assert', 'json', 'tojs', 'now', 'random', 'randint',
  'choice', 'shuffle', 'chars', 'first', 'last', 'count', 'unique', 'flatten', 'chunk', 'group_by',
  'sort_by', 'format', 'exit', 'fn_name', 'is_nil', 'freeze', 'copy', 'deepcopy', 'hash', 'ord', 'chr',
  'hex', 'bin', 'polyglot', 'env', 'args', 'readfile', 'writefile', 'pyimport', 'rlib', 'luareq',
  'inspect', 'clamp', 'lerp', 'pi', 'inf', 'nan', 'divmod', 'pow', 'log', 'exp', 'sin', 'cos', 'tan',
  'atan2', 'time',
]);
