/**
 * The async context the host's callbacks run in: that of the caller of `run()`, wherever the script
 * is when it calls them. Before its first `await` the script is still inside the call that started
 * it, afterwards it runs in a turn of its own (see ../async-context).
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import { Enclave } from '../enclave';
import type { CreateEnclaveOptions } from '../types';

jest.setTimeout(30000);

const VMS: Array<[string, CreateEnclaveOptions]> = [
  ['double VM', {}],
  ['single VM', { doubleVm: { enabled: false } }],
];

let warn: jest.SpyInstance;
beforeAll(() => {
  // The single VM announces itself
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterAll(() => warn.mockRestore());

describe.each(VMS)('host callbacks in the %s', (_vm, vmOptions) => {
  const request = new AsyncLocalStorage<string>();

  async function run(code: string, options: CreateEnclaveOptions): Promise<unknown> {
    const enclave = new Enclave({ allowFunctionsInGlobals: true, ...vmOptions, ...options });
    try {
      const result = await request.run('the caller', () => enclave.run(code));
      if (!result.success) throw new Error(result.error?.message ?? 'script failed');
      return result.value;
    } finally {
      enclave.dispose();
    }
  }

  // (First in this file: on Node.js 22 the first store that is used changes how the process keeps track of what is async)
  it('go on with a script whose tool uses a store of its own, and call each tool once', async () => {
    const calls: string[] = [];
    const toolHandler = (name: string): Promise<number> => {
      calls.push(name);
      return new AsyncLocalStorage<string>().run(name, async () => calls.length);
    };
    const enclave = new Enclave({ ...vmOptions, toolHandler });
    const result = await enclave.run("return [await callTool('a', {}), await callTool('b', {})];");
    enclave.dispose();
    expect(result).toMatchObject({ success: true, value: [1, 2] });
    expect(calls).toEqual(['a', 'b']);
  });

  it("read the caller's store before and after the first await", async () => {
    const seen: string[] = [];
    const look = (where: string) => seen.push(`${where}: ${request.getStore()}`);

    await run(
      `console.log('a'); look('function'); await callTool('t:x', {}); console.log('b'); look('function'); return 1;`,
      {
        globals: { look: (where: string) => void look(where) },
        consoleHandler: () => void look('console'),
        toolHandler: async () => {
          look('tool');
          await new Promise((resolve) => setImmediate(resolve));
          look('tool, later');
          return { ok: true };
        },
      },
    );

    expect(seen).toEqual([
      'console: the caller',
      'function: the caller',
      'tool: the caller',
      'tool, later: the caller',
      'console: the caller',
      'function: the caller',
    ]);
  });

  it('see what an earlier callback made current, and the caller of run() does not', async () => {
    const span = new AsyncLocalStorage<string>();
    const seen: Array<string | undefined> = [];

    await run(`start(); look(); await null; caller(); return 1;`, {
      globals: {
        start: () => span.enterWith('started in the run'),
        look: () => void seen.push(span.getStore()),
        caller: () => void seen.push(request.getStore()),
      },
    });

    expect(seen).toEqual(['started in the run', 'the caller']);
    expect(span.getStore()).toBeUndefined();
  });

  it("leave the caller's store in place when a callback throws", async () => {
    const seen: Array<string | undefined> = [];

    const value = await run(`let caught = 'no'; try { fail(); } catch (e) { caught = 'yes'; } look(); return caught;`, {
      globals: {
        fail: () => {
          throw new Error('of the host');
        },
        look: () => void seen.push(request.getStore()),
      },
    });

    expect(value).toBe('yes');
    expect(seen).toEqual(['the caller']);
  });
});
