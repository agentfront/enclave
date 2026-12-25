/**
 * consoleHandler: a script's console calls reach a host callback as (level, message) strings,
 * bounded by maxConsoleCalls / maxConsoleOutputBytes, without the script reaching the handler
 * or any host object through `console`.
 */

import { Enclave } from '../enclave';
import { InterpreterAdapter } from '../adapters/interpreter-adapter';
import { createConsoleSink, type ConsoleHandler, type ConsoleLevel } from '../console-handler';
import type { CreateEnclaveOptions, ExecutionContext, ExecutionResult, SandboxAdapter } from '../types';

type ConsoleCall = [ConsoleLevel, string];

function recordingHandler(): { calls: ConsoleCall[]; handler: ConsoleHandler } {
  const calls: ConsoleCall[] = [];
  return { calls, handler: (level, message) => void calls.push([level, message]) };
}

const HOST_CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;

function spyOnHostConsole(): { output: () => string; restore: () => void } {
  const spies = HOST_CONSOLE_METHODS.map((method) => jest.spyOn(console, method).mockImplementation(() => undefined));
  return {
    output: () => JSON.stringify(spies.map((spy) => spy.mock.calls)),
    restore: () => spies.forEach((spy) => spy.mockRestore()),
  };
}

const ADAPTERS: Array<[string, CreateEnclaveOptions]> = [
  ['double VM', {}],
  ['single VM', { doubleVm: { enabled: false } }],
  [
    'worker_threads',
    {
      adapter: 'worker_threads',
      doubleVm: { enabled: false },
      memoryLimit: 0,
      workerPoolConfig: { minWorkers: 1, maxWorkers: 1, memoryLimitPerWorker: 0 },
    },
  ],
];

