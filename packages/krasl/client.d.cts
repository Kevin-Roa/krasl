// Add `"types": ["@krasl/krasl/client"]` to tsconfig.json (or `/// <reference types="@krasl/krasl/client" />`)
// so TypeScript accepts imports of .krasl modules.
declare module '*.krasl' {
  const exports: Record<string, any>;
  // The installer can load arbitrary Krasl files, whose exports are not known to TypeScript.
  export = exports;
}
