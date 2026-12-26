import { InterpreterAdapter } from '../adapters/interpreter-adapter';
import { Enclave } from '../enclave';
import type { CreateEnclaveOptions } from '../types';

const RUNTIMES: Array<[string, CreateEnclaveOptions]> = [
  ['double VM', {}],
  ['double VM without an allowlist of globals', { realmGlobals: 'security-level' }],
  ['single VM', { doubleVm: { enabled: false } }],
  ['worker pool', { adapter: 'worker_threads', workerPoolConfig: { minWorkers: 1, maxWorkers: 1 } }],
  ['interpreter', { sandboxAdapter: new InterpreterAdapter() }],
];

describe.each(RUNTIMES)('a key that is refused at PERMISSIVE: %s', (_name, runtime) => {
  let enclave: Enclave;

  beforeAll(() => {
    enclave = new Enclave({
      ...runtime,
      securityLevel: 'PERMISSIVE',
      // Members with a name that looks like one of the runtime are members like any other
      globals: { key: '__proto__', text: '{"__ag_refusedKey":"its own","Symbol(refused key)":"its own"}' },
    });
  });

  afterAll(() => enclave.dispose());

  it.each([
    ['a read', 'return [o[key], typeof o[key], o[key] ?? "nothing"];', [undefined, 'undefined', 'nothing']],
    ['an optional chain', 'return [o?.[key], o[key]?.name, o[key]?.(), o?.[key]?.()];', Array(4).fill(undefined)],
    ['a default of a pattern', 'const { a = 1 } = { a: o[key] }; const [b = 2] = [o[key]]; return [a, b];', [1, 2]],
    ['a list and a text', 'return [[1][key], "text"[key]];', [undefined, undefined]],
  ])('names no member for %s', async (_form, body, expected) => {
    const result = await enclave.run(`const o = JSON.parse(text); ${body}`);
    expect(result.error).toBeUndefined();
    expect(result.value).toEqual(expected);
  });

  it('names no member for a call', async () => {
    const result = await enclave.run(`
      const o = JSON.parse(text);
      try { return o[key](); } catch (error) { return error.name; }
    `);
    expect(result.value).toBe('TypeError');
  });

  it('removes nothing with `delete`', async () => {
    const result = await enclave.run(`
      const o = JSON.parse(text);
      const removed = delete o[key];
      return [removed, '__ag_refusedKey' in o, 'Symbol(refused key)' in o, Object.keys(o)];
    `);
    expect(result.error).toBeUndefined();
    expect(result.value).toEqual([true, true, true, ['__ag_refusedKey', 'Symbol(refused key)']]);
  });
});
