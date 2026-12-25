import { InterpreterAdapter } from '../adapters/interpreter-adapter';
import { WorkerPoolAdapter } from '../adapters/worker-pool';
import { Enclave } from '../enclave';
import { PortableEnclave } from '../portable-enclave';
import { inCallOrder } from '../tool-call-order';
import type { CreateEnclaveOptions, ExecutionResult, ToolCall, ToolHandler, ToolResultOrder } from '../types';

interface Runner {
  run(code: string, handler?: ToolHandler): Promise<ExecutionResult>;
  dispose(): void;
}

type Parallel = (items: string, callback: string) => string;

const withCallback: Parallel = (items, callback) => `parallel(${items}, ${callback})`;
const withTasks: Parallel = (items, callback) => `parallel(${items}.map((item) => () => (${callback})(item)))`;

const RUNTIMES: Array<[string, (options: CreateEnclaveOptions) => Runner, Parallel]> = [
  ['double VM', (options) => new Enclave(options), withCallback],
  ['single VM', (options) => new Enclave({ ...options, doubleVm: { enabled: false } }), withTasks],
  [
    'InterpreterAdapter',
    (options) => new Enclave({ ...options, sandboxAdapter: new InterpreterAdapter() }),
    withCallback,
  ],
  ['PortableEnclave', (options) => new PortableEnclave(options), withCallback],
];

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Lets handlers that run side by side finish in the order of `names`: once all of them have started, one after
 * the other, each when what the one before it caused is over (a few turns of the event loop, in which nothing
 * waits for a time to pass).
 */
