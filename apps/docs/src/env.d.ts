// Ambient types for the parts of the site TypeScript sees: Vite's import.meta / ?raw imports
// (vite/client) and .krasl modules (@krasl/krasl/client) come from tsconfig "types"; this adds the
// virtual module the Vite config generates.
declare module 'virtual:krasl-example-outputs' {
  /** what each example printed when the site was built (null: it failed or timed out) */
  const outputs: Record<string, string | null>
  export default outputs
  /** SVG charts each example wrote to $KRASL_EXAMPLE_ARTIFACTS during that run (file name order) */
  export const images: Record<string, Array<{ name: string, url: string }>>
}