describe.each(ADAPTERS)('consoleHandler (%s)', (_name, adapterOptions) => {
  jest.setTimeout(30000);

  let hostConsole: ReturnType<typeof spyOnHostConsole>;
  let enclave: Enclave | undefined;

  beforeEach(() => {
    hostConsole = spyOnHostConsole();
  });

  afterEach(() => {
    enclave?.dispose();
    enclave = undefined;
    hostConsole.restore();
  });

  function createEnclave(options: CreateEnclaveOptions): Enclave {
    enclave = new Enclave({ ...adapterOptions, ...options });
    return enclave;
  }

  it.each(['STRICT', 'SECURE', 'STANDARD', 'PERMISSIVE'] as const)(
    'routes every level to the handler as formatted strings at %s, not to the host console',
    async (securityLevel) => {
      const { calls, handler } = recordingHandler();
      const result = await createEnclave({ securityLevel, consoleHandler: handler }).run(`
        console.log('marker-log', 1, true, null, undefined, { a: [1, 'two'] });
        console.info('marker-info');
        console.warn('marker-warn');
        console.error('marker-error');
        console.debug('marker-debug');
        console.log();
        return 'done';
      `);

      expect(result.error).toBeUndefined();
      expect(result.value).toBe('done');
      expect(calls).toEqual([
        ['log', 'marker-log 1 true null undefined {"a":[1,"two"]}'],
        ['info', 'marker-info'],
        ['warn', 'marker-warn'],
        ['error', 'marker-error'],
        ['debug', 'marker-debug'],
        ['log', ''],
      ]);
      expect(hostConsole.output()).not.toContain('marker-');
    },
  );

  it('formats tool results and caught errors like any other value', async () => {
    const { calls, handler } = recordingHandler();
    const toolHandler = async (name: string) => {
      if (name === 'users:fail') throw new Error('tool failed');
      return { items: [{ id: 1 }, { id: 2 }] };
    };
    const result = await createEnclave({ consoleHandler: handler, toolHandler }).run(`
      const users = await callTool('users:list', {});
      console.log('users', users, users.items.length);
      try {
        await callTool('users:fail', {});
      } catch (e) {
        console.error('failed', e.message);
      }
      return 'done';
    `);

    expect(result.value).toBe('done');
    expect(calls).toEqual([
      ['log', 'users {"items":[{"id":1},{"id":2}]} 2'],
      ['error', expect.stringMatching(/^failed .*tool failed/)],
    ]);
  });

  it('ignores the handler return value and swallows what it throws', async () => {
    const handler = jest.fn(() => {
      throw new Error('host secret /etc/passwd');
    });
    const result = await createEnclave({ consoleHandler: handler }).run(`
      try {
        const returned = console.log('first');
        console.warn('second');
        return 'no-throw:' + typeof returned;
      } catch (e) {
        return 'threw';
      }
    `);

    expect(result.value).toBe('no-throw:undefined');
    expect(handler).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(result)).not.toContain('host secret');
  });

  it('never hands a value the handler returns to the script', async () => {
    const consoleHandler = (() => ({ leaked: process })) as unknown as ConsoleHandler;
    const result = await createEnclave({ consoleHandler }).run(`
      return typeof console.log('x');
    `);

    expect(result.value).toBe('undefined');
  });

  it('swallows a rejected promise from an async handler', async () => {
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const consoleHandler = (async () => {
        throw new Error('async failure');
      }) as ConsoleHandler;
      const result = await createEnclave({ consoleHandler }).run(`console.log('x'); return 'ok';`);
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      expect(result.value).toBe('ok');
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('applies maxConsoleCalls before the handler runs', async () => {
    const { calls, handler } = recordingHandler();
    const result = await createEnclave({ consoleHandler: handler, maxConsoleCalls: 2 }).run(`
      console.log('one');
      console.info('two');
      console.warn('three');
      return 'unreachable';
    `);

    expect(result.success).toBe(false);
    expect(result.error?.message).toContain('Console call limit exceeded');
    expect(calls).toEqual([
      ['log', 'one'],
      ['info', 'two'],
    ]);
  });

  it('applies maxConsoleOutputBytes before the handler runs', async () => {
    const { calls, handler } = recordingHandler();
    const result = await createEnclave({ consoleHandler: handler, maxConsoleOutputBytes: 8 }).run(`
      console.log('12345');
      console.log('67890');
      return 'unreachable';
    `);

    expect(result.success).toBe(false);
    expect(result.error?.message).toContain('Console output size limit exceeded');
    expect(calls).toEqual([['log', '12345']]);
  });

  it('gives each run its own console and its own limits', async () => {
    const { calls, handler } = recordingHandler();
    const shared = createEnclave({ consoleHandler: handler, maxConsoleCalls: 1, validate: false });

    const first = await shared.run(`try { console.log = () => {}; } catch (e) {} console.log('run-1'); return 1;`);
    const second = await shared.run(`console.log('run-2'); return 2;`);

    expect(first.value).toBe(1);
    expect(second.value).toBe(2);
    expect(calls).toEqual([
      ['log', 'run-1'],
      ['log', 'run-2'],
    ]);
  });
});

describe('consoleHandler validation', () => {
  it('refuses console without a handler outside PERMISSIVE (unchanged)', async () => {
    const enclave = new Enclave({ securityLevel: 'STANDARD' });
    const result = await enclave.run(`console.log('x'); return 1;`);
    enclave.dispose();

    expect(result.error?.code).toBe('VALIDATION_ERROR');
    expect(result.error?.message).toContain('UNKNOWN_GLOBAL');
  });

  it('allows console with a handler under the babel preset', async () => {
    const { calls, handler } = recordingHandler();
    const enclave = new Enclave({ securityLevel: 'STRICT', preset: 'babel', consoleHandler: handler });
    const result = await enclave.run(`console.info('from-babel'); return 1;`);
    enclave.dispose();

    expect(result.value).toBe(1);
    expect(calls).toEqual([['info', 'from-babel']]);
  });

  it('rejects a consoleHandler that is not a function', () => {
    expect(() => new Enclave({ consoleHandler: 'log' as unknown as ConsoleHandler })).toThrow(TypeError);
  });

  it('rejects a consoleHandler combined with a console global', () => {
    expect(
      () =>
        new Enclave({ consoleHandler: () => undefined, globals: { console: { log: 1 } }, securityLevel: 'PERMISSIVE' }),
    ).toThrow(/consoleHandler/);
  });
});

describe('without consoleHandler (unchanged)', () => {
  let hostConsole: ReturnType<typeof spyOnHostConsole>;

  beforeEach(() => {
    hostConsole = spyOnHostConsole();
  });

  afterEach(() => hostConsole.restore());

  it.each([
    ['double VM', {}],
    ['single VM', { doubleVm: { enabled: false } }],
  ] as Array<[string, CreateEnclaveOptions]>)(
    'PERMISSIVE writes to the host console and has no console.debug (%s)',
    async (_name, adapterOptions) => {
      const enclave = new Enclave({ ...adapterOptions, securityLevel: 'PERMISSIVE' });
      const result = await enclave.run(`
        console.log('unchanged', { a: 1 });
        return typeof console.debug;
      `);
      enclave.dispose();

      expect(result.value).toBe('undefined');
      expect(console.log).toHaveBeenCalledWith('unchanged {"a":1}');
    },
  );

  it.each([
    ['double VM', {}],
    ['single VM', { doubleVm: { enabled: false } }],
  ] as Array<[string, CreateEnclaveOptions]>)(
    'PERMISSIVE stops writing an object once the line passes maxConsoleOutputBytes (%s)',
    async (_name, adapterOptions) => {
      const enclave = new Enclave({
        ...adapterOptions,
        securityLevel: 'PERMISSIVE',
        maxConsoleOutputBytes: 1000,
        validate: false,
      });
      const result = await enclave.run(`
        let reads = 0;
        const item = { get value() { reads++; return 'v'; } };
        const list = [];
        for (let i = 0; i < 5000; i++) list.push(item);
        let message = '';
        try { console.log(list); } catch (e) { message = e.message; }
        return { reads, message };
      `);
      enclave.dispose();

      expect(result.error).toBeUndefined();
      const value = result.value as { reads: number; message: string };
      expect(value.message).toMatch(/^Console output size limit exceeded/);
      expect(value.reads).toBeLessThan(200);
      expect(console.log).not.toHaveBeenCalled();
    },
  );
});

describe.each([
  ['double VM', {}],
  ['single VM', { doubleVm: { enabled: false } }],
] as Array<[string, CreateEnclaveOptions]>)(
  'an object with more members to walk than the line has room (%s)',
  (_name, adapterOptions) => {
    const WIDE = `
    const wide = {};
    for (let i = 0; i < 20000; i++) wide['k' + i] = undefined;
    console.log(wide);
    console.log('after');
    return 'done';
  `;

    it('is written as text by the default console, which goes on writing', async () => {
      const hostConsole = spyOnHostConsole();
      try {
        const enclave = new Enclave({
          ...adapterOptions,
          securityLevel: 'PERMISSIVE',
          maxConsoleOutputBytes: 1000,
          validate: false,
        });
        const result = await enclave.run(WIDE);
        enclave.dispose();
        expect(result.error).toBeUndefined();
        expect(result.value).toBe('done');
        expect(console.log).toHaveBeenCalledWith('[object Object]');
        expect(console.log).toHaveBeenCalledWith('after');
      } finally {
        hostConsole.restore();
      }
    });

    it('is written as text by the handler console, which goes on writing', async () => {
      const { calls, handler } = recordingHandler();
      const enclave = new Enclave({
        ...adapterOptions,
        securityLevel: 'PERMISSIVE',
        consoleHandler: handler,
        maxConsoleOutputBytes: 1000,
        validate: false,
      });
      const result = await enclave.run(WIDE);
      enclave.dispose();
      expect(result.error).toBeUndefined();
      expect(calls).toEqual([
        ['log', '[object Object]'],
        ['log', 'after'],
      ]);
    });
  },
);

describe.each([
  ['double VM', {}],
  ['single VM', { doubleVm: { enabled: false } }],
] as Array<[string, CreateEnclaveOptions]>)(
  'an array JSON cannot write, written as text within the room (%s)',
  (_name, adapterOptions) => {
    // 20,000 members are more than either console walks; 5,000 elements of 100 chars each, of which the room of 1,000 holds ten
    const WIDE_AND_LONG = `
    let converted = 0;
    const wide = {};
    for (let i = 0; i < 20000; i++) wide['k' + i] = undefined;
    const element = { toString: () => { converted++; return 'x'.repeat(100); } };
    const tail = [];
    for (let j = 0; j < 5000; j++) tail.push(element);
    let outcome = 'written';
    try {
      console.log([wide, tail]);
    } catch (e) {
      outcome = e.message;
    }
    return { outcome, converted };
  `;
    const options: CreateEnclaveOptions = {
      ...adapterOptions,
      securityLevel: 'PERMISSIVE',
      maxConsoleOutputBytes: 1000,
      memoryLimit: 0,
      validate: false,
    };

    it('is refused by the default console before more than the room is converted', async () => {
      const hostConsole = spyOnHostConsole();
      try {
        const enclave = new Enclave(options);
        const result = await enclave.run(WIDE_AND_LONG);
        enclave.dispose();
        expect(result.error).toBeUndefined();
        const { outcome, converted } = result.value as { outcome: string; converted: number };
        expect(outcome).toMatch(/^Console output size limit exceeded/);
        expect(converted).toBeLessThanOrEqual(11);
      } finally {
        hostConsole.restore();
      }
    });

    it('is refused by the handler console before more than the room is converted', async () => {
      const { calls, handler } = recordingHandler();
      const enclave = new Enclave({ ...options, consoleHandler: handler });
      const result = await enclave.run(WIDE_AND_LONG);
      enclave.dispose();
      expect(result.error).toBeUndefined();
      const { outcome, converted } = result.value as { outcome: string; converted: number };
      expect(outcome).toMatch(/^Console output size limit exceeded/);
      expect(converted).toBeLessThanOrEqual(11);
      expect(calls).toEqual([]);
    });

    it('is written when its text fits', async () => {
      const { calls, handler } = recordingHandler();
      const enclave = new Enclave({ ...options, consoleHandler: handler });
      const result = await enclave.run(
        `const wide = {}; for (let i = 0; i < 20000; i++) wide['k' + i] = undefined; console.log([wide, [1, 2]]); return 'done';`,
      );
      enclave.dispose();
      expect(result.value).toBe('done');
      expect(calls).toEqual([['log', '[object Object],1,2']]);
    });
  },
);

describe.each([
  ['double VM', {}],
  ['single VM', { doubleVm: { enabled: false } }],
] as Array<[string, CreateEnclaveOptions]>)('the handler console and memoryLimit (%s)', (_name, adapterOptions) => {
  it('writes an object within maxConsoleOutputBytes without charging its text to memoryLimit', async () => {
    const { calls, handler } = recordingHandler();
    const enclave = new Enclave({
      ...adapterOptions,
      consoleHandler: handler,
      maxConsoleOutputBytes: 1024 * 1024,
      memoryLimit: 1024 * 1024,
    });
    // The text is 600,000 bytes; with the string itself that is more than memoryLimit
    const result = await enclave.run(`
      const big = 'x'.repeat(100000).repeat(3);
      console.log({ a: big });
      return 'done';
    `);
    enclave.dispose();
    expect(result.error).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toHaveLength(300008);
    expect(result.stats.memoryUsage ?? 0).toBeLessThan(1024 * 1024);
  });
});

describe('consoleHandler with a sandboxAdapter', () => {
  it('hands the handler to a custom adapter through the execution context', async () => {
    const lines: string[] = [];
    const handler: ConsoleHandler = (level, message) => {
      lines.push(`${level}: ${message}`);
    };
    let received: ExecutionContext | undefined;
    const adapter: SandboxAdapter = {
      async execute<T>(_code: string, context: ExecutionContext): Promise<ExecutionResult<T>> {
        received = context;
        context.consoleHandler?.('log', 'during the execution');
        return { success: true, value: undefined as T, stats: context.stats };
      },
      dispose: () => undefined,
    };
    const enclave = new Enclave({ sandboxAdapter: adapter, consoleHandler: handler });
    await enclave.run(`console.log('x'); return 1;`);
    // What the adapter is given calls the host's handler for as long as the execution lasts:
    // a line that arrives after run() has returned is dropped
    received?.consoleHandler?.('log', 'after run() has returned');
    enclave.dispose();

    expect(lines).toEqual(['log: during the execution']);
  });

  it('InterpreterAdapter gives the script a console that writes to the handler', async () => {
    const { calls, handler } = recordingHandler();
    const enclave = new Enclave({ sandboxAdapter: new InterpreterAdapter(), consoleHandler: handler });
    const result = await enclave.run(`console.log('x', 1); console.warn('y'); return 1;`);
    enclave.dispose();

    expect(result.success).toBe(true);
    expect(result.value).toBe(1);
    expect(calls).toEqual([
      ['log', 'x 1'],
      ['warn', 'y'],
    ]);
  });

  it('InterpreterAdapter applies maxConsoleCalls before the handler runs', async () => {
    const { calls, handler } = recordingHandler();
    const enclave = new Enclave({
      sandboxAdapter: new InterpreterAdapter(),
      consoleHandler: handler,
      maxConsoleCalls: 1,
    });
    const result = await enclave.run(`console.log('first'); console.log('second'); return 1;`);
    enclave.dispose();

    expect(result.success).toBe(false);
    expect(result.error?.message).toContain('Console call limit exceeded');
    expect(calls).toEqual([['log', 'first']]);
  });

  it('InterpreterAdapter applies maxConsoleOutputBytes before the handler runs', async () => {
    const { calls, handler } = recordingHandler();
    const enclave = new Enclave({
      sandboxAdapter: new InterpreterAdapter(),
      consoleHandler: handler,
      maxConsoleOutputBytes: 8,
    });
    const result = await enclave.run(`console.log('12345'); console.log('67890'); return 1;`);
    enclave.dispose();

    expect(result.success).toBe(false);
    expect(result.error?.message).toContain('Console output size limit exceeded');
    expect(calls).toEqual([['log', '12345']]);
  });

  it('InterpreterAdapter keeps the limit when the script catches the error', async () => {
    const { calls, handler } = recordingHandler();
    const enclave = new Enclave({
      sandboxAdapter: new InterpreterAdapter(),
      consoleHandler: handler,
      maxConsoleCalls: 1,
    });
    const result = await enclave.run(`
      let refused = 0;
      for (let i = 0; i < 5; i++) {
        try {
          console.log('line ' + i);
        } catch (e) {
          refused++;
        }
      }
      return refused;
    `);
    enclave.dispose();

    expect(result.success).toBe(true);
    expect(result.value).toBe(4);
    expect(calls).toEqual([['log', 'line 0']]);
  });

  it('InterpreterAdapter has no console without a handler: a script that logs fails', async () => {
    const enclave = new Enclave({ sandboxAdapter: new InterpreterAdapter(), validate: false });
    const result = await enclave.run(`console.log('x'); return 1;`);
    enclave.dispose();

    expect(result.success).toBe(false);
  });
});

describe('createConsoleSink', () => {
  const limits = { maxConsoleCalls: 2, maxConsoleOutputBytes: 10 };

  it('passes known levels and string messages to the handler, within the limits', () => {
    const { calls, handler } = recordingHandler();
    const sink = createConsoleSink(handler, limits);

    sink('log', 'one');
    sink('trace', 'unknown level');
    sink('info', { toString: () => 'object' });
    sink('warn', 'two');
    sink('error', 'over the call limit');

    expect(calls).toEqual([
      ['log', 'one'],
      ['warn', 'two'],
    ]);
  });

  it('stops at maxConsoleOutputBytes', () => {
    const { calls, handler } = recordingHandler();
    const sink = createConsoleSink(handler, { maxConsoleCalls: 10, maxConsoleOutputBytes: 10 });

    sink('log', '123456');
    sink('log', '7890x');
    sink('log', 'y');

    expect(calls).toEqual([['log', '123456']]);
  });

  it('never throws, whatever the handler does', () => {
    const handled: string[] = [];
    const throwing = createConsoleSink(() => {
      handled.push('throwing');
      throw new Error('boom');
    }, limits);
    const returning = createConsoleSink(
      (() => {
        handled.push('returning');
        return { host: true };
      }) as unknown as ConsoleHandler,
      limits,
    );

    expect(() => throwing('log', 'x')).not.toThrow();
    expect(() => returning('log', 'x')).not.toThrow();
    expect(handled).toEqual(['throwing', 'returning']);
  });
});

describe.each(ADAPTERS.slice(0, 2))('the console of the application (%s)', (_name, adapterOptions) => {
  it.each(['log', 'info', 'warn', 'error'] as const)(
    'an error that console.%s throws reaches the script with its name and message, and the script goes on',
    async (method) => {
      const thrown: unknown[] = [new RangeError('disk full'), { name: 'WriteError', message: 'closed' }, 'no space'];
      const spy = spyOnHostConsole();
      const enclave = new Enclave({ ...adapterOptions, securityLevel: 'PERMISSIVE' });
      try {
        jest.spyOn(console, method).mockImplementation((...args: unknown[]) => {
          // (The enclave writes warnings of its own)
          if (args[0] === 'a line') throw thrown.shift();
        });
        const result = await enclave.run(`
          const told = [];
          for (let i = 0; i < 3; i++) {
            try { console.${method}('a line'); } catch (e) { told.push(typeof e === 'string' ? e : [e.name, e.message]); }
          }
          return told;
        `);
        expect(result.value).toEqual([['RangeError', 'disk full'], ['WriteError', 'closed'], 'no space']);
      } finally {
        enclave.dispose();
        spy.restore();
      }
    },
  );
});
