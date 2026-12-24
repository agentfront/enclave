/**
 * Values from `globals` stay the host's and values of a script stay the script's, also after a
 * collection of the other side held them. In both VMs.
 */

import * as vm from 'node:vm';
import { Enclave } from '../enclave';
import type { CreateEnclaveOptions } from '../types';

jest.setTimeout(30000);

const VMS: Array<[string, CreateEnclaveOptions]> = [
  ['double VM', {}],
  ['single VM', { doubleVm: { enabled: false } }],
];

describe.each(VMS)('whose value something is, in the %s', (_name, backend) => {
  async function run(script: string, globals: Record<string, unknown> = {}): Promise<unknown> {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const enclave = new Enclave({ timeout: 10_000, globals, allowFunctionsInGlobals: true, ...backend });
    try {
      const result = await enclave.run(script, async () => ({ items: [1, 2] }));
      if (!result.success) throw new Error(result.error?.message ?? 'script failed');
      return result.value;
    } finally {
      enclave.dispose();
      warn.mockRestore();
    }
  }

  describe('a value of the script', () => {
    it.each([
      ['map', 'list.map(() => mine)[0]'],
      ['reduce', 'list.reduce(() => mine, 0)'],
      ['concat', 'list.concat([mine])[2]'],
      ['flatMap', 'list.flatMap(() => [mine])[0]'],
      ['the values of a Map', 'table.values().reduce(() => mine, 0)'],
      ['the values of a Set', 'tags.values().reduce(() => mine, 0)'],
      ['a typed array', 'bytes.reduce(() => mine, 0)'],
    ])('is still that value after %s of a global', async (_way, back) => {
      const globals = { list: [1, 2], table: new Map([['a', 1]]), tags: new Set(['x']), bytes: new Uint8Array([1]) };

      const value = await run(
        `const passed = [1];
         const mine = { calls: 0, take: (given) => given === passed };
         const back = ${back};
         back.calls += 1;
         back.added = 'by the script';
         return [mine.calls, mine.added, back.take(passed)];`,
        globals,
      );

      expect(value).toEqual([1, 'by the script', true]);
    });

    it.each([
      ['map', 'list.map(() => mine)[0]'],
      ['concat', 'list.concat(mine)[2]'],
      ['flatMap', 'list.flatMap(() => [mine])[0]'],
    ])('is the same function after %s of a global', async (_way, back) => {
      const value = await run(
        `const passed = [1];
         const mine = (given) => given === passed;
         const back = ${back};
         return [back === mine, back(passed)];`,
        { list: [1, 2] },
      );

      expect(value).toEqual([true, true]);
    });

    it.each([
      ['an entry of its iterator', 'entries.next().value'],
      ['a spread of it', '[...joined][2]'],
    ])('is the same function in the union of a global, read from %s', async (_way, back) => {
      const value = await run(
        `const passed = [1];
         const mine = (given) => given === passed;
         const joined = tags.union(new Set([mine]));
         const entries = joined.values();
         entries.next();
         entries.next();
         const back = ${back};
         return [joined.size, back === mine, back(passed)];`,
        { tags: new Set(['x', 'y']) },
      );

      expect(value).toEqual([3, true, true]);
    });

    it('keeps its place beside a method of a tool result after concat of a global', async () => {
      const value = await run(
        `const { items } = await callTool('read', {});
         const { at } = items;
         const mine = () => 3;
         const both = list.concat(at, mine);
         return [both[2] === at, both[3] === mine, both[3]()];`,
        { list: [1, 2] },
      );

      expect(value).toEqual([true, true, 3]);
    });

    it('keeps the function it holds when it is stored in a tool result', async () => {
      const value = await run(
        `const result = await callTool('read', {});
         const total = () => 3;
         const mine = {};
         mine.total = total;
         result.keep = mine;
         result.total = total;
         return [mine.total === total, result.total === total, result.keep.total()];`,
      );

      expect(value).toEqual([true, true, 3]);
    });

    it('takes part in the set operations of a global', async () => {
      const value = await run(
        `const mine = new Set(['y', 'z']);
         const result = await callTool('read', {});
         const asked = [];
         result.size = 2;
         result.has = (entry) => { asked.push(entry); return entry === 'x'; };
         result.keys = () => ['x', 'w'].values();
         return [Array.from(tags.union(mine)), Array.from(tags.intersection(mine)), tags.isSubsetOf(tags),
           Array.from(tags.difference(result)), asked, Array.from(tags.union(result))];`,
        { tags: new Set(['x', 'y']) },
      );

      expect(value).toEqual([['x', 'y', 'z'], ['y'], true, ['y'], ['x', 'y'], ['x', 'y', 'w']]);
    });

    it('is what a method of a global gives its callback', async () => {
      const value = await run(
        `const mine = { calls: 0 };
         list.map(() => mine).forEach((entry) => { entry.calls += 1; });
         return mine.calls;`,
        { list: [1, 2] },
      );

      expect(value).toBe(2);
    });
  });

  describe('a function of the host', () => {
    class Store {
      private readonly rows = ['a', 'b'];
      count(): number {
        return this.rows.length;
      }
    }

    it('can be called wherever it is in the globals', async () => {
      const bare = Object.assign(Object.create(null) as Record<string, unknown>, { read: () => 'without a prototype' });
      const globals = {
        plain: () => 'plain',
        nested: { inner: { read: () => 'nested' } },
        withMember: Object.assign(() => 'main', { read: () => 'member', list: [1, 2] }),
        store: new Store(),
        bare,
      };

      expect(
        await run(
          `const { read } = nested.inner;
           return [plain(), nested.inner.read(), read(), withMember(), withMember.read(), withMember.list.length,
             store.count(), bare.read()];`,
          globals,
        ),
      ).toEqual(['plain', 'nested', 'nested', 'main', 'member', 2, 2, 'without a prototype']);
    });

    it('can come from another realm of the host', async () => {
      const read = vm.runInNewContext(`(n) => n + 1`);
      const later = vm.runInNewContext(`async (n) => n + 2`);

      expect(await run(`return [read(1), await inner.later(1)];`, { read, inner: { later } })).toEqual([2, 3]);
    });

    it('can come from another realm of the host at any depth of an object', async () => {
      const read = vm.runInNewContext(`(n) => n + 1`);
      const config = { a: { b: { c: { read } } } };

      expect(
        await run(
          `const { c } = config.a.b;
           const copy = { ...c };
           return [config.a.b.c.read(1), c.read(2), Object.values(c)[0](3), copy.read(4)];`,
          { config },
        ),
      ).toEqual([2, 3, 4, 5]);
    });

    it('has a text, also as a method of a promise of another realm of the host', async () => {
      const job = { read: () => 1 };
      const globals = {
        job,
        start: () => Object.assign(job, { done: vm.runInNewContext('Promise.resolve(1)') }) && true,
      };

      expect(
        await run(
          `start();
           return [job.read, job.done.then, job.done.catch].map((method) => method.toString().includes('[native code]'));`,
          globals,
        ),
      ).toEqual([true, true, true]);
    });

    it('can be called on a copy of a list the host fills later', async () => {
      const services: unknown[] = [];
      const globals = { services, fill: () => services.push({ get: (n: number) => n + 1 }) && true };

      expect(
        await run(
          `fill();
           return [services.slice(0)[0].get(1), services.map((service) => service.get(2))[0], services[0].get(3)];`,
          globals,
        ),
      ).toEqual([2, 3, 4]);
    });

    it('gives a result the script can call back into and change', async () => {
      expect(await run(`const rows = read(); rows.push(3); return [rows, read()];`, { read: () => [1, 2] })).toEqual([
        [1, 2, 3],
        [1, 2],
      ]);
    });
  });

  describe('a built-in method on a value of the host', () => {
    it('is available when it only reads the value', async () => {
      const globals = {
        list: ['b', 'a', 'b'],
        table: new Map([['a', 1]]),
        tags: new Set(['x', 'y']),
        when: new Date(0),
        bytes: new Uint8Array([3, 1, 2]),
        view: new DataView(new Uint8Array([1, 2]).buffer),
      };

      expect(
        await run(
          `return [
             list.toSorted().join(), list.lastIndexOf('b'), list.at(-1), list.slice(1).length, list.with(0, 'c')[0],
             table.get('a'), table.has('b'), table.size, Array.from(table.keys()), tags.has('x'), Array.from(tags),
             when.getTime(), when.toISOString(), bytes.toSorted().join(), bytes.subarray(1).length, view.getUint8(1),
           ];`,
          globals,
        ),
      ).toEqual([
        ...['a,b,b', 2, 'b', 2, 'c'],
        ...[1, false, 1, ['a'], true, ['x', 'y']],
        ...[0, '1970-01-01T00:00:00.000Z', '1,2,3', 2, 2],
      ]);
    });

    it.each([
      ['Array', 'value.push(1)', () => [1]],
      ['Array', 'value.sort()', () => [2, 1]],
      ['Map', `value.set('a', 1)`, () => new Map([['b', 2]])],
      ['Set', `value.add('a')`, () => new Set(['b'])],
      ['Date', 'value.setTime(5)', () => new Date(0)],
      ['Uint8Array', 'value.fill(7)', () => new Uint8Array([1, 2])],
    ])('is refused on a %s when it writes to the value: %s', async (_kind, call, create) => {
      const value = create();

      expect(await run(`try { ${call}; return 'called'; } catch (error) { return 'refused'; }`, { value })).toBe(
        'refused',
      );
      expect(value).toEqual(create());
    });
  });
});

