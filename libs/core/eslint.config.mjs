import baseConfig from '../../eslint.config.mjs';

export default [
  ...baseConfig,
  {
    files: ['**/*.json'],
    rules: {
      '@nx/dependency-checks': [
        'error',
        {
          ignoredFiles: ['{projectRoot}/eslint.config.{js,cjs,mjs,ts,cts,mts}'],
          ignoredDependencies: [
            'vectoriadb', // Optional peer dependency loaded dynamically
            '@jest/reporters', // Test-only dependency used by benchmark reporter
            'esbuild', // Test-only dependency used by the worker bundle spec
            'typescript', // Test-only: the browser entry spec compiles consumers against dist/browser.d.ts
            '@noble/hashes', // Inlined into the browser build (dist/esm/browser.mjs)
            'buffer', // Inlined into the browser build (dist/esm/browser.mjs)
          ],
        },
      ],
    },
    languageOptions: {
      parser: await import('jsonc-eslint-parser'),
    },
  },
];
