// Add `"types": ["unplugin-krasl/client"]` to tsconfig.json (or `/// <reference types="unplugin-krasl/client" />`)
// so TypeScript accepts imports of .krasl modules.
declare module '*.krasl' {
  const exports: Record<string, any>;
  export = exports;
}