describe.each(VMS)('an object of the script that code of the host works with, in the %s', (_name, backend) => {
  /**
   * Runs `work` on `mine` in the `toLocaleString` of an element of a global list, and answers what the script has then.
   * (With a memory limit that element gets a copy, as every function in `globals` does.)
   */
  async function after(mine: string, work: (given: object) => void): Promise<unknown> {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const rows: unknown[] = [];
    const row = { toLocaleString: (given: object) => (work(given), 'text') };
    const enclave = new Enclave({
      ...backend,
      memoryLimit: 0,
      timeout: 10_000,
      globals: { rows, fill: () => rows.push(row) },
      allowFunctionsInGlobals: true,
    });
    try {
      const result = await enclave.run(
        `fill(); const mine = ${mine}; rows.toLocaleString(mine);
         return { x: String(mine.x), y: String(mine.y), length: String(mine.length), keys: Object.keys(mine) };`,
        async () => null,
      );
      if (!result.success) throw new Error(result.error?.message ?? 'script failed');
      return result.value;
    } finally {
      enclave.dispose();
      warn.mockRestore();
    }
  }

  const described = { writable: true, enumerable: true, configurable: true };
  const list = { x: 'undefined', y: 'undefined' };

  it.each<[string, string, PropertyDescriptor, PropertyDescriptor, object]>([
    ['its enumerability', 'x', { enumerable: false }, { value: 1, enumerable: false }, { x: '1', keys: [] }],
    ['its value', 'x', { value: 2 }, { value: 2 }, { x: '2', keys: ['x'] }],
    [
      'a new property that is not enumerable',
      'y',
      { value: 2, writable: true, configurable: true },
      { value: 2, enumerable: false },
      { x: '1', y: '2', keys: ['x'] },
    ],
  ])('has %s as it was defined', async (_what, property, definition, expected, script) => {
    let seen: unknown;
    const own = await after('{ x: 1 }', (given) => {
      Object.defineProperty(given, property, definition);
      seen = Object.getOwnPropertyDescriptor(given, property);
    });

    expect(seen).toEqual({ ...described, ...expected });
    expect(own).toEqual({ y: 'undefined', length: 'undefined', ...script });
  });

  it.each<[string, string, PropertyDescriptor]>([
    ['not configurable', 'x', { value: 2, configurable: false }],
    ['not writable', 'x', { value: 2, writable: false }],
    ['an accessor', 'x', { get: () => 2 }],
    ['new, without being configurable', 'y', { value: 2, writable: true }],
    ['new, without being writable', 'y', { value: 2, configurable: true }],
  ])('is as it was where the property would be %s', async (_what, property, definition) => {
    let answer: unknown;
    const own = await after('{ x: 1 }', (given) => {
      answer = Reflect.defineProperty(given, property, definition);
    });

    expect(answer).toBe(false);
    expect(own).toEqual({ x: '1', y: 'undefined', length: 'undefined', keys: ['x'] });
  });

  it.each<[string, PropertyDescriptor, object]>([
    ['its value', { value: 1 }, { ...list, length: '1', keys: ['0'] }],
    [
      'all its fields',
      { value: 1, writable: true, enumerable: false, configurable: false },
      { length: '1', keys: ['0'] },
    ],
  ])('has the length of a list, defined with %s', async (_what, definition, script) => {
    const own = await after('[1, 2]', (given) => {
      Object.defineProperty(given, 'length', definition);
    });

    expect(own).toEqual({ ...list, ...script });
  });

  it('is read and listed after code of the host tried to freeze it', async () => {
    let answers: unknown;
    const own = await after('{ x: 1 }', (given) => {
      answers = [Reflect.preventExtensions(given), Object.keys(given), Object.isExtensible(given)];
    });

    expect(answers).toEqual([false, ['x'], true]);
    expect(own).toEqual({ x: '1', y: 'undefined', length: 'undefined', keys: ['x'] });
  });
});

