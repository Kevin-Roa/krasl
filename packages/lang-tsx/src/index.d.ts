export { skipJsx } from '@krasl/lang-jsx';

declare const tsx: {
  id: 'tsx';
  baseLanguage: 'ts';
  transform(code: string, strip: (code: string, options: { ts: boolean; jsx: boolean }) => string): string;
};
export default tsx;
