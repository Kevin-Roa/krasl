// TypeScript / JSX stripping for ts, tsx and jsx blocks (sucrase). Kept in its own module so the
// in-browser compiler only downloads sucrase when a program actually contains such blocks.
import { transform as sucraseTransform } from 'sucrase';

/**
 * @param {string} code
 * @param {{ ts?: boolean, jsx?: boolean }} [options]
 * @returns {string}
 */
export function tsTransform(code, { ts = true, jsx = false } = {}) {
  const transforms = /** @type {import('sucrase').Transform[]} */ ([...(ts ? ['typescript'] : []), ...(jsx ? ['jsx'] : [])]);
  return sucraseTransform(code, {
    transforms, disableESTransforms: true, keepUnusedImports: true, production: true,
    jsxRuntime: 'classic', jsxPragma: '__jsx.createElement', jsxFragmentPragma: '__jsx.Fragment',
  }).code;
}
