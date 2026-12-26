import { InterpreterAdapter } from '../adapters/interpreter-adapter';
import { Enclave } from '../enclave';
import { PortableEnclave } from '../portable-enclave';
import type { CreateEnclaveOptions } from '../types';

const PER_SECOND = 3;
const BLOCKED = [/^admin\./];

type Runner = Pick<Enclave, 'run' | 'dispose'>;

const RUNTIMES: Array<[string, (options: CreateEnclaveOptions) => Runner]> = [
  ['double VM', (options) => new Enclave(options)],
  [
    'double VM with the direct bridge',
    ({ toolBridge, ...options }) =>
      new Enclave({ ...options, toolBridge: { ...toolBridge, mode: 'direct', acknowledgeInsecureDirect: true } }),
  ],
  ['single VM', ({ doubleVm, ...options }) => new Enclave({ ...options, doubleVm: { ...doubleVm, enabled: false } })],
  [
    'worker pool',
    (options) =>
      new Enclave({ ...options, adapter: 'worker_threads', workerPoolConfig: { minWorkers: 1, maxWorkers: 1 } }),
  ],
  ['interpreter', (options) => new Enclave({ ...options, sandboxAdapter: new InterpreterAdapter() })],
  ['PortableEnclave', (options) => new PortableEnclave(options)],
];

const DOUBLE_VM = ['double VM', 'double VM with the direct bridge', 'worker pool'];

/** Why a call is refused, the call, and the runtimes it is made on */
const REFUSED: Array<[string, string, string[]]> = [
  ['for the size of its arguments', "callTool('step', { pad: 'x'.repeat(5000) })", [...DOUBLE_VM, 'single VM']],
  [
    'for the size of the request with the name of the tool',
    "callTool('step', { pad: 'x'.repeat(995) })",
    [...DOUBLE_VM, 'single VM'],
  ],
  ['for its name', "callTool('admin.reset', {})", DOUBLE_VM],
  ['by a detector', "callTool('users.delete', {})", DOUBLE_VM],
  ['for the type of its arguments', "callTool('step', [])", DOUBLE_VM],
  ['for an empty name', "callTool('', {})", DOUBLE_VM],
];

/** Delays of tool calls in milliseconds, in another order for every `count` calls, and the same in every test run */
function delays(count: number): () => number {
  let seed = 1;
  let left: number[] = [];
  return () => {
    if (left.length === 0) left = Array.from({ length: count }, (_, i) => i * 4);
    seed = (seed * 16807) % 2147483647;
    return left.splice(seed % left.length, 1)[0];
  };
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

const COUNTED = RUNTIMES.filter(([runtime]) => REFUSED.some(([, , names]) => names.includes(runtime)));

describe.each(COUNTED)('calls the enclave refuses, on the %s', (runtime, create) => {
  /** One call that passes, two that are refused, then one that passes unless a limit stops it */
  async function lastOutcome(
    refusedCall: string,
    limits: { maxToolCalls?: number; maxOperationsPerSecond?: number },
  ): Promise<unknown> {
    const { maxToolCalls, maxOperationsPerSecond } = limits;
    const enclave = create({
      toolHandler: async (toolName) => toolName,
      toolBridge: { maxPayloadBytes: 1024 },
      ...(maxToolCalls === undefined ? {} : { maxToolCalls }),
      doubleVm: {
        parentValidation: {
          blockedOperationPatterns: BLOCKED,
          ...(maxOperationsPerSecond === undefined ? {} : { maxOperationsPerSecond }),
        },
      },
    });
    const code = `
      let refused = 0;
      await callTool('users.list', {});
      for (let i = 0; i < 2; i++) {
        try { await ${refusedCall}; } catch (error) { refused++; }
      }
      if (refused !== 2) return 'the calls were not refused';
      try { return await callTool('step', {}); } catch (error) { return error.message; }
    `;
    try {
      const result = await enclave.run(code);
      return result.success ? result.value : result.error;
    } finally {
      enclave.dispose();
    }
  }

  it.each(REFUSED.filter(([, , names]) => names.includes(runtime)))(
    'counts a call refused %s towards maxToolCalls, and not towards the rate limit',
    async (_reason, call) => {
      expect(await lastOutcome(call, { maxToolCalls: PER_SECOND })).toMatch(/Maximum tool call limit exceeded/);
      expect(await lastOutcome(call, { maxOperationsPerSecond: PER_SECOND })).toBe('step');
    },
  );
});

describe.each(RUNTIMES)('more calls than maxToolCalls, on the %s', (runtime, create) => {
  it.each([
    {
      what: 'the last calls of a list',
      maxToolCalls: 4,
      names: ['a', 'b', 'c', 'd', 'e', 'f'],
      again: false,
      order: ['refused e', 'refused f', 'a', 'b', 'c', 'd'],
    },
    {
      what: 'a call that follows a result',
      maxToolCalls: 5,
      names: ['a', 'b', 'c'],
      again: true,
      order: ['a', 'b', 'c', 'refused c2', 'a2', 'b2'],
    },
  ])(
    "shows a script one order with toolResultOrder: 'call', where maxToolCalls refuses $what",
    async ({ maxToolCalls, names, again, order }) => {
      const finished = new Set<string>();
      const delay = delays(names.length);
      let done: string[] = [];
      const options: CreateEnclaveOptions = {
        toolResultOrder: 'call',
        maxToolCalls,
        toolHandler: async (_toolName, { name }) => {
          await new Promise((resolve) => setTimeout(resolve, delay()));
          done.push(name as string);
          return name;
        },
      };
      if (runtime === 'double VM with the direct bridge') {
        expect(() => create(options)).toThrow("toolResultOrder: 'call' needs the string tool bridge");
        return;
      }
      const code = `
        const order = [];
        const call = async (name) => {
          try { order.push(await callTool('step', { name })); return true; }
          catch (error) { order.push('refused ' + name); return false; }
        };
        const visit = async (name) => { if ((await call(name)) && ${again}) { await call(name + '2'); } };
        const names = ${JSON.stringify(names)};
        await ${runtime === 'single VM' ? 'parallel(names.map((name) => () => visit(name)))' : 'parallel(names, visit)'};
        return order;
      `;
      const enclave = create(options);
      try {
        for (let run = 0; run < 20; run++) {
          done = [];
          const result = await enclave.run(code);
          expect(result.error).toBeUndefined();
          expect(result.value).toEqual(order);
          finished.add(done.join());
        }
      } finally {
        enclave.dispose();
      }
      // The tools did finish in different orders
      expect(finished.size).toBeGreaterThan(1);
    },
  );
});
