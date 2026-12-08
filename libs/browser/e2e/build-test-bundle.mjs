/**
 * Build a self-contained ESM bundle for Playwright e2e tests.
 *
 * The production build externalises @enclave-vm/ast, acorn, astring, zod.
 * This script inlines everything so the test-harness.html can load a single
 * file with no import-map or network requests.
 */

import { build } from 'esbuild';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');

await build({
  entryPoints: [path.resolve(__dirname, '../src/index.ts')],
  bundle: true,
  format: 'esm',
  outfile: path.resolve(__dirname, 'fixtures/enclave-browser-bundle.mjs'),
  platform: 'browser',
  target: 'es2022',
  // Inline ALL dependencies (no externals)
  external: [],
  // Resolve workspace paths
  alias: {
    '@enclave-vm/ast': path.resolve(root, 'libs/ast/src/index.ts'),
  },
  sourcemap: false,
  minify: false,
  logLevel: 'info',
});

// The browser entry of @enclave-vm/core, built as it is published: its build fails on any Node.js built-in.
const { browserBuildOptions } = createRequire(import.meta.url)(path.resolve(root, 'libs/core/browser-build.cjs'));
await build({
  ...browserBuildOptions(),
  outfile: path.resolve(__dirname, 'fixtures/enclave-core-browser-bundle.mjs'),
  external: [],
  alias: {
    '@enclave-vm/ast': path.resolve(root, 'libs/ast/src/index.ts'),
    '@enclave-vm/types': path.resolve(root, 'libs/types/src/index.ts'),
  },
  logLevel: 'info',
});
