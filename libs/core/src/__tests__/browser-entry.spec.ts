import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { types as nodeTypes } from 'node:util';
import { runInNewContext } from 'node:vm';
import { createHash } from 'node:crypto';
import { build, type Metafile } from 'esbuild';
import * as ts from 'typescript';

import type * as BrowserEntry from '../browser';
import { types as browserTypes } from '../value-brands.browser';
import { sha256Hex } from '../scoring/code-hash.browser';
import { separateAsyncContexts } from '../async-context.browser';

const { refuseNodeBuiltins } = require('../../browser-build.cjs');

const LIBRARY_ROOT = join(__dirname, '..', '..');
const DIST_BROWSER_ENTRY = join(LIBRARY_ROOT, 'dist', 'esm', 'browser.mjs');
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

  it('sends a script that cannot run to no reviewer', async () => {
    const reviewed: string[] = [];
    const enclave = new entry.Enclave({
      review: {
        pre: (input) => {
          reviewed.push(input.phase);
          return { decision: 'allow' };
        },
        post: (input) => {
          reviewed.push(input.phase);
          return { action: 'pass' };
        },
      },
    });
    try {
      const result = await enclave.run('return 1;');

      expect(result.error?.message).toContain('new InterpreterAdapter()');
      expect(reviewed).toEqual([]);
    } finally {
      enclave.dispose();
    }
  });

  it('decodes a stored value as base64url, which the bundled Buffer does not know', () => {
    const sidecar = new entry.ReferenceSidecar(entry.REFERENCE_CONFIGS.STRICT);
    for (const text of ['', 'f', 'fo', 'foo', '\u00ff\u00fe?>', 'h\u00e9llo \u{1F600}']) {
      const id = sidecar.store(text, 'extraction');

      expect(sidecar.retrieveString(id, 'base64url')).toBe(Buffer.from(text).toString('base64url'));
    }
    sidecar.dispose();
  });

  it('returns bytes that decode themselves for a plain Uint8Array it stored', () => {
    const sidecar = new entry.ReferenceSidecar(entry.REFERENCE_CONFIGS.STRICT);
    const input = new TextEncoder().encode('hi');
    // This spec has the Node.js types, where store takes a Buffer; a browser project passes the array as it is.
    const bytes = sidecar.retrieve(sidecar.store(input as Buffer, 'extraction'));

    expect(input.toString()).toBe('104,105');
    expect(bytes?.toString('hex')).toBe('6869');
    expect(bytes?.readUInt8(0)).toBe(104);
    sidecar.dispose();
  });

  it('refuses a sidecar at construction where crypto.randomUUID is missing', () => {
    const crypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    Object.defineProperty(globalThis, 'crypto', { value: {}, configurable: true });
    try {
      expect(
        () => new entry.Enclave({ sandboxAdapter: new entry.InterpreterAdapter(), sidecar: { enabled: true } }),
      ).toThrow('needs crypto.randomUUID');
      expect(() => new entry.Enclave({ sandboxAdapter: new entry.InterpreterAdapter() }).dispose()).not.toThrow();
    } finally {
      Object.defineProperty(globalThis, 'crypto', crypto as PropertyDescriptor);
    }
  });

  it('refuses the babel preset at construction', () => {
    expect(() => new entry.Enclave({ preset: 'babel', sandboxAdapter: new entry.InterpreterAdapter() })).toThrow(
      'The babel preset needs the Node.js entry',
    );
  });
});

describe('the package export @enclave-vm/core/browser', () => {
  // A bundler that sets the `development` condition would otherwise get src/browser.ts, whose
  // relative imports are the Node.js modules: only the browser build swaps in the .browser.ts files.
  it('resolves to the browser build under every condition', () => {
    const conditions: Record<string, string> = require('../../package.json').exports['./browser'];

    expect(Object.keys(conditions)).not.toContain('development');
    expect(Object.values(conditions).filter((target) => !target.startsWith('./dist/'))).toEqual([]);
  });
});

