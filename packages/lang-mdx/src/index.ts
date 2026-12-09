import type { LanguagePlugin } from '@krasl/krasl/language';
import { compileSync } from '@mdx-js/mdx';
import { TraceMap, decodedMappings } from '@jridgewell/trace-mapping';
import { parse } from 'acorn';
import { SourceMapGenerator } from 'source-map';

// Keep source lines stable when moving module declarations out of the function body.
function blank(text: string) { return text.replace(/[^\n]/g, ' '); }

function componentBody(code: string) {
  const program = parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
  const imports: { specifier: string; parameter: string }[] = [];
  const bindings = [];
  const body = [];
  let cursor = 0;
  let component: string | undefined;
  const addImport = (specifier: unknown) => {
    if (typeof specifier !== 'string') throw new Error('MDX compiler produced an invalid import specifier');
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
          let value = name;
          if (spec.type === 'ImportDefaultSpecifier') value += '.default';
          else if (spec.type === 'ImportSpecifier') {
            const key = spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value;
            value += `[${JSON.stringify(key)}]`;
          }
          bindings.push(`const ${spec.local.name} = ${value};`);
        }
        end = node.end;
        break;
      }
      case 'ExportDefaultDeclaration':
        component = 'id' in node.declaration ? node.declaration.id?.name : undefined;
        end = node.declaration.start;
        break;
      case 'ExportNamedDeclaration':
      case 'ExportAllDeclaration':
        if (node.source) addImport(node.source.value);
        end = node.type === 'ExportNamedDeclaration' ? node.declaration?.start ?? node.end : node.end;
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

const plugin: LanguagePlugin = {
  id: 'mdx',
  apiVersion: 1,
  syntax: { scan: 'mdx', extensions: ['.mdx'] },
  transform({ source, file, host, jsxImportSource }) {
    if (host !== 'node') return { kind: 'error', message: 'MDX compilation requires the Node compiler or a bundler' };
    try {
      const compiled = compileSync({ value: source, path: file }, { format: 'mdx', jsxImportSource, SourceMapGenerator });
      const { bindings, imports, body } = componentBody(String(compiled));
      const mappings = compiled.map ? decodedMappings(new TraceMap({ ...compiled.map, version: 3 })) : [];
      const sourceLines = [...bindings.map(() => undefined), ...mappings.map((line) => {
        const original = line.find((segment) => segment.length >= 4);
        const lineIndex = original?.[2];
        return lineIndex === undefined ? undefined : lineIndex + 1;
      })];
      return { kind: 'javascript', imports, body: [...bindings, body].join('\n'), sourceLines };
    } catch (error) {
      if (!(error instanceof Error)) return { kind: 'error', message: String(error) };
      const diagnostic = error as Error & { reason?: string; place?: { start?: { offset?: number }; offset?: number } };
      return { kind: 'error', message: diagnostic.reason || diagnostic.message, offset: diagnostic.place?.start?.offset ?? diagnostic.place?.offset };
    }
  },
};

export default plugin;
