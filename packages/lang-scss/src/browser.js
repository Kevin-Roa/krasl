export default {
  id: 'scss',
  apiVersion: 1,
  transform() { return { kind: 'error', message: 'SCSS compilation requires the Node compiler or a bundler' }; },
};
