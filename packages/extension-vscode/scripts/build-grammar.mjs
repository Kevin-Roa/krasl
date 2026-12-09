// Generates syntaxes/krasl.tmLanguage.json (and the embeddedLanguages map in package.json).
// The grammar is declarative JSON; this script only exists because the language-tagged
// multi-line strings and the foreign-language regions repeat the same rule shape for ~35 tags.
//
//   node scripts/build-grammar.mjs           # write the grammar + update package.json
//   node scripts/build-grammar.mjs --check   # exit 1 if the checked-in files are stale
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILTIN_NAMES } from '../../krasl/dist/node/src/compiler/builtins-list.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const check = process.argv.includes('--check');

// ---------------------------------------------------------------------------
// Foreign languages embedded with `tag> line`, `tag { block }` and tag`inline`.
// ---------------------------------------------------------------------------
export const FOREIGN = [
  { tags: ['py', 'python'], scope: 'source.python', id: 'python', braces: true },
  { tags: ['r'], scope: 'source.r', id: 'r', braces: true },
  { tags: ['lua'], scope: 'source.lua', id: 'lua', braces: true },
  { tags: ['js', 'javascript'], scope: 'source.js', id: 'javascript', braces: true },
  { tags: ['jsx'], scope: 'source.js.jsx', id: 'javascriptreact', braces: true, jsx: true },
  { tags: ['ts', 'typescript'], scope: 'source.ts', id: 'typescript', braces: true },
  { tags: ['tsx'], scope: 'source.tsx', id: 'typescriptreact', braces: true, jsx: true },
];

// ---------------------------------------------------------------------------
// Language tags for multi-line strings: """sql / '''css (markdown-fence style).
// `id` is the VS Code language id (for embeddedLanguages); null = no language mapping.
// ---------------------------------------------------------------------------
export const STRING_TAGS = [
  { tags: ['sql'], scope: 'source.sql', id: 'sql' },
  { tags: ['html'], scope: 'text.html.basic', id: 'html' },
  { tags: ['css'], scope: 'source.css', id: 'css' },
  { tags: ['scss'], scope: 'source.css.scss', id: 'scss' },
  { tags: ['jsonc'], scope: 'source.json.comments', id: 'jsonc' },
  { tags: ['json'], scope: 'source.json', id: 'json' },
  { tags: ['yaml', 'yml'], scope: 'source.yaml', id: 'yaml' },
  { tags: ['toml'], scope: 'source.toml', id: 'toml' },
  { tags: ['xml', 'svg'], scope: 'text.xml', id: 'xml' },
  { tags: ['markdown', 'md'], scope: 'text.html.markdown', id: 'markdown' },
  { tags: ['graphql', 'gql'], scope: 'source.graphql', id: 'graphql' },
  { tags: ['sh', 'bash', 'shell', 'zsh'], scope: 'source.shell', id: 'shellscript' },
  { tags: ['powershell', 'ps1', 'pwsh'], scope: 'source.powershell', id: 'powershell' },
  { tags: ['regex', 'regexp'], scope: 'source.regexp.python', id: null, embed: 'regexp' },
  { tags: ['dockerfile', 'docker'], scope: 'source.dockerfile', id: 'dockerfile' },
  { tags: ['ini'], scope: 'source.ini', id: 'ini' },
  { tags: ['c'], scope: 'source.c', id: 'c' },
  { tags: ['cpp', 'c\\+\\+'], scope: 'source.cpp', id: 'cpp' },
  { tags: ['rust', 'rs'], scope: 'source.rust', id: 'rust' },
  { tags: ['go'], scope: 'source.go', id: 'go' },
  { tags: ['java'], scope: 'source.java', id: 'java' },
  { tags: ['csharp', 'cs', 'c#'], scope: 'source.cs', id: 'csharp' },
  { tags: ['python', 'py'], scope: 'source.python', id: 'python' },
  { tags: ['r'], scope: 'source.r', id: 'r' },
  { tags: ['lua'], scope: 'source.lua', id: 'lua' },
  { tags: ['jsx'], scope: 'source.js.jsx', id: 'javascriptreact' },
  { tags: ['tsx'], scope: 'source.tsx', id: 'typescriptreact' },
  { tags: ['js', 'javascript'], scope: 'source.js', id: 'javascript' },
  { tags: ['ts', 'typescript'], scope: 'source.ts', id: 'typescript' },
  { tags: ['krasl'], scope: '$self', id: 'krasl' },
];

