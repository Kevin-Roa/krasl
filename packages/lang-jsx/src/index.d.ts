export function skipJsx(src: string, start: number, scanInterpolation: (start: number) => number,
  onTag?: (name: string, start: number, end: number) => void): number;

declare const jsx: {
  id: 'jsx';
  baseLanguage: 'js';
  transform(code: string, strip: (code: string, options: { ts: boolean; jsx: boolean }) => string): string;
};
export default jsx;
