import { compileSync } from '@mdx-js/mdx';
import { TraceMap, decodedMappings } from '@jridgewell/trace-mapping';
import { parse } from 'acorn';
import { SourceMapGenerator } from 'source-map';

// Keep source lines stable when moving module declarations out of the function body.
function blank(text) { return text.replace(/[^\n]/g, ' '); }

function componentBody(code) {
  const program = parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
  const imports = [];
  const bindings = [];
  const body = [];
  let cursor = 0;
  let component;
  const addImport = (specifier) => {
    let name = `__krasl_mdx_${imports.length}`;
    while (code.includes(name)) name += '_';
    imports.push({ specifier, parameter: name });
    return name;
  };
  for (const node of program.body) {
    let end;
    switch (node.type) {
      case 'ImportDeclaration': {
        const name = addImport(node.source.value);
        for (const spec of node.specifiers) {
          const key = spec.type === 'ImportDefaultSpecifier' ? 'default' : spec.imported?.name ?? spec.imported?.value;
          const value = spec.type === 'ImportNamespaceSpecifier' ? name : `${name}[${JSON.stringify(key)}]`;
          bindings.push(`const ${spec.local.name} = ${value};`);
        }
        end = node.end;
        break;
      }
      case 'ExportDefaultDeclaration':
        component = node.declaration.id?.name;
        end = node.declaration.start;
        break;
      case 'ExportNamedDeclaration':
      case 'ExportAllDeclaration':
        if (node.source) addImport(node.source.value);
        end = node.declaration?.start ?? node.end;
        break;
      default: continue;
    }
    body.push(code.slice(cursor, node.start), blank(code.slice(node.start, end)));
    cursor = end;
  }
  if (!component) throw new Error('MDX compiler did not produce a default component');
  body.push(code.slice(cursor), `\nreturn ${component};`);
  return { bindings, imports, body: body.join('') };
}

/** @type {import('@krasl/krasl/language').LanguagePlugin} */
export default {
  id: 'mdx',
  apiVersion: 1,
  transform({ source, file, host, jsxImportSource }) {
    if (host !== 'node') return { kind: 'error', message: 'MDX compilation requires the Node compiler or a bundler' };
    try {
      const compiled = compileSync({ value: source, path: file }, { format: 'mdx', jsxImportSource, SourceMapGenerator });
      const { bindings, imports, body } = componentBody(String(compiled));
      const mappings = compiled.map ? decodedMappings(new TraceMap(compiled.map)) : [];
      const sourceLines = [...bindings.map(() => undefined), ...mappings.map((line) => {
        const original = line.find((segment) => segment.length >= 4);
        return original ? original[2] + 1 : undefined;
      })];
      return { kind: 'javascript', imports, body: [...bindings, body].join('\n'), sourceLines };
    } catch (error) {
      return { kind: 'error', message: error.reason || error.message, offset: error.place?.start?.offset ?? error.place?.offset };
    }
  },
};
