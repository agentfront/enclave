/**
 * What a script gets from a tool that fails, whatever the tool throws, with either `toolBridge.mode`.
 */

import { Enclave } from '../enclave';
import type { CreateEnclaveOptions } from '../types';

jest.setTimeout(30000);

const SINGLE_VM: CreateEnclaveOptions = { doubleVm: { enabled: false } };
const DIRECT: CreateEnclaveOptions = { toolBridge: { mode: 'direct', acknowledgeInsecureDirect: true } };
const SETTINGS: Array<[string, CreateEnclaveOptions]> = [
  ['double VM, string bridge', {}],
  ['double VM, direct bridge', DIRECT],
  ['single VM, string bridge', SINGLE_VM],
  ['single VM, direct bridge', { ...SINGLE_VM, ...DIRECT }],
];

const FAILURES: Array<[string, () => unknown]> = [
  ['an error', () => new Error('no such order')],
  ['null', () => null],
  ['undefined', () => undefined],
  ['a number', () => 404],
  ['a symbol', () => Symbol('gone')],
  ['an object without a message', () => ({ status: 404 })],
  ['an error whose message is a symbol', () => Object.assign(new Error(), { message: Symbol('gone') })],
  ['an error whose message is an object', () => Object.assign(new Error(), { message: Object.create(null) })],
];

describe.each(SETTINGS)('a tool that fails, in the %s', (_name, options) => {
  let spies: jest.SpyInstance[];
  beforeEach(() => {
    spies = (['warn', 'info'] as const).map((name) => jest.spyOn(console, name).mockImplementation(() => undefined));
  });
  afterEach(() => spies.forEach((spy) => spy.mockRestore()));

  async function run(script: string, failure: () => unknown): Promise<unknown> {
    const enclave = new Enclave({ timeout: 10_000, ...options });
    try {
      const result = await enclave.run(script, async () => {
        throw failure();
      });
      if (!result.success) throw new Error(`script failed: ${result.error?.code}`);
      return result.value;
    } finally {
      enclave.dispose();
    }
  }

  it.each(FAILURES)('with %s gives a failed result, or an error with the same message', async (_what, failure) => {
    const value = await run(
      `const failed = await callTool('orders:get', { id: 7 }, { throwOnError: false });
       let message = 'not thrown';
       try { await callTool('orders:get', { id: 7 }); } catch (e) { message = e.message; }
       return [failed.success, failed.error.message.length > 0, failed.error.message === message];`,
      failure,
    );

    expect(value).toEqual([false, true, true]);
  });

  it('with an error keeps its message', async () => {
    const value = await run(
      `const failed = await callTool('orders:get', { id: 7 }, { throwOnError: false });
       return failed.error.message.includes('no such order');`,
      () => new Error('no such order'),
    );

    expect(value).toBe(true);
  });

  it('stays with the script, which goes on and can await the call when it needs it', async () => {
    const value = await run(
      `callTool('orders:get', { id: 7 }, { throwOnError: false });
       const held = callTool('orders:get', { id: 8 });
       const steps = [1, 2, 3].map((step) => step * 2);
       try { await held; } catch (e) { steps.push(e.message.includes('no such order')); }
       return steps;`,
      () => new Error('no such order'),
    );

    expect(value).toEqual([2, 4, 6, true]);
  });
});
