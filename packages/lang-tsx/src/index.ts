export { skipJsx } from '@krasl/lang-jsx';

const tsx = {
  id: 'tsx' as const,
  baseLanguage: 'ts' as const,
  transform(code: string, strip: (code: string, options: { ts: boolean; jsx: boolean }) => string) { return strip(code, { ts: true, jsx: true }); },
};
export default tsx;
