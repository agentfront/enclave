const path = require('node:path');
const { browserVariants, external, refuseNodeBuiltins, sourceRoot } = require('./browser-build.cjs');

// `@enclave-vm/core/worker` is for runtimes without Node.js built-ins: it is built with the
// variants of the browser entry, and the build fails on an import of a built-in.
function workerBuildOptions(format) {
  return {
    entryPoints: [path.join(sourceRoot, 'worker.ts')],
    bundle: true,
    format,
    platform: 'node',
    target: 'esnext',
    tsconfig: path.join(__dirname, 'tsconfig.lib.json'),
    external,
    plugins: [browserVariants, refuseNodeBuiltins],
  };
}

const OUTPUTS = { cjs: 'dist/worker.js', esm: 'dist/esm/worker.mjs' };

if (require.main === module) {
  const { build } = require('esbuild');
  Promise.all(
    Object.entries(OUTPUTS).map(([format, file]) =>
      build({ ...workerBuildOptions(format), outfile: path.join(__dirname, file), logLevel: 'info' }),
    ),
  ).catch(() => process.exit(1));
}

module.exports = { workerBuildOptions };