describe.each(VMS)('a function of another realm of the host, in the %s', (_name, backend) => {
  it('can be called when the object it is on was read as a property descriptor', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const read = vm.runInNewContext(`(n) => n + 1`);
    const enclave = new Enclave({
      ...backend,
      securityLevel: 'STANDARD',
      validate: false,
      transform: false,
      globals: { config: { inner: { read } } },
      allowFunctionsInGlobals: true,
    });
    try {
      const result = await enclave.run(
        `async function __ag_main() {
           return Reflect.getOwnPropertyDescriptor(config, 'inner').value.read(1);
         }`,
        async () => null,
      );

      expect(result.error).toBeUndefined();
      expect(result.value).toBe(2);
    } finally {
      enclave.dispose();
      warn.mockRestore();
    }
  });
});

describe.each(VMS)('an object that Object.create made, in the %s', (_name, backend) => {
  it.each([
    ['nothing', 'null'],
    ['a literal', '{ base: () => 1 }'],
    ['another such object', 'Object.create(null)'],
  ])('holds the functions a script stores on it when it inherits from %s', async (_from, prototype) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const enclave = new Enclave({ preset: 'standard', timeout: 10_000, ...backend });
    try {
      const result = await enclave.run(
        `const made = Object.create(${prototype});
         made.total = (n) => n + 1;
         made.count = 1;
         made.add = function () { this.count += this.total(1); return this.count; };
         return [made.total(1), made.add(), made.count, Object.keys(made).join()];`,
        async () => null,
      );

      expect(result.error).toBeUndefined();
      expect(result.value).toEqual([2, 3, 3, 'total,count,add']);
    } finally {
      enclave.dispose();
      warn.mockRestore();
    }
  });
});

