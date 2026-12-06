export default {
  id: 'mdx',
  apiVersion: 1,
  transform() { return { kind: 'error', message: 'MDX compilation requires the Node compiler or a bundler' }; },
};
