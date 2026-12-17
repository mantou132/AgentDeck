import { transformSync } from '@swc/core';

export function transpileTs(source) {
  return transformSync(source, {
    jsc: {
      parser: { syntax: 'typescript', decorators: true },
      transform: { decoratorVersion: '2022-03' },
      target: 'es2022',
    },
    module: { type: 'commonjs' },
  }).code;
}
