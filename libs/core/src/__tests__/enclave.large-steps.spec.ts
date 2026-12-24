import { Enclave } from '../enclave';
import type { CreateEnclaveOptions } from '../types';

jest.setTimeout(60000);

const VMS: Array<[string, CreateEnclaveOptions]> = [
  ['double VM', {}],
  ['single VM', { doubleVm: { enabled: false } }],
];

/** What the host passes in */
const globals = () => ({
  rows: Array.from({ length: 50 }, (_, i) => ({ id: i, tags: [`t${i % 3}`, `u${i % 5}`] })),
  names: ['ann', 'bob', 'cleo'],
  nested: [1, [2, [3, [4]]]],
  sizes: new Float64Array([1.5, 2, 3]),
  bytes: new Uint8Array([7, 8]),
  colors: new Set(['red', 'blue']),
  title: Object('ab'),
  fixed: Object.freeze([{ id: 1 }, { id: 2 }]),
  own: Object.assign([1, [2, 3]], { concat: 'c', slice: 's', note: 'n' }),
});

/** Scripts whose answer is the one the engine gives for the same text */
const PROGRAMS: Array<[string, string]> = [
  [
    'lists spread into calls',
    `const a = [3, 9, 4]; const b = [1, 7];
     const sum = (...all) => all.reduce((s, x) => s + x, 0);
     return [Math.max(...a), Math.min(...a, ...b), sum(1, ...a, 2, ...b), sum(...[]), sum(...new Set([5, 5, 6])),
       [0].concat(...[[1], [2, 3]]), new Date(...[2020, 1, 2]).getFullYear(), String.fromCharCode(...[72, 105])];`,
  ],
  [
    'a method called with a list keeps its receiver',
    `const box = { add: (...n) => n.map((x) => x + 10) }; const list = [1, 2]; const none = null; const text = 'a';
     return [box.add(...list), box?.add?.(...list), none?.add(...list) ?? 'none', box['add'](...list, ...list),
       text.concat(...['b', 'c']), list.concat(...[[3], 4]), list.includes(...[2])];`,
  ],
  [
    'push and splice with the pages of a list',
    `const all = [];
     for (let page = 0; page < 20; page++) { all.push(...[page, page + 1, page + 2]); }
     all.splice(1, 2, ...['x', 'y', 'z']);
     return [all.length, all.slice(0, 6)];`,
  ],
  [
    'rest elements',
    `const [first, ...others] = [1, 2, 3]; const [, , ...tail] = 'texts'; const [...copy] = new Set([4, 5]);
     let head; let more; [head, ...more] = [6, 7, 8]; const [x, ...nothing] = [9];
     const { a, ...members } = { a: 1, b: 2, c: 3 };
     const f = ([p, ...q], ...r) => [p, q, r];
     return [first, others, tail, copy, head, more, x, nothing, members, f([1, 2, 3], 4, 5)];`,
  ],
  [
    'a rest element of a list with empty slots',
    `const [, ...rest] = [1, , 3]; return [rest.length, 0 in rest, rest[1]];`,
  ],
  [
    'products, powers and shifts of numbers',
    `let n = 3; n *= n; n **= 2; n <<= n % 7; n >>= 1; const o = { k: [2, 5] }; o.k[1] *= o.k[0]; o.k[0] **= o.k[1];
     return [n, o.k, 2 ** 0.5, 5 * '4', 7 << 33, -9 >> 1, [2] * [3], null * n, String(undefined * 1), (2 ** 53) * 3];`,
  ],
  [
    'BigInts',
    `const big = 12345678901234567890n; let f = 1n; for (let i = 1n; i <= 30n; i++) { f *= i; }
     let p = 3n; p **= 5n; p <<= 70n; p >>= 3n;
     return [big * big, f, p, 2n ** 200n, -7n >> 1n, 5n << -1n, 0n * big, (-2n) ** 3n].map(String);`,
  ],
  [
    'operands of two kinds',
    `const answers = [];
     for (const [a, b] of [[1n, 2], ['x', 3n], [{}, 2]]) {
       try { answers.push(String(a * b)); } catch (error) { answers.push(error.name); }
     }
     return answers;`,
  ],
  [
    'JSON',
    `const text = JSON.stringify({ list: [1, [2, 'a,b]'], { c: '[,"\\\\\\\\' }], empty: [], none: null });
     const back = JSON.parse(text); let error = '';
     try { JSON.parse('[1,'); } catch (e) { error = e.name; }
     return [back, JSON.parse('[]'), JSON.parse('5'), JSON.parse(' "t" '), error];`,
  ],
  [
    'entries of objects',
    `const prices = { pen: 2, ink: 5 };
     return [Object.entries(prices), Object.fromEntries(Object.entries(prices).map(([k, v]) => [k, v * 2])),
       Object.entries([7, 8]), Object.entries('ab'), Object.entries(5), Object.entries({})];`,
  ],
  [
    'call, apply and bind',
    `const f = (...args) => args.length; const list = { length: 2, 0: 'a', 1: 'b' };
     return [f.apply(null, [1, 2]), f.apply(null), f.apply(null, undefined), f.apply(null, list),
       Math.max.apply(null, [4, 8]), f.call(null, ...[1, 2, 3]), f.bind(null, ...[1, 2])(3), [].concat.apply([1], [[2], 3])];`,
  ],
  [
    'iterators',
    `const list = [1, 2, 3, 4]; let seen = 0;
     for (const x of list.values().filter((n) => n % 2).map((n) => n * 10)) { seen += x; }
     return [seen, [...list.values().take(2)], list.values().drop(1).toArray(), Math.max(...list.values().map((n) => -n)),
       new Set(list.values().map((n) => n % 2)).size, Array.from(list.entries().map(([i, n]) => i * n)),
       Object.fromEntries(list.values().map((n) => ['k' + n, n])), list.values().flatMap((n) => [n, n]).toArray().length,
       [...new Map([['a', 1]])], list.keys().some((k) => k > 2)];`,
  ],
  [
    'lists of the host',
    `const more = rows.concat(rows.slice(0, 2), { id: 99 }); const flat = rows.flatMap((row) => row.tags);
     return [more.length, more[50].id, more[52].id, flat.length, flat[4], nested.flat(), nested.flat(9),
       names.toSpliced(1, 1, 'x', 'y'), names.join(' & '), String(names), nested.join(), names.toLocaleString(), sizes.join('-'),
       rows.map((row) => row.id).join('').length, names.concat([['z']]).length];`,
  ],
  [
    'the items of a list of the host stay the objects they are',
    `const [first] = rows; const all = rows.concat([]);
     return [all[0] === first, all[1] === first, rows.flat()[0] === first, rows.toSpliced(1, 1)[0] === first,
       rows.flatMap((row) => [row === first]).slice(0, 2), nested.concat([])[1] === nested[1]];`,
  ],
  [
    'a frozen list of the host',
    `return [fixed.concat([{ id: 3 }]).map((item) => item.id), fixed.flatMap((item) => [item.id, 0]), fixed.flat().length,
       fixed.toSpliced(0, 1)[0].id, fixed.join('+'), String(fixed)];`,
  ],
  [
    'a list of the host with members of its own',
    `return [own.flat(), own.flatMap((x) => x), own.toSpliced(0, 1), own.join('-'), own.note, own.slice,
       Object.entries(own).length, Object.keys(own)];`,
  ],
  [
    'iterators of the host',
    `return [names.values().map((n) => n.length).toArray(), [...names.entries()], names.values().toArray().length,
       Math.max(...rows.values().map((row) => row.id)), names.keys().toArray(), [...rows.values().take(1)][0].id];`,
  ],
  [
    'sets of the host',
    `const mine = new Set(['blue', 'green']); const list = (set) => [...set].sort();
     return [list(colors.union(mine)), list(colors.symmetricDifference(mine)), list(colors.intersection(mine)),
       list(colors.union(colors)), colors.union(new Map([['pink', 1]])).size, colors.size];`,
  ],
  [
    'texts of the host',
    `return [title.repeat(3), title.padEnd(6, '-'), title.concat('c', 5), title.replaceAll('a', 'c'), title.toUpperCase(),
       bytes.toString(), String(bytes), bytes.join('+')];`,
  ],
];

