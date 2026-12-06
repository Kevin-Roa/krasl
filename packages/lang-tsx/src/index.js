export { skipJsx } from '@krasl/lang-jsx';

const tsx = {
  id: 'tsx',
  baseLanguage: 'ts',
  transform(code, strip) { return strip(code, { ts: true, jsx: true }); },
};
export default tsx;
