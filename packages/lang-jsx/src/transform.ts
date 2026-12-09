// TypeScript / JSX stripping for ts, tsx and jsx blocks (sucrase). Kept in its own module so the
// in-browser compiler only downloads sucrase when a program actually contains such blocks.
import { transform as sucraseTransform } from 'sucrase';

export function tsTransform(code: string, { ts = true, jsx = false }: { ts?: boolean; jsx?: boolean } = {}): string {
  const transforms = ([...(ts ? ['typescript'] : []), ...(jsx ? ['jsx'] : [])]) as import('sucrase').Transform[];
  return sucraseTransform(code, {
    transforms, disableESTransforms: true, keepUnusedImports: true, production: true,
    jsxRuntime: 'classic', jsxPragma: '__jsx.createElement', jsxFragmentPragma: '__jsx.Fragment',
  }).code;
}