const KEYWORDS_CONTROL = ['if', 'elif', 'else', 'match', 'for', 'in', 'while', 'loop', 'break', 'continue', 'return', 'try', 'catch', 'finally', 'throw', 'yield', 'await', 'defer', 'do'];
const KEYWORDS_STORAGE = ['let', 'var', 'fn', 'class', 'async', 'static', 'export', 'as', 'new', 'extends'];
const BUILTIN_CONSTANTS = ['pi', 'inf', 'nan'];
// builtin type names (src/types/typeexpr.js PRIMITIVE_TYPES / GENERIC_TYPES)
const BUILTIN_TYPES = ['int', 'float', 'num', 'number', 'str', 'string', 'bool', 'boolean', 'nil', 'None', 'void', 'any', 'unknown', 'never',
  'bigint', 'range', 'list', 'set', 'dict', 'tuple', 'object', 'fn', 'Partial', 'Required', 'Readonly', 'Pick', 'Omit', 'Record', 'Exclude',
  'Extract', 'NonNullable', 'ReturnType', 'Parameters', 'InstanceType', 'Awaited'];
const BUILTIN_VARIABLES = ['args', 'env', 'json', 'polyglot'];
const builtinFns = [...BUILTIN_NAMES].filter((n) => !BUILTIN_CONSTANTS.includes(n)).sort((a, b) => b.length - a.length);

const ID = '[A-Za-z_\\x{00C0}-\\x{FFFF}][A-Za-z0-9_\\x{00C0}-\\x{FFFF}]*';
// a language tag is not a tag after `.` (member access) or when it is part of a longer word
const TAG_BEFORE = '(?<![.\\w$])';
// `if r { }` / `while py { }` test a variable: the brace is the body, not a foreign block
const NOT_CONDITION = '(?<!\\bif |\\belif |\\bwhile |\\bin |\\bmatch |\\bif\\t|\\bwhile\\t)';
const alt = (tags) => tags.join('|');
const key = (s) => s.replace(/[^A-Za-z0-9]/g, '');

const repo = {};

repo.statements = {
  patterns: [
    { include: '#comments' },
    { include: '#foreign-blocks' },
    { include: '#foreign-lines' },
    { include: '#foreign-inline' },
    { include: '#language-embeds' },
    { include: '#strings' },
    { include: '#use' },
    { include: '#type-declarations' },
    { include: '#type-arguments' },
    { include: '#annotations' },
    { include: '#declarations' },
    { include: '#keywords' },
    { include: '#numbers' },
    { include: '#constants' },
    { include: '#calls' },
    { include: '#operators' },
    { include: '#braces' },
    { include: '#brackets' },
    { include: '#punctuation' },
  ],
};

repo.comments = {
  patterns: [
    { name: 'comment.block.krasl', begin: '#\\[', end: '\\]#', beginCaptures: { 0: { name: 'punctuation.definition.comment.begin.krasl' } }, endCaptures: { 0: { name: 'punctuation.definition.comment.end.krasl' } }, patterns: [{ include: '#comment-block-nested' }] },
    { name: 'comment.line.number-sign.krasl', match: '(#)(?!\\[).*$', captures: { 1: { name: 'punctuation.definition.comment.krasl' } } },
  ],
};
repo['comment-block-nested'] = { begin: '#\\[', end: '\\]#', patterns: [{ include: '#comment-block-nested' }] };