describe.each(VMS)('a function stored on an object that a built-in made, in the %s', (_name, backend) => {
  async function run(script: string): Promise<unknown> {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const enclave = new Enclave({ preset: 'standard', timeout: 10_000, ...backend });
    try {
      const result = await enclave.run(script, async () => ({ items: [1, 2] }));
      if (!result.success) throw new Error(result.error?.message ?? 'script failed');
      return result.value;
    } finally {
      enclave.dispose();
      warn.mockRestore();
    }
  }

  it('is read back as the function that was stored', async () => {
    expect(
      await run(
        `const result = await callTool('read', {});
         const add = (n) => n + 1;
         result.add = add;
         result.items.push(add);
         const made = Object.fromEntries([['add', add]]);
         return [result.add === add, result.add(1), result.items.at(-1)(2), made.add === add, made.add(3)];`,
      ),
    ).toEqual([true, 2, 3, true, 4]);
  });

  it('is called, constructed and read like the function when the object is frozen', async () => {
    expect(
      await run(
        `const total = function (n) { return n + this.base; };
         total.label = 'sum';
         class Point { constructor(x) { this.x = x; } static of(x) { return new Point(x); } }
         const made = Object.freeze(Object.fromEntries([['total', total], ['Point', Point], ['base', 1]]));
         const point = new made.Point(3);
         return [made.total(1), made.total.label, made.total.name, point.x, point instanceof Point, made.Point.of(4).x];`,
      ),
    ).toEqual([2, 'sum', 'total', 3, true, 4]);
  });

  it('is the class itself, with its private members, when the object is frozen', async () => {
    expect(
      await run(
        `class Ticket { static #last = 0; #id = Ticket.next(); static next() { return ++this.#last; } get id() { return this.#id; } }
         const made = Object.freeze(Object.fromEntries([['Ticket', Ticket]]));
         return [made.Ticket === Ticket, made.Ticket.next(), new made.Ticket().id, new Ticket() instanceof made.Ticket];`,
      ),
    ).toEqual([true, 1, 2, true]);
  });
});

describe.each(VMS)('a function of a script that a built-in method calls, in the %s', (_name, backend) => {
  it.each(['map', 'filter', 'forEach', 'find', 'some', 'every', 'flatMap'])(
    'gets the thisArg that was passed to %s of a global',
    async (method) => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const enclave = new Enclave({ preset: 'standard', globals: { list: [1, 2] }, ...backend });
      try {
        const result = await enclave.run(
          `const totals = { sum: 0 };
           const add = function (n) { this.sum += n; return false; };
           list.map(add, totals);
           const seen = [];
           list.${method}(function () { seen.push(this === totals); return false; }, totals);
           return [totals.sum, seen[0]];`,
          async () => null,
        );

        expect(result.error).toBeUndefined();
        expect(result.value).toEqual([3, true]);
      } finally {
        enclave.dispose();
        warn.mockRestore();
      }
    },
  );
});

