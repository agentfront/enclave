import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { types as nodeTypes } from 'node:util';
import { createHash } from 'node:crypto';
import { build, type Metafile } from 'esbuild';

import type * as BrowserEntry from '../browser';
import { types as browserTypes } from '../value-brands.browser';
import { sha256Hex } from '../scoring/code-hash.browser';
import { separateAsyncContexts } from '../async-context.browser';

const { refuseNodeBuiltins } = require('../../browser-build.cjs');

const DIST_BROWSER_ENTRY = join(__dirname, '..', '..', 'dist', 'esm', 'browser.mjs');
const DOCUMENT = 'd'.repeat(4096);

describe('the browser entry, dist/esm/browser.mjs bundled for a browser with every dependency', () => {
  let directory: string;
  let entry: typeof BrowserEntry;
  let metafile: Metafile;

  beforeAll(async () => {
    const bundled = await build({
      entryPoints: [DIST_BROWSER_ENTRY],
      bundle: true,
      platform: 'browser',
      format: 'cjs',
      target: 'es2022',
      write: false,
      metafile: true,
      logLevel: 'silent',
      tsconfigRaw: '{}',
      plugins: [refuseNodeBuiltins],
    });
    metafile = bundled.metafile;
    directory = mkdtempSync(join(tmpdir(), 'enclave-browser-entry-'));
    const file = join(directory, 'browser.cjs');
    writeFileSync(file, bundled.outputFiles[0].text);
    entry = require(file);
  });

  afterAll(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('imports no Node.js built-in, Babel or Node-only module', () => {
    const inputs = Object.keys(metafile.inputs);
    const imports = Object.values(metafile.inputs).flatMap((input) => input.imports.map((imported) => imported.path));

    expect(imports.filter((path) => path.startsWith('node:'))).toEqual([]);
    expect(inputs.filter((path) => /@babel\/standalone|worker-pool|double-vm|vm-adapter/.test(path))).toEqual([]);
  });

  it('runs a script with a host function, a tool call and a sidecar reference through Enclave and InterpreterAdapter', async () => {
    const toolCalls: unknown[] = [];
    const enclave = new entry.Enclave({
      sandboxAdapter: new entry.InterpreterAdapter(),
      securityLevel: 'STANDARD',
      allowFunctionsInGlobals: true,
      globals: { double: (value: number) => value * 2 },
      sidecar: { enabled: true, extractionThreshold: 1024, maxReferenceSize: 64 * 1024, maxTotalSize: 128 * 1024 },
      toolHandler: async (name, args) => {
        toolCalls.push([name, args]);
        return name === 'fetch' ? DOCUMENT : { value: 21 };
      },
    });
    try {
      const result = await enclave.run(
        "const doc = await callTool('fetch', {}); const r = await callTool('get', { doc }); return double(r.value);",
      );

      expect(result.error).toBeUndefined();
      expect(result.value).toBe(42);
      expect(toolCalls).toEqual([
        ['fetch', {}],
        ['get', { doc: DOCUMENT }],
      ]);
    } finally {
      enclave.dispose();
    }
  });

  it('runs review hooks', async () => {
    const enclave = new entry.Enclave({
      sandboxAdapter: new entry.InterpreterAdapter(),
      toolHandler: async () => 'sent',
      review: { pre: entry.functionReviewer(() => ({ decision: 'denied', reason: 'no sending' })) },
    });
    try {
      const result = await enclave.run("return await callTool('send', {});");

      expect(result.success).toBe(false);
      expect(result.error?.code).toBe(entry.REVIEW_ERROR_CODES.denied);
    } finally {
      enclave.dispose();
    }
  });

  it('fails a run without a sandboxAdapter with a message naming InterpreterAdapter', async () => {
    const enclave = new entry.Enclave();
    try {
      const result = await enclave.run('return 1;');

      expect(result.success).toBe(false);
      expect(result.error?.message).toContain('new InterpreterAdapter()');
    } finally {
      enclave.dispose();
    }
  });

  it('refuses the babel preset at construction', () => {
    expect(() => new entry.Enclave({ preset: 'babel', sandboxAdapter: new entry.InterpreterAdapter() })).toThrow(
      'The babel preset needs the Node.js entry',
    );
  });
});

describe('the browser variants of Node.js-only modules', () => {
  const values: Array<[string, unknown]> = [
    ['undefined', undefined],
    ['null', null],
    ['a number', 1],
    ['a plain object', {}],
    ['an array', [1]],
    ['a function', () => undefined],
    ['a Map', new Map()],
    ['a Set', new Set()],
    ['a WeakMap', new WeakMap()],
    ['a WeakSet', new WeakSet()],
    ['a Date', new Date()],
    ['a RegExp', /a/],
    ['RegExp.prototype', RegExp.prototype],
    ['an ArrayBuffer', new ArrayBuffer(1)],
    ['a SharedArrayBuffer', new SharedArrayBuffer(1)],
    ['a Uint8Array', new Uint8Array(1)],
    ['a DataView', new DataView(new ArrayBuffer(1))],
    ['a Promise', Promise.resolve()],
    ['a generator', (function* () {})()],
    ['an async generator', (async function* () {})()],
    ['a Map iterator', new Map().entries()],
    ['a Set iterator', new Set().values()],
    ['an array iterator', [][Symbol.iterator]()],
    ['an object with a Map prototype', Object.create(Map.prototype)],
    ['an object with a Date prototype', Object.create(Date.prototype)],
    ['an object faking a toStringTag', { [Symbol.toStringTag]: 'Map' }],
    ['a Proxy of a Map', new Proxy(new Map(), {})],
  ];
  const brands = Object.keys(browserTypes).filter((brand) => brand !== 'isProxy') as Array<
    Exclude<keyof typeof browserTypes, 'isProxy'>
  >;

  it.each(values)('tell %s apart as node:util types does', (_name, value) => {
    for (const brand of brands) {
      expect([brand, browserTypes[brand](value)]).toEqual([brand, nodeTypes[brand](value)]);
    }
  });

  it('take an object that only inherits from Promise.prototype for a promise, which globals refuse', () => {
    expect(browserTypes.isPromise(Object.create(Promise.prototype))).toBe(true);
  });

  it('hash a script as node:crypto SHA-256 does, lone surrogates included', () => {
    for (const text of ['', 'return 1;', 'héllo \u{1F600}', 'a\uD800b', '\uDC00'.repeat(3)]) {
      expect(sha256Hex(text)).toBe(createHash('sha256').update(text).digest('hex'));
    }
  });

  it('run host callbacks and the script in plain calls', () => {
    const contexts = separateAsyncContexts();

    expect(contexts.inHostContext(() => 'host')).toBe('host');
    expect(contexts.inScriptContext(() => 'script')).toBe('script');
  });
});