// ---- foreign regions -------------------------------------------------------
const tagCapture = { name: 'keyword.other.language.krasl' };
repo['foreign-blocks'] = { patterns: [] };
repo['foreign-lines'] = { patterns: [] };
repo['foreign-inline'] = { patterns: [] };
for (const f of FOREIGN) {
  const k = key(f.tags[0]);
  // JSX right at the start of a region (jsx`<Bar />`, `tsx { <div/> }`): the JS grammars only
  // recognise a tag after `(`, `=`, `return`, ... or at the start of a line.
  const jsxStart = f.jsx ? [{
    begin: '\\G(?=\\s*<[A-Za-z_$>])',
    end: '(?<=>)|(?=`)|$',
    patterns: [{ include: `${f.scope}#jsx-tag-without-attributes` }, { include: `${f.scope}#jsx-tag` }],
  }] : [];
  repo[`nested-braces-${k}`] = {
    begin: '\\{', end: '\\}',
    patterns: [{ include: `#nested-braces-${k}` }, { include: f.scope }],
  };
  repo['foreign-blocks'].patterns.push({
    begin: `${TAG_BEFORE}${NOT_CONDITION}\\b(${alt(f.tags)})\\s*(\\{)`,
    end: '\\}',
    beginCaptures: { 1: tagCapture, 2: { name: 'punctuation.section.embedded.begin.krasl' } },
    endCaptures: { 0: { name: 'punctuation.section.embedded.end.krasl' } },
    name: `meta.foreign.block.${f.id}.krasl`,
    contentName: `meta.embedded.block.${f.id}`,
    patterns: [...jsxStart, { include: `#nested-braces-${k}` }, { include: f.scope }],
  });
  repo['foreign-lines'].patterns.push({
    begin: `${TAG_BEFORE}\\b(${alt(f.tags)})(>)(?=[ \\t]|$)`,
    // like the compiler: the line also ends at a closing brace with no partner on it (`{ r> x }`)
    end: '$|(?=\\})',
    beginCaptures: { 1: tagCapture, 2: { name: 'punctuation.separator.embedded.krasl' } },
    name: `meta.foreign.line.${f.id}.krasl`,
    contentName: `meta.embedded.line.${f.id}`,
    patterns: [...jsxStart, { include: `#nested-braces-${k}` }, { include: f.scope }],
  });
  repo['foreign-inline'].patterns.push({
    begin: `${TAG_BEFORE}\\b(${alt(f.tags)})(\`)`,
    end: '`',
    beginCaptures: { 1: tagCapture, 2: { name: 'punctuation.section.embedded.begin.krasl' } },
    endCaptures: { 0: { name: 'punctuation.section.embedded.end.krasl' } },
    name: `meta.foreign.inline.${f.id}.krasl`,
    contentName: `meta.embedded.line.${f.id}`,
    patterns: [{ name: 'constant.character.escape.backtick.krasl', match: '\\\\`' }, ...jsxStart, { include: f.scope }],
  });
}

// Language packages use tag''' (or tag""") as a raw, compiler-processed expression.
const embedNames = new Set(['css', 'scss', 'html', 'json', 'yaml', 'toml', 'markdown', 'xml']);
const embedGrammars = STRING_TAGS.filter(({ tags }) => embedNames.has(tags[0])).map((entry) =>
  entry.tags[0] === 'xml' ? { ...entry, tags: ['svg'] } : entry);
embedGrammars.push({ tags: ['mdx'], scope: 'text.html.markdown', id: 'markdown' });
repo['language-embeds'] = {
  patterns: [
    ...embedGrammars.map(({ tags, scope, id }) => ({
      begin: `${TAG_BEFORE}\\b(${alt(tags)})('''|""")[ \\t]*$`,
      end: '^[ \\t]*(\\2)[ \\t]*$',
      beginCaptures: { 1: tagCapture, 2: { name: 'punctuation.section.embedded.begin.krasl' } },
      endCaptures: { 1: { name: 'punctuation.section.embedded.end.krasl' } },
      contentName: `meta.embedded.block.${id}`,
      patterns: [{ include: scope }],
    })),
    {
      begin: `${TAG_BEFORE}\\b([a-z][a-z0-9_]*)(\x27\x27\x27|""")[ \\t]*$`,
      end: '^[ \\t]*(\\2)[ \\t]*$',
      beginCaptures: { 1: tagCapture, 2: { name: 'punctuation.section.embedded.begin.krasl' } },
      endCaptures: { 1: { name: 'punctuation.section.embedded.end.krasl' } },
      contentName: 'meta.embedded.block.krasl-plugin',
    },
  ],
};

