export function skipJsx(src: string, start: number, scanInterpolation: (start: number) => number): number;

declare const jsx: {
  id: 'jsx';
  baseLanguage: 'js';
  transform(code: string, strip: (code: string, options: { ts: boolean; jsx: boolean }) => string): string;
};
export default jsx;
