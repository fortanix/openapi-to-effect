
const target = process.env.BABEL_ENV;
export default {
  targets: {
    node: '20',
  },
  sourceMaps: true,
  presets: [
    '@babel/typescript',
    ['@babel/env', {
      // Whether to transpile modules
      modules: target === 'cjs' ? 'commonjs' : false,
    }],
  ],
  plugins: [
    ['replace-import-extension', { 'extMapping': { '.ts': target === 'cjs' ? '.cjs' : '.mjs' }}]
  ],
};