// ---- use / declarations / keywords ----------------------------------------
repo.use = {
  match: `\\b(use)\\s+(?:(${alt(FOREIGN.flatMap((f) => f.tags))})\\s+(?=["'\`A-Za-z_]))?`,
  captures: { 1: { name: 'keyword.control.import.krasl' }, 2: tagCapture },
};

// ---- types -----------------------------------------------------------------
// `type Name[T] = ...` and `interface Name[T] extends A { ... }` (contextual keywords)
repo['type-declarations'] = {
  patterns: [
    {
      begin: `(?<![.$\\w])(type)\\s+(${ID})(?=\\s*(?:\\[|=))`,
      end: '(?==)|$',
      beginCaptures: { 1: { name: 'storage.type.type.krasl' }, 2: { name: 'entity.name.type.alias.krasl' } },
      patterns: [{ include: '#type-params' }],
    },
    {
      begin: `(?<![.$\\w])(interface)\\s+(${ID})(?=\\s*(?:\\[|\\{|extends\\b))`,
      end: '(?=\\{)|$',
      beginCaptures: { 1: { name: 'storage.type.interface.krasl' }, 2: { name: 'entity.name.type.interface.krasl' } },
      patterns: [{ include: '#type-params' }, { name: 'storage.modifier.krasl', match: '\\bextends\\b' }, { include: '#type-expr' }],
    },
    { name: 'storage.modifier.implements.krasl', match: '(?<![.$])\\bimplements\\b' },
    { name: 'keyword.operator.expression.satisfies.krasl', match: "(?<=[\\w)\\]}\"'!]\\s)satisfies\\b" },
  ],
};
repo['type-params'] = {
  begin: '\\[', end: '\\]',
  patterns: [
    { name: 'storage.modifier.krasl', match: '\\bextends\\b' },
    { match: `(?<=[\\[,])\\s*(${ID})`, captures: { 1: { name: 'entity.name.type.parameter.krasl' } } },
    { include: '#type-expr' },
  ],
};
repo['type-arguments'] = {
  begin: '(::)\\[', end: '\\]',
  beginCaptures: { 1: { name: 'punctuation.separator.type-arguments.krasl' } },
  patterns: [{ include: '#type-expr' }],
};
// the type after `->` and in `let x: T` / `var x: T`
repo.annotations = {
  patterns: [
    {
      begin: '(->)', end: '(?=[),\\]}]|\\{|=>|;)|$',
      beginCaptures: { 1: { name: 'punctuation.separator.return-type.krasl' } },
      patterns: [{ include: '#type-expr' }],
    },
    {
      begin: `\\b(let|var)\\s+(${ID})\\s*(:)(?!:)`, end: '(?==|;)|$',
      beginCaptures: { 1: { name: 'storage.type.krasl' }, 2: { name: 'variable.other.declaration.krasl' }, 3: { name: 'punctuation.separator.annotation.krasl' } },
      patterns: [{ include: '#type-expr' }],
    },
  ],
};
repo['type-expr'] = {
  patterns: [
    { include: '#comments' },
    { include: '#strings' },
    { include: '#numbers' },
    { begin: '\\(', end: '\\)', patterns: [{ include: '#type-expr' }] },
    { begin: '\\[', end: '\\]', patterns: [{ include: '#type-expr' }] },
    { begin: '\\{', end: '\\}', patterns: [{ include: '#type-expr' }] },
    { name: 'constant.language.krasl', match: '\\b(true|false)\\b' },
    { name: 'keyword.operator.type.krasl', match: '\\b(keyof|typeof|readonly|infer|extends)\\b' },
    { name: 'storage.type.function.krasl', match: '\\bfn\\b' },
    { name: 'support.type.primitive.krasl', match: `\\b(${BUILTIN_TYPES.join('|')})\\b` },
    { name: 'entity.name.type.krasl', match: ID },
    { name: 'keyword.operator.type.krasl', match: '[|&?]|->' },
  ],
};