/** The same for scripts that use globals of the engine by name, which the transform does not leave them */
const WIDER: Array<[string, string]> = [
  [
    'the functions of Promise that take a list',
    `const wait = async (x) => x; const fail = async (x) => { throw new Error(x); };
     const name = async (promise) => { try { return await promise; } catch (error) { return error.name; } };
     return [await Promise.all([wait(1), 2, wait(3)]), await Promise.all(new Set([wait(4), 5])), await Promise.all('ab'), await Promise.all([]),
       (await Promise.allSettled([wait(6), fail('no')])).map((s) => s.status), await Promise.any([fail('a'), wait(7)]), await Promise.race([wait(8)]),
       await Promise.all([1, 2].values().map((x) => wait(x * 2))), await name(Promise.all(5)), await name(Promise.all()), await name(Promise.any([]))];`,
  ],
  [
    'the functions of BigInt',
    `const name = (f) => { try { return String(f()); } catch (error) { return error.name; } };
     return [name(() => BigInt.asUintN(64, -1n)), name(() => BigInt.asUintN(8, 257n)), name(() => BigInt.asIntN(8, 255n)),
       name(() => BigInt.asUintN(2 ** 40, 5n)), name(() => BigInt.asUintN('16', '70000')), name(() => BigInt.asUintN(-1, 1n)),
       name(() => BigInt.asUintN(8, 1)), BigInt.asUintN.length, BigInt.asUintN.name];`,
  ],
  [
    'apply is a method like the built-in',
    `const { apply } = Math.max; return ['prototype' in apply, apply.length, apply.name, Math.max.apply(Math, [1, 5])];`,
  ],
];