describe.each(VMS)('a tool call, in the %s', (_name, backend) => {
  const BRIDGES: Array<[string, CreateEnclaveOptions]> = [
    ['string', {}],
    ['direct', { toolBridge: { mode: 'direct', acknowledgeInsecureDirect: true } }],
  ];

  it.each(BRIDGES)('hands the arguments to the handler as JSON data over the %s bridge', async (_bridge, options) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const enclave = new Enclave({ preset: 'standard', ...backend, ...options });
    const received: unknown[] = [];
    try {
      const result = await enclave.run(
        `return await callTool('save', { when: new Date(0), rows: [{ id: 1 }] });`,
        async (_tool, args) => {
          received.push(args);
          return 'saved';
        },
      );

      expect(result.error).toBeUndefined();
      expect(received).toEqual([{ when: '1970-01-01T00:00:00.000Z', rows: [{ id: 1 }] }]);
    } finally {
      enclave.dispose();
      warn.mockRestore();
    }
  });

  it.each(['STRICT', 'SECURE', 'STANDARD', 'PERMISSIVE'] as const)(
    'hands a list of 1,000 rows to the handler over the direct bridge at %s',
    async (securityLevel) => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const enclave = new Enclave({
        securityLevel,
        ...backend,
        toolBridge: { mode: 'direct', acknowledgeInsecureDirect: true },
      });
      const received: unknown[] = [];
      try {
        const result = await enclave.run(
          `const rows = Array.from({ length: 1000 }, (_, id) => ({ id, name: 'row ' + id, tags: ['a', 'b'], price: 2 }));
           return await callTool('save', { rows });`,
          async (_tool, args) => {
            received.push(args);
            return 'saved';
          },
        );

        expect(result.error).toBeUndefined();
        const rows = Array.from({ length: 1000 }, (_, id) => ({ id, name: `row ${id}`, tags: ['a', 'b'], price: 2 }));
        expect(received).toEqual([{ rows }]);
      } finally {
        enclave.dispose();
        warn.mockRestore();
      }
    },
  );
});

describe.each([
  ['string', {}],
  ['direct', { toolBridge: { mode: 'direct', acknowledgeInsecureDirect: true } }],
] as Array<[string, CreateEnclaveOptions]>)(
  'the result of callTool with throwOnError: false, over the %s bridge',
  (_bridge, options) => {
    it('has the methods of an object, and data the script can read', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const enclave = new Enclave({ preset: 'standard', ...options });
      try {
        const result = await enclave.run(
          `const good = await callTool('read', {}, { throwOnError: false });
           const bad = await callTool('missing', {}, { throwOnError: false });
           return [good, bad].map((given) => [
             given.success, String(given), given.hasOwnProperty('success'), given.hasOwnProperty('data'),
             typeof given.valueOf(), given.data?.items.map((n) => n + 1).join(),
           ]);`,
          async (tool) => {
            if (tool === 'missing') throw new Error('no such tool');
            return { items: [1, 2] };
          },
        );

        expect(result.error).toBeUndefined();
        expect(result.value).toEqual([
          [true, '[object Object]', true, true, 'object', '2,3'],
          [false, '[object Object]', true, false, 'object', undefined],
        ]);
      } finally {
        enclave.dispose();
        warn.mockRestore();
      }
    });
  },
);

describe.each(VMS)('what a conversion of a value from globals throws, in the %s', (_name, backend) => {
  it.each([
    ['an Error', () => Object.assign(new Error('no label'), { rows: [1] })],
    ['another object', () => ({ message: 'no label', rows: [1] })],
  ])('reaches the script as an error with the message of %s', async (_what, create) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const label = {
      toString: () => {
        throw create();
      },
    };
    const enclave = new Enclave({ globals: { label }, allowFunctionsInGlobals: true, ...backend });
    try {
      const result = await enclave.run(
        `try { return label.toLocaleString(); } catch (error) { return [error.message, error.rows === undefined]; }`,
        async () => null,
      );

      expect(result.error).toBeUndefined();
      expect(result.value).toEqual(['no label', true]);
    } finally {
      enclave.dispose();
      warn.mockRestore();
    }
  });
});

describe.each(VMS)('an error that a getter of a global throws, in the %s', (_name, backend) => {
  it('has the name and the message of that error', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const meter = {};
    const enclave = new Enclave({ globals: { meter }, ...backend });
    // Added later: the getters that `globals` has when the enclave is made are not accepted
    Object.defineProperty(meter, 'used', {
      get: () => {
        throw Object.assign(new Error('over the quota'), { name: 'QuotaError' });
      },
      enumerable: true,
    });
    try {
      const result = await enclave.run(
        `try { return meter.used; } catch (error) { return [error.name, error.message]; }`,
        async () => null,
      );

      expect(result.error).toBeUndefined();
      expect(result.value).toEqual(['QuotaError', 'over the quota']);
    } finally {
      enclave.dispose();
      warn.mockRestore();
    }
  });
});