repo.declarations = {
  patterns: [
    { match: `(?<![.$\\w])(enum|namespace)\\s+(${ID})(?=\\s*\\{)`, captures: { 1: { name: 'storage.type.krasl' }, 2: { name: 'entity.name.type.krasl' } } },
    { match: '^\\s*(@)', captures: { 1: { name: 'punctuation.definition.decorator.krasl' } } },
    { match: `\\b(fn)\\s+(${ID})`, captures: { 1: { name: 'storage.type.function.krasl' }, 2: { name: 'entity.name.function.krasl' } } },
    { match: `\\b(class)\\s+(${ID})(?:\\s+(extends)\\s+(${ID}(?:\\.${ID})*))?`, captures: { 1: { name: 'storage.type.class.krasl' }, 2: { name: 'entity.name.type.class.krasl' }, 3: { name: 'storage.modifier.krasl' }, 4: { name: 'entity.other.inherited-class.krasl' } } },
    { match: `\\b(let|var)\\s+(${ID})`, captures: { 1: { name: 'storage.type.krasl' }, 2: { name: 'variable.other.declaration.krasl' } } },
    // class accessors: `get label => ...`, `set label(v) { }`
    { match: `\\b(get|set)\\s+(?=${ID}\\s*(?:\\(|=>|\\{|:))`, captures: { 1: { name: 'storage.type.accessor.krasl' } } },
  ],
};

repo.keywords = {
  patterns: [
    { name: 'keyword.control.krasl', match: `(?<![.$])\\b(${KEYWORDS_CONTROL.join('|')})\\b` },
    { name: 'keyword.operator.word.krasl', match: '(?<![.$])\\b(and|or|not|is)\\b' },
    { name: 'storage.type.krasl', match: `(?<![.$])\\b(${KEYWORDS_STORAGE.join('|')})\\b` },
    { name: 'variable.language.krasl', match: '(?<![.$])\\b(self|super)\\b' },
  ],
};

repo.constants = {
  patterns: [
    { name: 'constant.language.krasl', match: '(?<![.$])\\b(true|false|nil)\\b' },
    { name: 'support.constant.builtin.krasl', match: `(?<![.$])\\b(${BUILTIN_CONSTANTS.join('|')})\\b` },
    { name: 'support.function.builtin.krasl', match: `(?<![.$])\\b(${builtinFns.join('|')})\\b(?=\\s*\\()` },
    { name: 'support.variable.builtin.krasl', match: `(?<![.$])\\b(${BUILTIN_VARIABLES.join('|')})\\b` },
  ],
};

repo.numbers = {
  name: 'constant.numeric.krasl',
  match: '\\b(0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\\d[\\d_]*(\\.\\d[\\d_]*)?([eE][+-]?\\d+)?n?)\\b',
};

repo.calls = { match: `(?<![$])\\b(${ID})\\s*(?=\\()`, captures: { 1: { name: 'entity.name.function.call.krasl' } } };

repo.operators = {
  patterns: [
    { name: 'keyword.operator.pipe.krasl', match: '\\|>' },
    { name: 'keyword.operator.spread.krasl', match: '\\.\\.\\.' },
    { name: 'keyword.operator.range.krasl', match: '\\.\\.=?' },
    { name: 'keyword.operator.arrow.krasl', match: '=>|->' },
    { name: 'keyword.operator.optional.krasl', match: '\\?\\.' },
    { name: 'keyword.operator.krasl', match: '\\?\\?=?|===|!==|==|!=|<=|>=|\\*\\*=?|//=?|[-+*/%]=|&&|\\|\\||[-+*/%=<>!&|^~?@]' },
  ],
};

repo.braces = {
  begin: '\\{', end: '\\}',
  beginCaptures: { 0: { name: 'punctuation.section.braces.begin.krasl' } },
  endCaptures: { 0: { name: 'punctuation.section.braces.end.krasl' } },
  patterns: [{ include: '#statements' }],
};
repo.brackets = {
  patterns: [
    { begin: '\\(', end: '\\)', beginCaptures: { 0: { name: 'punctuation.section.parens.begin.krasl' } }, endCaptures: { 0: { name: 'punctuation.section.parens.end.krasl' } }, patterns: [{ include: '#statements' }] },
    { begin: '\\[', end: '\\]', beginCaptures: { 0: { name: 'punctuation.section.brackets.begin.krasl' } }, endCaptures: { 0: { name: 'punctuation.section.brackets.end.krasl' } }, patterns: [{ include: '#statements' }] },
  ],
};
repo.punctuation = {
  patterns: [
    { name: 'punctuation.separator.comma.krasl', match: ',' },
    { name: 'punctuation.terminator.statement.krasl', match: ';' },
    { name: 'punctuation.accessor.krasl', match: '\\.' },
    { name: 'punctuation.separator.colon.krasl', match: ':' },
  ],
};