/** What the runtime calls its own functions, without their prefixes */
const RUNTIME_NAMES = (
  'array arrayStart spread set slot args argList restOf times power shiftLeft shiftRight concat template forOf ' +
  'doWhile tick guardKey'
).split(' ');

describe('large steps', () => {
  describe.each(VMS)('%s', (_vm, vm) => {
    const run = async (code: string, options: CreateEnclaveOptions = {}) => {
      const enclave = new Enclave({ ...vm, ...options, globals: globals(), timeout: 20000 });
      try {
        return await enclave.run(code);
      } finally {
        enclave.dispose();
      }
    };

    it.each(PROGRAMS)('%s', async (_name, code) => {
      const given = globals();
      const expected: unknown = new Function(...Object.keys(given), code)(...Object.values(given));

      const result = await run(code);

      expect(result.error?.message).toBeUndefined();
      expect(JSON.stringify(result.value)).toBe(JSON.stringify(expected));
    });

    it.each(WIDER)('%s, without the transform', async (_name, code) => {
      const engine = (await new Function(`return (async () => { ${code} })();`)()) as unknown;

      const result = await run(`async function __ag_main() { ${code} }`, { preset: 'permissive', transform: false });

      expect(result.error?.message).toBeUndefined();
      expect(JSON.stringify(result.value)).toBe(JSON.stringify(engine));
    });

    it.each([{}, { preset: 'permissive' as const }])(
      'globals named like a function of the runtime, %j',
      async (preset) => {
        const named = Object.fromEntries(RUNTIME_NAMES.map((name) => [name, { is: name }]));
        const enclave = new Enclave({ ...vm, ...preset, globals: named, timeout: 20000 });
        const result = await enclave.run(
          `const f = (...all) => all.length; const list = [1, 2]; const [first, ...rest] = list; let text = 'a'; text += 'b';
         for (const x of [0, 1]) { list[x + 2] = x; }
         return { names: [${RUNTIME_NAMES.map((name) => `${name}.is`).join(', ')}], made: [f(...list, 1), first, rest, text, list, [...list], 2n ** 3n === 8n] };`,
        );
        enclave.dispose();

        expect(result.error?.message).toBeUndefined();
        expect(result.value).toEqual({
          names: RUNTIME_NAMES,
          made: [5, 1, [2], 'ab', [1, 2, 0, 1], [1, 2, 0, 1], true],
        });
      },
    );

    it('a call takes a list of 8,000 items at a limit of 96 KB', async () => {
      const result = await run(
        'const list = Array.from({ length: 8000 }, (_, i) => i); return [Math.max(...list), JSON.parse(JSON.stringify(list.slice(0, 2000))).length];',
        { memoryLimit: 96 * 1024 },
      );

      expect(result.error?.message).toBeUndefined();
      expect(result.value).toEqual([7999, 2000]);
    });

    it.each<[string, string, unknown, number]>([
      ['a text with empty lists', `return JSON.parse('[[], [ ], [], [], [], []]');`, [[], [], [], [], [], []], 64],
      ['the entries of a text', `return Object.entries(title.concat('c')).length;`, 3, 96],
      [
        'a set of the host joined with itself',
        `return [colors.union(colors).size, colors.symmetricDifference(colors).size];`,
        [2, 0],
        16,
      ],
    ])('what fits is made: %s', async (_name, code, expected, memoryLimit) => {
      const result = await run(code, { memoryLimit });

      expect(result.error?.message).toBeUndefined();
      expect(result.value).toEqual(expected);
    });

    it('an object is asked once for the key an assignment has', async () => {
      const result = await run(
        `const o = { a: 2n, b: 7 }; let asked = 0; const key = { toString: () => (asked++ ? 'b' : 'a') };
         o[key] *= 3n; return [String(o.a), o.b, asked];`,
      );

      expect(result.error?.message).toBeUndefined();
      expect(result.value).toEqual(['6', 7, 1]);
    });

    it('a String object of the host is asked for its text, and an item of a list of the host is read once', async () => {
      let reads = 0;
      const list: unknown[] = [0];
      const enclave = new Enclave({
        ...vm,
        globals: {
          label: Object.assign(Object('ab'), { toString: () => 'xyz' }),
          list,
          begin: () => {
            Object.defineProperty(list, 0, { get: () => ({ id: ++reads }), enumerable: true, configurable: true });
          },
        },
        allowFunctionsInGlobals: true,
        timeout: 20000,
      });
      const result = await enclave.run(
        `begin(); return [label.concat('!'), label.repeat(2), label.padEnd(5, '-'), list.concat([])[0].id, list.flat()[0].id];`,
      );
      enclave.dispose();

      expect(result.error?.message).toBeUndefined();
      expect(result.value).toEqual(['xyz!', 'xyzxyz', 'xyz--', 1, 2]);
    });

    it('a set of the host whose class counts its lookups is joined with itself', async () => {
      class Counted extends Set<number> {
        lookups = 0;
        override has(value: number): boolean {
          this.lookups++;
          return super.has(value);
        }
      }
      const counted = new Counted(Array.from({ length: 5000 }, (_, i) => i));
      const holder: Record<string, unknown> = { counted: null };
      const enclave = new Enclave({ ...vm, memoryLimit: 64 * 1024, globals: { holder }, timeout: 20000 });
      holder['counted'] = counted;
      const result = await enclave.run(
        'const { counted } = holder; return [counted.union(counted).size, counted.symmetricDifference(counted).size];',
      );
      enclave.dispose();

      expect(result.error?.message).toBeUndefined();
      expect(result.value).toEqual([5000, 0]);
      expect(counted.lookups).toBe(0);
    });

    it('a text of a list reads each item once, and a list behind a proxy is what the proxy answers', async () => {
      let reads = 0;
      const holder: Record<string, unknown> = { list: null, front: null };
      const enclave = new Enclave({ ...vm, globals: { holder }, timeout: 20000 });
      holder['list'] = Object.defineProperty([{ id: 1 }, 0, 'x'], 1, { get: () => ++reads, enumerable: true });
      holder['front'] = new Proxy(['a', 'b'], {
        get: (list, key, receiver) => (key === '0' ? 'first' : Reflect.get(list, key, receiver)),
      });
      const result = await enclave.run(
        `const { list, front } = holder;
         return [list.join('-'), String(list), front.join(), front.concat(['c']), front.flat(), front.toSpliced(1, 1)];`,
      );
      enclave.dispose();

      expect(result.error?.message).toBeUndefined();
      expect(result.value).toEqual([
        '[object Object]-1-x',
        '[object Object],2,x',
        'first,b',
        ['first', 'b', 'c'],
        ['first', 'b'],
        ['first'],
      ]);
    });

    it('frozen data gives the same answers as other data', async () => {
      const freeze = <T>(value: T): T => {
        if (typeof value === 'object' && value !== null) Object.values(value).forEach(freeze);
        return Object.freeze(value);
      };
      const make = () => [
        [{ id: 1 }, [{ id: 2 }, [3, 4]]],
        [5, 6],
      ];
      const code = `const ids = (list) => list.map((x) => (Array.isArray(x) ? x.length : (x.id ?? x)));
        const [first, ...others] = numbers; const count = (...all) => all.length;
        return [ids(rows.flat()), ids(rows.flat(2)), ids(rows.flat(Infinity)), rows.flat(0).length,
          rows.flat()[1] === rows.flat()[1], [...numbers].length, count(0, ...numbers), others.length,
          Math.max(...numbers), [...numbers, 9], numbers.concat(numbers).length, String(numbers)];`;

      const answers: unknown[] = [];
      for (const globals of [
        { rows: make(), numbers: [3, 1] },
        { rows: freeze(make()), numbers: freeze([3, 1]) },
      ]) {
        const enclave = new Enclave({ ...vm, globals, timeout: 20000 });
        const result = await enclave.run(code);
        enclave.dispose();
        expect(result.error?.message).toBeUndefined();
        answers.push(result.value);
      }

      const expected = [[1, 2, 5, 6], [1, 2, 2, 5, 6], [1, 2, 3, 4, 5, 6], 2, true, 2, 3, 1, 3, [3, 1, 9], 4, '3,1'];
      expect(answers).toEqual([expected, expected]);
    });

    it.each([0, 1 << 20])(
      'counts each call of a function of the host, with a memoryLimit of %d',
      async (memoryLimit) => {
        const fn = jest.fn(() => 1);
        const enclave = new Enclave({
          ...vm,
          memoryLimit,
          preset: 'permissive',
          allowFunctionsInGlobals: true,
          maxGlobalFunctionCalls: 3,
          globals: { fn },
        });
        try {
          const result = await enclave.run(
            'fn(1); fn.call(null, 1); fn.apply(null, [1]); fn.apply(null, [1]); return 1;',
          );
          expect(result.success).toBe(false);
          expect(fn).toHaveBeenCalledTimes(3);
        } finally {
          enclave.dispose();
        }
      },
    );

    it.each([0, 1 << 20])(
      'apply without a list calls with no arguments, with a memoryLimit of %d',
      async (memoryLimit) => {
        const count = (...all: unknown[]) => all.length;
        const enclave = new Enclave({ ...vm, memoryLimit, allowFunctionsInGlobals: true, globals: { count } });
        try {
          const result = await enclave.run(
            'const own = (...all) => all.length; return [count.apply(null), count.apply(null, null), own.apply(null), Math.max.apply(Math), count.apply(null, [1, 2])];',
          );
          expect(result.error?.message).toBeUndefined();
          expect(result.value).toEqual([0, 0, 0, -Infinity, 2]);
        } finally {
          enclave.dispose();
        }
      },
    );

    it('a text spread into a call gives an item for each character', async () => {
      const result = await run(`return ((...all) => all.length)(...'\\u{1F600}'.repeat(4000));`, {
        memoryLimit: 1 << 16,
      });

      expect(result.error?.message).toBeUndefined();
      expect(result.value).toBe(4000);
    });

    it('without a memory limit the answers are the same', async () => {
      const result = await run(
        'const list = [4, 2]; const [a, ...b] = list; return [Math.max(...list, 9), a, b, 3n ** 4n === 81n];',
        { memoryLimit: 0 },
      );

      expect(result.value).toEqual([9, 4, [2], true]);
    });
  });

  it('globals named like a function of the runtime, in a worker', async () => {
    const enclave = new Enclave({
      adapter: 'worker_threads',
      workerPoolConfig: { minWorkers: 1, maxWorkers: 1 },
      globals: { set: { is: 'set' }, args: { is: 'args' }, concat: { is: 'concat' } },
      timeout: 20000,
    });
    try {
      const result = await enclave.run(
        `const f = (...all) => all.length; return [set.is, args.is, concat.is, f(...[1, 2], 3)];`,
      );
      expect(result.error?.message).toBeUndefined();
      expect(result.value).toEqual(['set', 'args', 'concat', 3]);
    } finally {
      enclave.dispose();
    }
  });
});
