// Add `"types": ["@krasl/krasl/client"]` to tsconfig.json (or `/// <reference types="@krasl/krasl/client" />`)
// so TypeScript accepts imports of .krasl modules.
declare module '*.krasl' {
  const exports: Record<string, any>;
  // `export =` is what lets `import * as mod from './x.krasl'` expose arbitrary exports. In an ES module
  // context (this package is "type": "module") TypeScript reports TS1203 for it when skipLibCheck is off,
  // although the declaration still works; ts-ignore (not ts-expect-error) because CommonJS consumers get no error.
  // @ts-ignore TS1203
  export = exports;
}