// ---- strings ---------------------------------------------------------------
repo.escapes = {
  name: 'constant.character.escape.krasl',
  match: '\\\\(?:u\\{[0-9a-fA-F]+\\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.|$)',
};

// Python format-spec mini-language, mirroring the compiler (parser.js parseTemplate):
// `{expr:spec}` where spec matches [[fill]align][sign][#][0][width][,|_][.precision][type],
// does not start with whitespace, and the colon does not follow : = ! < >.
repo['format-spec'] = {
  match: '(?<![:=!<>\\s{])(:)(?=[^\\s}])((?:[^{}]?[<>=^])?[+\\- ]?#?0?\\d*[,_]?(?:\\.\\d+)?[bcdeEfFgGnosxX%]?)(?=\\})',
  captures: {
    1: { name: 'punctuation.separator.format-spec.krasl' },
    2: { name: 'constant.other.placeholder.format-spec.krasl' },
  },
};

repo.interpolation = {
  name: 'meta.interpolation.krasl',
  contentName: 'meta.embedded.line.krasl',
  begin: '\\{',
  end: '\\}',
  beginCaptures: { 0: { name: 'punctuation.definition.template-expression.begin.krasl punctuation.section.interpolation.begin.krasl' } },
  endCaptures: { 0: { name: 'punctuation.definition.template-expression.end.krasl punctuation.section.interpolation.end.krasl' } },
  patterns: [{ include: '#format-spec' }, { include: '#statements' }],
};

const strBegin = () => ({ name: "string.quoted.triple.krasl punctuation.definition.string.begin.krasl" });
const strEnd = { name: 'string.quoted.triple.krasl punctuation.definition.string.end.krasl' };

repo.strings = { patterns: [{ include: '#tagged-strings' }] };
repo['tagged-strings'] = { patterns: [] };
for (const [q, kind] of [['"""', 'double'], ["'''", 'single']]) {
  const qq = q === '"""' ? '"""' : "'''";
  for (const t of STRING_TAGS) {
    const embed = t.embed || t.id;
    repo['tagged-strings'].patterns.push({
      begin: `(${qq})((?i:${alt(t.tags)}))[ \\t]*$`,
      end: qq,
      beginCaptures: { 1: strBegin(), 2: { name: 'string.quoted.triple.krasl keyword.other.language.krasl' } },
      endCaptures: { 0: strEnd },
      name: `meta.string.tagged.${kind}.krasl`,
      patterns: [{
        // one line at a time, stopping before the line that closes the string, so an
        // unterminated construct in the embedded language cannot swallow the closing quotes
        begin: `(^|\\G)(?!.*${qq})`,
        while: `(^|\\G)(?!.*${qq})`,
        contentName: `meta.embedded.block.${embed}`,
        patterns: [{ include: t.scope }],
      }],
    });
  }
  // unknown tag: still a tag (the compiler drops it), body is a plain string
  repo['tagged-strings'].patterns.push({
    begin: `(${qq})([A-Za-z][A-Za-z0-9_+#.-]*)[ \\t]*$`,
    end: qq,
    beginCaptures: { 1: strBegin(), 2: { name: 'string.quoted.triple.krasl keyword.other.language.krasl' } },
    endCaptures: { 0: strEnd },
    name: `meta.string.tagged.${kind}.krasl`,
    contentName: kind === 'double' ? 'string.quoted.triple.krasl' : 'string.quoted.triple.single.krasl',
    patterns: [{ include: '#escapes' }],
  });
}
repo.strings.patterns.push(
  { name: 'string.quoted.triple.krasl', begin: '"""', end: '"""', beginCaptures: { 0: { name: 'punctuation.definition.string.begin.krasl' } }, endCaptures: { 0: { name: 'punctuation.definition.string.end.krasl' } }, patterns: [{ include: '#escapes' }, { include: '#interpolation' }] },
  { name: 'string.quoted.triple.single.krasl', begin: "'''", end: "'''", beginCaptures: { 0: { name: 'punctuation.definition.string.begin.krasl' } }, endCaptures: { 0: { name: 'punctuation.definition.string.end.krasl' } }, patterns: [{ include: '#escapes' }] },
  { name: 'string.quoted.double.krasl', begin: '"', end: '"|(?<!\\\\)$', beginCaptures: { 0: { name: 'punctuation.definition.string.begin.krasl' } }, endCaptures: { 0: { name: 'punctuation.definition.string.end.krasl' } }, patterns: [{ include: '#escapes' }, { include: '#interpolation' }] },
  { name: 'string.quoted.single.krasl', begin: "'", end: "'|(?<!\\\\)$", beginCaptures: { 0: { name: 'punctuation.definition.string.begin.krasl' } }, endCaptures: { 0: { name: 'punctuation.definition.string.end.krasl' } }, patterns: [{ include: '#escapes' }] },
  { name: 'string.quoted.other.raw.krasl', begin: '`', end: '`', beginCaptures: { 0: { name: 'punctuation.definition.string.begin.krasl' } }, endCaptures: { 0: { name: 'punctuation.definition.string.end.krasl' } } },
);