describe('the declarations of the browser entry, dist/browser.d.ts', () => {
  const consumerFile = join(LIBRARY_ROOT, 'browser-consumer.ts');

  function compile(source: string, types: string[]): string[] {
    const options: ts.CompilerOptions = {
      strict: true,
      noEmit: true,
      skipLibCheck: false,
      types,
      lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Node10,
      baseUrl: LIBRARY_ROOT,
      paths: {
        '@enclave-vm/core/browser': ['dist/browser.d.ts'],
        '@enclave-vm/types': ['../types/dist/index.d.ts'],
        '@enclave-vm/ast': ['../ast/dist/index.d.ts'],
      },
    };
    const host = ts.createCompilerHost(options);
    const { getSourceFile, fileExists } = host;
    host.getSourceFile = (file, language, ...rest) =>
      file === consumerFile ? ts.createSourceFile(file, source, language) : getSourceFile(file, language, ...rest);
    host.fileExists = (file) => file === consumerFile || fileExists(file);
    return ts
      .getPreEmitDiagnostics(ts.createProgram([consumerFile], options, host))
      .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
  }

  // Type-level checks: each line fails to compile when the signature is wrong.
  const TYPE_CHECKS = `
    import { ReferenceSidecar, REFERENCE_CONFIGS, type SidecarBytes, type SidecarEncoding, type SidecarInput } from '@enclave-vm/core/browser';
    type IsAny<T> = 0 extends 1 & T ? true : false;
    type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
    type NodeEncodings = 'ascii' | 'utf8' | 'utf-8' | 'utf16le' | 'utf-16le' | 'ucs2' | 'ucs-2' | 'base64' | 'base64url' | 'latin1' | 'binary' | 'hex';
    const sidecar = new ReferenceSidecar(REFERENCE_CONFIGS.STRICT);
    const bytesNotAny: IsAny<SidecarBytes> = false;
    const inputNotAny: IsAny<SidecarInput> = false;
    // @ts-expect-error a plain Uint8Array is input, not bytes that decode themselves
    const plain: SidecarBytes = new Uint8Array(1);
    const encodingsMatchNode: Same<SidecarEncoding, NodeEncodings> = true;
    // @ts-expect-error a number is not data the sidecar stores
    sidecar.store(42, 'extraction');
    // @ts-expect-error a missing reference is undefined
    sidecar.retrieve('id').length;
    export { bytesNotAny, inputNotAny, plain, encodingsMatchNode };`;

  it('compile for a browser project without the Node.js types', () => {
    const diagnostics = compile(
      `import { Enclave, InterpreterAdapter, ReferenceSidecar, REFERENCE_CONFIGS } from '@enclave-vm/core/browser';
      const enclave = new Enclave({ sandboxAdapter: new InterpreterAdapter() });
      const sidecar = new ReferenceSidecar(REFERENCE_CONFIGS.STRICT);
      const id = sidecar.store(new TextEncoder().encode('text'), 'extraction');
      const bytes: Uint8Array | undefined = sidecar.retrieve(id);
      const hex: string | undefined = sidecar.retrieve(id)?.toString('hex');
      const plainInput: Uint8Array = new Uint8Array([104, 105]);
      sidecar.store(plainInput, 'extraction');
      const text: string | undefined = sidecar.retrieveString(id, 'base64');
      // @ts-expect-error not an encoding
      sidecar.retrieveString(id, 'nope');
      const base64url: string | undefined = sidecar.retrieveString(id, 'base64url');
      export { enclave, bytes, hex, text, base64url };`,
      [],
    );

    expect(diagnostics).toEqual([]);
  });

  it('hold the type-level checks without the Node.js types', () => {
    expect(compile(TYPE_CHECKS, [])).toEqual([]);
  });

  it('hold the type-level checks with the Node.js types, where the sidecar bytes are Buffer', () => {
    const diagnostics = compile(
      `${TYPE_CHECKS}
      const isBuffer: Same<SidecarBytes, Buffer> = true;
      const isBufferEncoding: Same<SidecarEncoding, BufferEncoding> = true;
      const inputIsBuffer: Same<SidecarInput, Buffer> = true;
      export { isBuffer, isBufferEncoding, inputIsBuffer };`,
      ['node'],
    );

    expect(diagnostics).toEqual([]);
  });

  it('keep Buffer and BufferEncoding in the sidecar signatures for a Node.js project', () => {
    const diagnostics = compile(
      `import { ReferenceSidecar, REFERENCE_CONFIGS } from '@enclave-vm/core/browser';
      const sidecar = new ReferenceSidecar(REFERENCE_CONFIGS.STRICT);
      const id = sidecar.store(Buffer.from('text'), 'extraction');
      const bytes: Buffer | undefined = sidecar.retrieve(id);
      const encoding: BufferEncoding = 'base64url';
      const text: string | undefined = sidecar.retrieveString(id, encoding);
      export { bytes, text };`,
      ['node'],
    );

    expect(diagnostics).toEqual([]);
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
    ['an Error', new TypeError('failed')],
    ['an Error of another realm', runInNewContext(`new TypeError('failed')`)],
    [
      'an Error with a toStringTag of its own',
      Object.defineProperty(new Error('failed'), Symbol.toStringTag, { value: 'Failure' }),
    ],
    ['an object with an Error prototype', Object.create(Error.prototype)],
    ['an object with a text member named stack', { stack: 'text' }],
    [
      'an object whose toStringTag throws',
      {
        get [Symbol.toStringTag]() {
          throw new Error('refused');
        },
      },
    ],
  ];
  const brands = Object.keys(browserTypes).filter((brand) => brand !== 'isProxy') as Array<
    Exclude<keyof typeof browserTypes, 'isProxy'>
  >;

  it.each(values)('tell %s apart as node:util types does', (_name, value) => {
    for (const brand of brands) {
      expect([brand, browserTypes[brand](value)]).toEqual([brand, nodeTypes[brand](value)]);
    }
  });

  it('tell an Error apart where the runtime has no Error.isError', () => {
    const descriptor = Object.getOwnPropertyDescriptor(Error, 'isError');
    Reflect.deleteProperty(Error, 'isError');
    try {
      jest.isolateModules(() => {
        const { types } = require('../value-brands.browser') as { types: typeof browserTypes };
        for (const [name, value] of values) {
          expect([name, types.isNativeError(value)]).toEqual([name, nodeTypes.isNativeError(value)]);
        }
      });
    } finally {
      if (descriptor) Object.defineProperty(Error, 'isError', descriptor);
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