function finishInOrder(names: readonly unknown[]): (name: unknown) => Promise<void> {
  const finish = new Map<unknown, () => void>();
  const finishAll = async () => {
    for (const name of names) {
      finish.get(name)?.();
      for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return (name) =>
    new Promise((resolve) => {
      finish.set(name, resolve);
      if (finish.size === names.length) void finishAll();
    });
}

async function runOnce(create: (options: CreateEnclaveOptions) => Runner, options: CreateEnclaveOptions, code: string) {
  const enclave = create(options);
  try {
    return await enclave.run(code);
  } finally {
    enclave.dispose();
  }
}

describe.each(RUNTIMES)('call positions on the %s', (_name, create, parallel) => {
  const BRANCHES = `
    await callTool('first', {});
    await callTool('second', {});
    await callTool('third', {});
    return await ${parallel(
      "['a', 'b']",
      `async (name) => {
        const head = await callTool('head', { name });
        return callTool('tail', { name, head });
      }`,
    )};
  `;

  function recordingHandler(slow: string) {
    const calls: Array<[number, string, unknown]> = [];
    const finished = finishInOrder(slow === 'a' ? ['b', 'a'] : ['a', 'b']);
    const handler: ToolHandler = async (toolName, args, call: ToolCall) => {
      calls.push([call.callIndex, toolName, args]);
      if (toolName === 'head') await finished(args['name']);
      return toolName === 'head' ? `${String(args['name'])}-head` : toolName;
    };
    return { calls, handler };
  }

  it('numbers sequential calls and the calls of a parallel() in call order, whichever finishes first', async () => {
    const runs: Array<Array<[number, string, unknown]>> = [];
    for (const slow of ['a', 'b']) {
      const { calls, handler } = recordingHandler(slow);
      const result = await runOnce(create, { toolHandler: handler, toolResultOrder: 'call' }, BRANCHES);
      expect(result.success).toBe(true);
      expect(result.value).toEqual(['tail', 'tail']);
      runs.push(calls.sort((x, y) => x[0] - y[0]));
    }
    expect(runs[0]).toEqual(runs[1]);
    expect(runs[0]).toEqual([
      [0, 'first', {}],
      [1, 'second', {}],
      [2, 'third', {}],
      [3, 'head', { name: 'a' }],
      [4, 'head', { name: 'b' }],
      [5, 'tail', { name: 'a', head: 'a-head' }],
      [6, 'tail', { name: 'b', head: 'b-head' }],
    ]);
  });

  it('numbers calls as they reach the host when results arrive as they finish', async () => {
    const { calls, handler } = recordingHandler('a');
    const result = await runOnce(create, { toolHandler: handler }, BRANCHES);
    expect(result.success).toBe(true);
    expect(calls.map(([index, toolName, args]) => [index, toolName, (args as { name?: string }).name])).toEqual([
      [0, 'first', undefined],
      [1, 'second', undefined],
      [2, 'third', undefined],
      [3, 'head', 'a'],
      [4, 'head', 'b'],
      [5, 'tail', 'b'],
      [6, 'tail', 'a'],
    ]);
  });

  it('gives the review hooks the same callIndex as the handler', async () => {
    const reviewed: number[] = [];
    const handled: number[] = [];
    const result = await runOnce(
      create,
      {
        toolHandler: async (_toolName, _args, call) => {
          handled.push(call.callIndex);
          return 1;
        },
        review: {
          pre: (input) => {
            if (input.phase === 'call') reviewed.push(input.callIndex);
            return { decision: 'allow' };
          },
        },
      },
      `await callTool('a', {}); await ${parallel('[1, 2]', "(n) => callTool('b', { n })")}; return 0;`,
    );
    expect(result.success).toBe(true);
    expect(handled).toEqual([0, 1, 2]);
    expect(reviewed).toEqual(handled);
    expect(result.review?.decisions.filter((d) => d.phase === 'call').map((d) => d.callIndex)).toEqual([0, 1, 2]);
  });

  it('reads Date and Math.random from the host at every read', async () => {
    let now = 1_700_000_000_000;
    const result = await runOnce(
      create,
      { clock: () => (now += 1000), random: () => 0.25 },
      `
        const a = Date.now();
        const b = new Date().getTime();
        const c = Date();
        const d = new Date(0).getTime();
        return [a, b, typeof c, c === String(new Date(b + 1000)), d, Math.random(), new Date(1, 2).getMonth()];
      `,
    );
    expect(result.success).toBe(true);
    expect(result.value).toEqual([1_700_000_001_000, 1_700_000_002_000, 'string', true, 0, 0.25, 2]);
  });

  it('fails the read when the host clock or random source fails', async () => {
    const result = await runOnce(
      create,
      {
        clock: () => {
          throw new Error('broken clock');
        },
        random: () => 2,
      },
      `
        const errors = [];
        try { Date.now(); } catch (e) { errors.push(e.message); }
        try { Math.random(); } catch (e) { errors.push(e.message); }
        return errors;
      `,
    );
    expect(result.success).toBe(true);
    expect(result.value).toEqual(['The host clock failed', 'The host random source failed']);
  });

  it('makes the same calls in two runs that get the same clock, random and results', async () => {
    const code = `
      const seeds = await ${parallel(
        '[1, 2, 3]',
        `async (n) => {
          const seed = await callTool('seed', { n });
          return callTool('stamp', { n, seed, at: Date.now(), pick: Math.floor(Math.random() * 100) });
        }`,
      )};
      return await callTool('total', { seeds, at: new Date().toISOString() });
    `;
    const record = async (order: number[], toolResultOrder: ToolResultOrder = 'call') => {
      const finished = finishInOrder(order);
      const values = [1_000, 2_000, 3_000, 4_000];
      const randoms = [0.11, 0.52, 0.93];
      const calls: Array<[number, string, unknown]> = [];
      const result = await runOnce(
        create,
        {
          toolResultOrder,
          clock: () => values.shift() ?? 0,
          random: () => randoms.shift() ?? 0,
          toolHandler: async (toolName, args, call) => {
            calls.push([call.callIndex, toolName, args]);
            if (toolName === 'seed') await finished(args['n']);
            return toolName === 'total' ? 'done' : args['n'];
          },
        },
        code,
      );
      expect(result.success).toBe(true);
      return calls.sort((x, y) => x[0] - y[0]);
    };
    expect(await record([2, 3, 1])).toEqual(await record([1, 3, 2]));
    expect(await record([2, 3, 1], 'completion')).not.toEqual(await record([1, 3, 2], 'completion'));
  });
});

describe('call positions on the worker pool', () => {
  it('delivers results in call order across the thread boundary', async () => {
    const enclave = new Enclave({
      adapter: 'worker_threads',
      workerPoolConfig: { minWorkers: 1, maxWorkers: 1 },
      toolResultOrder: 'call',
    });
    const code = `return await parallel(['a', 'b'], async (name) => {
      const head = await callTool('head', { name });
      return callTool('tail', { name, head });
    });`;
    try {
      const runs: string[][] = [];
      for (const slow of ['a', 'b']) {
        const calls: string[] = [];
        let otherStarted: () => void = () => undefined;
        const other = new Promise<void>((resolve) => (otherStarted = resolve));
        const result = await enclave.run(code, async (toolName, args, call) => {
          calls[call.callIndex] = `${toolName}:${String(args['name'])}`;
          if (toolName === 'head' && args['name'] !== slow) otherStarted();
          // (Time for a result that would not wait for its turn to reach the worker, and its call to come back)
          if (toolName === 'head' && args['name'] === slow) await other.then(() => delay(30));
          return toolName;
        });
        expect(result.success).toBe(true);
        runs.push(calls);
      }
      expect(runs).toEqual([
        ['head:a', 'head:b', 'tail:a', 'tail:b'],
        ['head:a', 'head:b', 'tail:a', 'tail:b'],
      ]);
    } finally {
      enclave.dispose();
    }
  });
});

describe('call positions and the host clock, from the host side', () => {
  it('keeps a subclass of Date a subclass with a host clock', async () => {
    const enclave = new Enclave({ preset: 'standard', clock: () => 86_400_000 });
    try {
      const result = await enclave.run(`
        class Stamp extends Date {
          day() { return this.getTime() / 86400000; }
        }
        return [new Stamp().day(), new Stamp(0).day(), new Stamp() instanceof Stamp];
      `);
      expect(result.value).toEqual([1, 0, true]);
    } finally {
      enclave.dispose();
    }
  });

  it('delivers a result in call order as it was when the handler returned it', async () => {
    const shared = { n: 0 };
    const finished = finishInOrder(['fast', 'slow']);
    const enclave = new Enclave({
      toolResultOrder: 'call',
      toolHandler: async (_toolName, args) => {
        await finished(args['name']);
        shared.n++;
        return shared;
      },
    });
    try {
      const result = await enclave.run(
        "return await parallel(['slow', 'fast'], async (name) => { const r = await callTool('t', { name }); return r.n; });",
      );
      expect(result.value).toEqual([2, 1]);
    } finally {
      enclave.dispose();
    }
  });

  it('refuses an ordered result over maxToolResultBytes when it settles, and delivers a failure as it was', async () => {
    const failure = new Error('first message');
    let handlerThrows: () => void = () => undefined;
    const thrown = new Promise<void>((resolve) => {
      handlerThrows = resolve;
    });
    const finished = finishInOrder(['large', 'slow']);
    const enclave = new Enclave({
      toolResultOrder: 'call',
      toolHandler: async (_toolName, args) => {
        await finished(args['kind']);
        if (args['kind'] === 'large') return 'x'.repeat(5000);
        handlerThrows();
        throw failure;
      },
    });
    try {
      const pending = enclave.run(
        `return await parallel(['slow', 'large'], async (kind) => {
          const r = await callTool('t', { kind }, { throwOnError: false });
          return r.success ? 'delivered' : [r.error.code, r.error.message];
        });`,
        undefined,
        { maxToolResultBytes: 1000 },
      );
      await thrown;
      // One turn of the event loop later the enclave has the failure
      await delay(0);
      failure.message = 'changed later';
      expect((await pending).value).toEqual([
        ['TOOL_CALL_FAILED', 'first message'],
        ['TOOL_RESULT_TOO_LARGE', 'Tool result exceeds the limit of 1000 bytes'],
      ]);
    } finally {
      enclave.dispose();
    }
  });

  it('stores large results in the sidecar at their turn, and both reach the next tool whole', async () => {
    const received: unknown[] = [];
    const finished = finishInOrder([1, 0]);
    const enclave = new Enclave({
      toolResultOrder: 'call',
      sidecar: { enabled: true, extractionThreshold: 100 },
      toolHandler: async (toolName, args) => {
        if (toolName === 'save') {
          received.push(args['texts']);
          return 'saved';
        }
        await finished(args['n']);
        return String(args['n']).repeat(200);
      },
    });
    try {
      const result = await enclave.run(`
        const texts = await parallel([0, 1], (n) => callTool('fetch', { n }));
        return await callTool('save', { texts });
      `);
      expect(result.value).toBe('saved');
      expect(received).toEqual([['0'.repeat(200), '1'.repeat(200)]]);
    } finally {
      enclave.dispose();
    }
  });

  it('refuses the latest waiting positions, and every one after them while the first call is blocked', async () => {
    const releases = new Map<string, (reply: string) => void>();
    const refused: unknown[] = [];
    const bridge = inCallOrder(
      (request) => new Promise<string>((resolve) => releases.set(request, resolve)),
      new AbortController().signal,
      {
        maxHeldBytes: 10,
        failed: 'failed',
        classify: (reply) => {
          refused.push(reply);
          return 'succeeded';
        },
        refused: () => 'refused',
      },
    );
    const replies = ['head', 'a', 'b', 'c'].map((request) => bridge(request));
    releases.get('b')?.('6'.repeat(6));
    releases.get('c')?.('2'.repeat(2));
    releases.get('a')?.('8'.repeat(8));
    releases.get('head')?.('head-reply');
    expect(await Promise.all(replies)).toEqual(['head-reply', '8'.repeat(8), 'refused', 'refused']);
    expect(refused).toEqual(['2'.repeat(2), '6'.repeat(6)]);
  });

  it('frees the room of a waiting reply as soon as it is next in line', async () => {
    const releases = new Map<string, (reply: string) => void>();
    const bridge = inCallOrder(
      (request) => new Promise<string>((resolve) => releases.set(request, resolve)),
      new AbortController().signal,
      { maxHeldBytes: 10, failed: 'failed', classify: () => 'succeeded', refused: () => 'refused' },
    );
    const replies = ['head', 'next', 'small'].map((request) => bridge(request));
    releases.get('next')?.('8'.repeat(8));
    releases.get('head')?.('head-reply');
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    releases.get('small')?.('4'.repeat(4));
    expect(await Promise.all(replies)).toEqual(['head-reply', '8'.repeat(8), '4'.repeat(4)]);
  });

  it('answers a refused call with its refusal when the observer aborts the run, then the rest', async () => {
    const abortController = new AbortController();
    const releases = new Map<string, (reply: string) => void>();
    const answered: string[] = [];
    const bridge = inCallOrder(
      (request) => new Promise<string>((resolve) => releases.set(request, resolve)),
      abortController.signal,
      {
        maxHeldBytes: 10,
        failed: 'failed',
        classify: () => 'succeeded',
        refused: () => {
          abortController.abort();
          return 'refused';
        },
      },
    );
    const replies = ['head', 'a', 'b', 'c'].map((request) =>
      bridge(request).then((reply) => {
        answered.push(`${request}:${reply}`);
        return reply;
      }),
    );
    releases.get('a')?.('8'.repeat(8));
    releases.get('b')?.('6'.repeat(6));
    releases.get('c')?.('2'.repeat(2));
    releases.get('head')?.('head-reply');
    expect(await Promise.all(replies)).toEqual(['head-reply', '8'.repeat(8), 'refused', 'refused']);
    expect(answered.slice(0, 2)).toEqual(['head:head-reply', 'a:' + '8'.repeat(8)]);
  });

  it('keeps a tool failure a tool failure when its error does not fit the bridge payload', async () => {
    const enclave = new PortableEnclave({
      toolBridge: { maxPayloadBytes: 200 },
      toolHandler: async () => {
        throw new Error('e'.repeat(1000));
      },
    });
    try {
      const result = await enclave.run(
        "const r = await callTool('t', {}, { throwOnError: false }); return [r.success, r.error.code];",
      );
      expect(result.value).toEqual([false, 'TOOL_BRIDGE_PAYLOAD_TOO_LARGE']);
    } finally {
      enclave.dispose();
    }
  });

  it("needs a bridge payload that holds call order's own replies", () => {
    expect(() => new Enclave({ toolResultOrder: 'call', toolBridge: { maxPayloadBytes: 100 } })).toThrow(
      "toolResultOrder: 'call' needs toolBridge.maxPayloadBytes of at least",
    );
    expect(() => new Enclave({ toolResultOrder: 'call', toolBridge: { maxPayloadBytes: 160 } })).not.toThrow();
  });

  it('delivers the replies that wait as soon as the run is aborted', async () => {
    const abortController = new AbortController();
    let releaseFirst: (reply: string) => void = () => undefined;
    const bridge = inCallOrder(
      (request) =>
        request === 'first'
          ? new Promise<string>((resolve) => (releaseFirst = resolve))
          : Promise.resolve('second-reply'),
      abortController.signal,
      { maxHeldBytes: 1024, failed: 'failed', classify: () => 'succeeded', refused: () => 'refused' },
    );
    const first = bridge('first');
    const second = bridge('second');
    await delay(10);
    abortController.abort();
    await expect(second).resolves.toBe('second-reply');
    releaseFirst('first-reply');
    await expect(first).resolves.toBe('first-reply');
  });

  it('delivers the calls after one whose failure cannot be read, in call order', async () => {
    const unreadable = {
      get message(): string {
        throw new Error('no message');
      },
    };
    const enclave = new Enclave({
      toolResultOrder: 'call',
      toolHandler: async (toolName) => {
        if (toolName === 'broken') throw unreadable;
        return toolName;
      },
    });
    try {
      const result = await enclave.run(`
        let failed = false;
        try { await callTool('broken', {}); } catch (error) { failed = true; }
        return [failed, await callTool('after', {})];
      `);
      expect(result.value).toEqual([true, 'after']);
    } finally {
      enclave.dispose();
    }
  });

  it('fails a read of an async clock that rejects, and leaves no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', listener);
    const enclave = new Enclave({ clock: (async () => Promise.reject(new Error('down'))) as never });
    try {
      const result = await enclave.run('try { return Date.now(); } catch (e) { return e.message; }');
      await delay(20);
      expect(result.value).toBe('The host clock failed');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
      enclave.dispose();
    }
  });

  it('records the callIndex the review saw, whatever the handler does to its ToolCall', async () => {
    const enclave = new Enclave({
      toolHandler: async (_toolName, _args, call) => {
        call.callIndex = 99;
        return 1;
      },
      review: { post: () => ({ action: 'pass' }) },
    });
    try {
      const result = await enclave.run("return await callTool('t', {});");
      expect(result.review?.decisions.map((decision) => decision.callIndex)).toEqual([0, undefined]);
    } finally {
      enclave.dispose();
    }
  });
});

describe('call position and clock options', () => {
  it('refuses a clock, a random source or an order of the wrong type', () => {
    expect(() => new Enclave({ clock: 5 as never })).toThrow('clock must be a function');
    expect(() => new PortableEnclave({ random: 'x' as never })).toThrow('random must be a function');
    expect(() => new Enclave({ toolResultOrder: 'arrival' as never })).toThrow('toolResultOrder must be one of');
    expect(
      () => new Enclave({ toolResultOrder: 'call', toolBridge: { mode: 'direct', acknowledgeInsecureDirect: true } }),
    ).toThrow("toolResultOrder: 'call' needs the string tool bridge");
  });

  it('refuses a clock for the worker_threads adapter, also given as a sandboxAdapter', () => {
    expect(() => new Enclave({ adapter: 'worker_threads', clock: () => 0 })).toThrow('cannot reach a worker thread');
    const pool = new WorkerPoolAdapter({ minWorkers: 0, maxWorkers: 1 }, 'STANDARD');
    try {
      expect(() => new Enclave({ sandboxAdapter: pool, random: () => 0 })).toThrow('cannot reach a worker thread');
    } finally {
      pool.dispose();
    }
  });
});