const grammar = {
  $schema: 'https://raw.githubusercontent.com/martinring/tmlanguage/master/tmlanguage.json',
  name: 'Krasl',
  scopeName: 'source.krasl',
  comment: 'GENERATED by scripts/build-grammar.mjs - edit that file, then run `npm run grammar`.',
  patterns: [{ include: '#statements' }],
  // `{expr}` interpolation inside the body of a """tag string, layered over the embedded
  // language (an injection also reaches inside that language's own strings and comments).
  injections: {
    'L:meta.string.tagged.double.krasl - meta.interpolation.krasl': {
      patterns: [
        { name: 'constant.character.escape.krasl', match: '\\\\[{}\\\\]' },
        { include: '#interpolation' },
      ],
    },
  },
  repository: repo,
};

// ---- embeddedLanguages / tokenTypes for package.json -----------------------
const embedded = {};
for (const f of FOREIGN) {
  embedded[`meta.embedded.block.${f.id}`] = f.id;
  embedded[`meta.embedded.line.${f.id}`] = f.id;
}
for (const t of STRING_TAGS) if (t.id) embedded[`meta.embedded.block.${t.id}`] = t.id;
const tokenTypes = {
  'meta.interpolation.krasl': 'other',
  'meta.interpolation.krasl string': 'string',
  'meta.interpolation.krasl comment': 'comment',
  'meta.string.tagged.double.krasl': 'other',
  'meta.string.tagged.single.krasl': 'other',
};

const grammarPath = path.join(root, 'syntaxes', 'krasl.tmLanguage.json');
const pkgPath = path.join(root, 'package.json');
const grammarText = JSON.stringify(grammar, null, 2) + '\n';
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
const g = pkg.contributes.grammars.find((x) => x.scopeName === 'source.krasl');
g.embeddedLanguages = embedded;
g.tokenTypes = tokenTypes;
const pkgText = JSON.stringify(pkg, null, 2) + '\n';

if (check) {
  const stale = [];
  if (fs.readFileSync(grammarPath, 'utf8') !== grammarText) stale.push(grammarPath);
  if (fs.readFileSync(pkgPath, 'utf8') !== pkgText) stale.push(pkgPath);
  if (stale.length) { console.error('stale (run `npm run grammar`):\n  ' + stale.join('\n  ')); process.exit(1); }
  console.log('grammar is up to date');
} else {
  fs.writeFileSync(grammarPath, grammarText);
  fs.writeFileSync(pkgPath, pkgText);
  console.log(`wrote ${path.relative(process.cwd(), grammarPath)} (${Object.keys(repo).length} repository rules, ${Object.keys(embedded).length} embedded scopes)`);
}
