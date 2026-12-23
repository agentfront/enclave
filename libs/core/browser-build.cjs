const { existsSync } = require('node:fs');
const { builtinModules } = require('node:module');
const path = require('node:path');
const packageJson = require('./package.json');

const sourceRoot = path.join(__dirname, 'src');
const nodeBuiltins = new Set(builtinModules);

const external = [...Object.keys(packageJson.dependencies), ...Object.keys(packageJson.peerDependencies ?? {})];

// A relative import inside src/ resolves to its `.browser.ts` sibling when there is one.
const browserVariants = {
  name: 'browser-variants',
  setup(build) {
    build.onResolve({ filter: /^\.\.?\// }, ({ path: specifier, resolveDir, importer }) => {
      if (!importer.startsWith(sourceRoot + path.sep)) return undefined;
      const base = path.resolve(resolveDir, specifier.replace(/\.js$/, ''));
      const variant = [`${base}.browser.ts`, path.join(base, 'index.browser.ts')].find(existsSync);
      return variant ? { path: variant } : undefined;
    });
  },
};

const refuseNodeBuiltins = {
  name: 'refuse-node-builtins',
  setup(build) {
    build.onResolve({ filter: /.*/ }, ({ path: specifier, importer }) =>
      specifier.startsWith('node:') || nodeBuiltins.has(specifier)
        ? { errors: [{ text: `Node.js built-in "${specifier}" imported by ${importer} in a browser build` }] }
        : undefined,
    );
  },
};

function browserBuildOptions() {
  return {
    entryPoints: [path.join(sourceRoot, 'browser.ts')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    tsconfig: path.join(__dirname, 'tsconfig.lib.json'),
    inject: [path.join(sourceRoot, 'browser-buffer.ts')],
    external,
    plugins: [browserVariants, refuseNodeBuiltins],
  };
}

if (require.main === module) {
  require('esbuild')
    .build({ ...browserBuildOptions(), outfile: path.join(__dirname, 'dist/esm/browser.mjs'), logLevel: 'info' })
    .catch(() => process.exit(1));
}

module.exports = { browserBuildOptions, browserVariants, external, refuseNodeBuiltins, sourceRoot };
