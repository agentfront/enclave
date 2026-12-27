import * as acorn from 'acorn';
import { generate } from 'astring';
import { runInNewContext } from 'node:vm';
import { injectDeadlineChecks, realmTickSource, REALM_TICK_FN, type RealmDeadlineChecks } from '../deadline-guard';
import { sizeOfBuiltinResult } from '../global-function-gate';
import { HANDED_OVER_FACTOR, handedOverLimit, PRICES } from '../handed-over';
import { measureHandedOver, namesBigInts, type Shape } from '../handed-over.transform';
import { MemoryLimitError, MemoryTracker } from '../memory-tracker';
import { LONG_TEXT, REST_SOURCE_FN } from '../realm-memory';

const parse = (source: string): acorn.Node => acorn.parse(source, { ecmaVersion: 'latest' });
/** A name that is long enough to be counted in the text of an error */
const LONG = 'n'.repeat(LONG_TEXT + 1);
const text = (ast: acorn.Node): string => generate(ast).replace(/\s+/g, ' ').trim();

describe('the limit of the second memory total', () => {
  it('is a multiple of the memory limit, and 4 MB at least', () => {
    expect(handedOverLimit(1024 * 1024)).toBe(HANDED_OVER_FACTOR * 1024 * 1024);
    expect(handedOverLimit(1000)).toBe(4 * 1024 * 1024);
  });

  it('has a refusal of its own, with the bytes of the first total', () => {
    const tracker = new MemoryTracker({ memoryLimit: 1024 * 1024 });
    tracker.start();
    tracker.track(2048);

    expect(() => tracker.refuseHandedOver()).toThrow(
      new MemoryLimitError(
        `Memory limit exceeded: the values the script made, copies included, come to more than ${HANDED_OVER_FACTOR}.00MB, the most with a limit of 1.00MB`,
        2048,
        1024 * 1024,
      ),
    );
    expect(tracker.hasExceededLimit()).toBe(true);
    expect(tracker.getRefusal()).toMatchObject({ usedBytes: 2048, limitBytes: 1024 * 1024 });
  });

  it('ends a run at the refusal, whatever the script does or waits for', async () => {
    const tracker = new MemoryTracker({ memoryLimit: 1024 * 1024 });
    const order: string[] = [];
    const script = async () => {
      try {
        tracker.refuseHandedOver();
      } catch {
        order.push('caught');
      }
      return new Promise<string>(() => undefined);
    };

    tracker.start();
    await expect(tracker.untilHandedOver(script, () => order.push('ended'))).rejects.toThrow(MemoryLimitError);
    expect(order).toEqual(['ended', 'caught']);

    tracker.start();
    await expect(
      tracker.untilHandedOver(
        async () => 'answer',
        () => order.push('ended'),
      ),
    ).resolves.toBe('answer');
    const failure = new Error('mine');
    await expect(
      tracker.untilHandedOver(
        () => Promise.reject(failure),
        () => undefined,
      ),
    ).rejects.toBe(failure);
    expect(order).toHaveLength(2);
  });

  it('is not recorded at a full stack, where nobody could be told, but where there is room again', async () => {
    const tracker = new MemoryTracker({ memoryLimit: 1024 * 1024 });
    const refusals: unknown[] = [];
    let ended = 0;
    const dive = (): void => {
      try {
        dive();
      } catch {
        // The stack is full
      }
      try {
        tracker.refuseHandedOver();
      } catch (refusal) {
        refusals.push(refusal);
      }
    };

    tracker.start();
    const run = tracker.untilHandedOver(
      () => {
        dive();
        return new Promise<string>(() => undefined);
      },
      () => ended++,
    );
    // (With the refusal lost the run would not end)
    expect(ended).toBe(1);
    await expect(run).rejects.toThrow(MemoryLimitError);
    expect(refusals.at(0)).toBeInstanceOf(RangeError);
    expect(refusals.at(-1)).toBeInstanceOf(MemoryLimitError);
    expect(tracker.getHandedOverRefusal()).toBe(refusals.find((refusal) => refusal instanceof MemoryLimitError));
  });

  it('is asked about by the host as well, which hears of it only where it could not be recorded', () => {
    const tracker = new MemoryTracker({ memoryLimit: 1024 * 1024 });
    tracker.start();
    tracker.askHandedOver();
    expect(tracker.getHandedOverRefusal()).toBeUndefined();

    tracker.onAsk(() => tracker.refuseHandedOver());
    tracker.askHandedOver();
    expect(tracker.getHandedOverRefusal()).toBeInstanceOf(MemoryLimitError);

    tracker.start();
    tracker.onAsk(() => {
      throw new RangeError('no room');
    });
    expect(() => tracker.askHandedOver()).toThrow(new RangeError('no room'));
  });
});

describe('the costs of a deadline check', () => {
  const { object, member, list, made, promise, other, newMember, generator, variable, instance } = PRICES;
  const injected = (source: string): string => {
    const ast = parse(source);
    injectDeadlineChecks(ast, parse, true);
    return text(ast);
  };
  const costs = (source: string): string =>
    injected(source).replace(/^const __ag_tick = .*?; (const __ag_costs = .*? }; )?/, '');

  it.each(['x = class { a = {}; };', 'const k = g; x = class { [k] = () => 1; };'])(
    'declares the counter also where nothing but a field has a cost: %s',
    (source) => {
      expect(injected(source)).toMatch(/^const __ag_tick = .*?; const __ag_costs = /);
    },
  );

  it.each<[what: string, source: string, expected: string]>([
    [
      'an object, by its members',
      'f = () => { return { a: 1, b: [] }; };',
      `f = () => { __ag_tick(${object + 2 * member + list}); return { a: 1, b: [] }; };`,
    ],
    [
      'constructors that are called without new, and a prototype of its own',
      'f = () => { return [Date(), Object(1), { __proto__: a }]; };',
      `f = () => { __ag_tick(${list + 2 * other + object + made}); return [Date(), Object(1), { __proto__: a }]; };`,
    ],
    ['nothing', 'f = (x) => { return x + 1; };', 'f = x => { __ag_tick(); return x + 1; };'],
    [
      'a function, not what it makes when it is called',
      'f = () => () => [];',
      `f = () => { __ag_tick(${PRICES.function}); return () => { __ag_tick(${list}); return []; }; };`,
    ],
    [
      'a branch pays for itself',
      'f = (x) => { if (x) { return [x]; } return x ? {} : 0; };',
      `f = x => { __ag_tick(); if (x) { __ag_costs.spent += ${list}; return [x]; } return x ? (__ag_costs.spent += ${object + 4 * member}, {}) : 0; };`,
    ],
    [
      'the right side of a logical operator',
      'f = (x) => { x.list ??= []; return x && [x]; };',
      `f = x => { __ag_tick(); x.list ??= (__ag_costs.spent += ${list}, []); return x && (__ag_costs.spent += ${list}, [x]); };`,
    ],
    [
      'what follows a way out',
      'for (;;) { if (x) continue; y = []; }',
      `for (; ; ) { __ag_tick(); if (x) continue; __ag_costs.spent += ${list}; y = []; }`,
    ],
    [
      'what a loop makes once belongs to what is around it',
      'f = () => { for (const x of [1]) { y = [x]; } };',
      `f = () => { __ag_tick(${list}); for (const x of [1]) { __ag_tick(${list}); y = [x]; } };`,
    ],
    [
      'the list of the arguments',
      'function f(...all) { return arguments; }',
      `function f(...all) { __ag_tick(${object + 2 * list} + 8 * all.length + 8 * arguments.length); return arguments; }`,
    ],
    ['the start of an async function', 'f = async () => 1;', `f = async () => { __ag_tick(${promise}); return 1; };`],
    [
      'the variables of an async function, which are kept while it waits',
      'f = async (a) => { const [b] = a; };',
      `f = async a => { __ag_tick(${promise + 2 * variable}); const [b] = a; };`,
    ],
    [
      'the variables a function inside reads',
      'f = (a, b) => () => a;',
      `f = (a, b) => { __ag_tick(${PRICES.function + variable}); return () => { __ag_tick(); return a; }; };`,
    ],
    [
      'an object of a class of the program, and of another',
      'class A {} f = (B) => [new A(), new B()];',
      `class A {} f = B => { __ag_tick(${list + instance + made}); return [new A(), new B()]; };`,
    ],
    [
      'a key that is computed',
      'f = (k) => { return { [k]: 1 }; };',
      `f = k => { __ag_tick(${object + newMember}); return { [k]: 1 }; };`,
    ],
    [
      'a field of a class, with the name its function has',
      'x = class { a = () => 1; static b = 2; };',
      `x = class { a = (__ag_costs.spent += ${PRICES.function}, ({ a: () => { __ag_tick(); return 1; } }).a); static b = 2; };`,
    ],
    [
      'the fields of a class with many, before the first',
      'class A { a; b; c; d; e; f; }',
      `class A { a = (__ag_costs.spent += ${2 * member}, void 0); b; c; d; e; f; }`,
    ],
    [
      'a field whose function gets its name from a computed key, by the next field',
      'x = class { [k] = () => 1; [l] = 2; };',
      `x = class { [k] = () => { __ag_tick(); return 1; }; [l] = (__ag_costs.spent += ${PRICES.function}, 2); };`,
    ],
    [
      'the same, with no other field: by the constructor',
      'x = class { [k] = () => 1; constructor() { g(); } };',
      `x = class { [k] = () => { __ag_tick(); return 1; }; constructor() { __ag_costs.spent += ${PRICES.function}; __ag_tick(); g(); } };`,
    ],
    [
      'the same, with no constructor either: by the one the class has without it',
      'x = class { [k] = () => 1; };',
      `x = class { [k] = () => { __ag_tick(); return 1; }; constructor() { __ag_costs.spent += ${PRICES.function}; } };`,
    ],
    [
      'the same, in a class that extends another one',
      'x = class extends g { [k] = () => 1; };',
      `x = class extends g { [k] = () => { __ag_tick(); return 1; }; constructor() { __ag_costs.spent += ${PRICES.function}; super(...__ag_costs.passedOn(arguments)); } };`,
    ],
    [
      'a field whose class gets its name from a computed key, in that class',
      'x = class { [k] = class { [l]() {} }; };',
      `x = class { [k] = class { [(__ag_tick(), (__ag_costs.spent += ${PRICES.class + PRICES.function}, l))]() { __ag_tick(); } }; };`,
    ],
    [
      'a function in a field named `__proto__`, with that name',
      'x = class { __proto__ = () => 1; };',
      `x = class { __proto__ = (__ag_costs.spent += ${PRICES.function}, ({ ['__proto__']: () => { __ag_tick(); return 1; } })['__proto__']); };`,
    ],
    [
      'the default of a parameter, with the name its function has',
      'f = (a = () => 1, b = class {}) => 1;',
      `f = (a = () => { __ag_tick(); return 1; }, b = (__ag_tick(), ({ b: class {} }).b)) => { __ag_tick(${PRICES.function + PRICES.class}); return 1; };`,
    ],
    [
      'an error that is caught',
      'f = () => { try { g(); } catch { h(); } };',
      `f = () => { __ag_tick(); try { g(); } catch { __ag_costs.spent += ${made}; h(); } };`,
    ],
  ])('%s', (_what, source, expected) => {
    expect(costs(source)).toBe(expected);
    expect(generator).toBeGreaterThan(made);
  });

  it('leave functions and classes the names they have from the fields of a class', () => {
    const source = `const k = 'computed'; let read = 0;
      class A { a = () => 1; 'b c' = function () {}; #d = class {}; ['e'] = () => 1; [k] = class {}; [(read++, 'f')] = function named() {}; g = 1; d() { return this.#d.name; } }
      class B extends A { [(read++, k)] = async () => 1; }
      const names = (held) => Object.keys(held).map((key) => [key, held[key].name]);
      [names(new A()), new A().d(), names(new B()), names(new B()), read];`;
    const ast = parse(source);
    injectDeadlineChecks(ast, parse, true);

    const names = (program: string): string => JSON.stringify(runInNewContext(program));
    expect(names(generate(ast))).toBe(names(source));
    expect(names(source)).toContain('["computed","computed"]');
  });

  it.each([
    ['a function', ['() => 1', 'async () => 1', 'function () {}', 'function own() {}']],
    ['a class', ['class {}', 'class extends Array {}', 'class { x = {}; static y = {}; }', 'class Own {}']],
    [
      'a class with a static member `name`',
      [
        'class { static name() {} }',
        "class { static 'name'() {} }",
        "class { static ['name']() {} }",
        'class { static [k]() {} }',
        "class { static get name() { return 'own'; } }",
        'class { static set name(value) {} }',
        "class { static name = 'own'; }",
        'class Own { static name() {} }',
      ],
    ],
    [
      'a class that reads its name, or changes it',
      [
        'class { static n = this.name; }',
        'class { static { this.n = this.name; } }',
        "class { static { Object.defineProperty(this, 'name', { value: 'own' }); } }",
        'class { static { delete this.name; } }',
      ],
    ],
    ['anything else', ['5', '{ b: 2 }', 'null']],
  ])('leave %s what it is where the field or the parameter is named `__proto__`', (_what, values) => {
    const places = values.flatMap((value) => [
      `held(new (class { a; b; c; d; e; __proto__ = ${value}; })())`,
      `held(new (class { __proto__ = ${value}; })())`,
      `held(new (class { '__proto__' = ${value}; b = {}; })())`,
      `seen(((__proto__ = ${value}) => __proto__)())`,
      `seen((({ a: [__proto__ = ${value}] = [] }) => __proto__)({}))`,
    ]);
    const source = `const k = ['na', 'me'].join('');
      const seen = (value) => { if (typeof value !== 'function') return value; const { value: name, get, set } = Object.getOwnPropertyDescriptor(value, 'name') ?? {};
        return [typeof name === 'function' ? 'method' : name, typeof get, typeof set, value.n, Reflect.ownKeys(value)]; };
      const held = (object) => [Object.getPrototypeOf(object) === Object.prototype, Object.keys(object), seen(object['__proto__'])];
      [${places.join(', ')}];`;

    for (const withCosts of [true, false]) {
      const ast = parse(source);
      injectDeadlineChecks(ast, parse, withCosts);
      expect(JSON.stringify(runInNewContext(generate(ast)))).toBe(JSON.stringify(runInNewContext(source)));
    }
  });

  it('stand in front of what a class evaluates first that is the default of a parameter `__proto__`', () => {
    const inClass = (written: string): string =>
      /__proto__ = (class.*)\) => \{/.exec(injected(`f = (__proto__ = ${written}) => 1;`))?.[1] ?? '';
    expect(inClass('class extends g() { static [k()] = 1; }')).toBe(
      'class extends (__ag_tick(), g()) { static [k()] = 1; }',
    );
    expect(inClass('class { a = 1; [k()]() {} static [l()] = 1; }')).toMatch(
      /^class \{ a = 1; \[\(__ag_tick\(\), k\(\)\)\]\(\) .* static \[l\(\)\] = 1; \}$/,
    );
    expect(inClass('class { a = 1; static { g(); } }')).toBe(
      'class { static { __ag_tick(); } a = 1; static { g(); } }',
    );
    const source = `const log = []; const seen = (value) => (log.push(String(value)), value);
      const f = (a = seen(1), __proto__ = class extends seen(Object) { static [seen('key')] = seen('static'); static { seen('block'); } }, b = seen(2)) => __proto__.name;
      [f(), f.length, log.join()];`;
    const ast = parse(source);
    injectDeadlineChecks(ast, parse, true);
    expect(JSON.stringify(runInNewContext(generate(ast)))).toBe(JSON.stringify(runInNewContext(source)));
  });

  it('are left out without a memory limit', () => {
    const ast = parse('f = () => [];');
    injectDeadlineChecks(ast, parse);
    expect(text(ast)).toContain('f = () => { __ag_tick(); return []; };');
  });

  type Tick = (cost?: number, refusal?: unknown) => void;
  const started = () => {
    const context: Record<string, unknown> = {};
    const { payTo, payNoted, end } = runInNewContext(realmTickSource(0), context) as RealmDeadlineChecks;
    const forProgram = context['__safe_costs'] as () => { spent: number };
    return { payTo, payNoted, end, tick: context[REALM_TICK_FN] as Tick, costs: forProgram(), forProgram };
  };

  it('are noted in one place, which only the program gets: it asks first', () => {
    const { costs, forProgram } = started();

    expect(costs).toEqual({ spent: 0, passedOn: expect.any(Function) });
    expect(forProgram()).toBeUndefined();
    expect(injected('f = () => [];')).toContain(
      "const __ag_costs = typeof __safe_costs === 'function' ? __safe_costs() : { spent: 0, passedOn: list => list };",
    );
  });

  it('are numbers, and nothing that is made one', () => {
    const { payTo, tick, costs } = started();
    const handed: number[] = [];
    payTo((bytes) => void handed.push(bytes));
    const odd: unknown[] = ['5000', '0x1', true, [5000], { valueOf: () => 5000 }, NaN, -5000];

    for (const cost of odd) tick(cost as number);
    expect(costs.spent).toBe(0);
    tick(5000);
    expect(handed).toEqual([5000]);
  });

  it('are handed on in batches, and refuse for good once the sum is refused', () => {
    const { payTo, tick } = started();
    const handed: number[] = [];
    let refuses = false;
    payTo((bytes) => {
      handed.push(bytes);
      if (refuses) tick(Infinity, 'refused');
    });

    tick();
    for (let i = 0; i < 10; i++) tick(1000);
    expect(handed).toEqual([5000, 5000]);

    refuses = true;
    for (let i = 0; i < 4; i++) tick(1000);
    expect(() => tick(1000)).toThrow('refused');
    expect(() => tick(1)).toThrow('refused');
    expect(() => tick()).toThrow('refused');
    expect(handed.slice(0, 3)).toEqual([5000, 5000, 5000]);
  });

  it('are paid by the next check where a branch noted them', () => {
    const { payTo, tick, costs } = started();
    const handed: number[] = [];
    payTo((bytes) => void handed.push(bytes));

    costs.spent += 5000;
    expect(handed).toEqual([]);
    tick();
    expect(handed).toEqual([5000]);
    tick(-1e15);
    tick(4096);
    expect(handed).toEqual([5000, 4096]);
  });

  it('are paid where the host asks, however few they are, and also once the script is over', () => {
    const { payTo, payNoted, end, tick, costs } = started();
    const handed: number[] = [];
    payTo((bytes) => void handed.push(bytes));

    tick(100);
    costs.spent += 50;
    payNoted();
    expect(handed).toEqual([150]);
    end();
    costs.spent += 70;
    payNoted();
    payNoted();
    expect(handed).toEqual([150, 70, 0]);
  });

  it('stay to be paid where the accounting could not be asked, which refuses nothing', () => {
    const { payTo, tick } = started();
    const handed: number[] = [];
    let full = true;
    payTo((bytes) => {
      if (full) throw new RangeError('Maximum call stack size exceeded');
      handed.push(bytes);
    });

    expect(() => tick(5000)).toThrow(RangeError);
    full = false;
    tick();
    tick();
    expect(handed).toEqual([5000]);
  });
});

describe('what a built-in of the host answered with', () => {
  it.each<[what: string, made: unknown, bytes: number]>([
    ['a list', [1, 2, 3], PRICES.list + 24],
    ['a text', 'four', PRICES.text + 8],
    ['a Set', new Set([1, 2]), PRICES.made + 32],
    ['a typed array', new Uint16Array(50), PRICES.other + 100],
    ['a buffer', new ArrayBuffer(100), PRICES.other + 100],
    ['an iterator', [1].values(), PRICES.other],
    ['a number', 5, 0],
  ])('is measured by its size: %s', (_what, made, bytes) => {
    expect(sizeOfBuiltinResult([].map, made)).toBe(bytes);
  });

  it('is measured without a call of its code', () => {
    const log: string[] = [];
    const own = {
      get byteLength() {
        log.push('byteLength');
        return 1e9;
      },
    };
    const silent = new Proxy({}, { get: (_target, key) => log.push(String(key)) });
    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    const throwing = new Proxy([], {
      get: () => {
        throw new Error('not for the runtime');
      },
    });

    const wrong = new Proxy([], { get: () => 5n });

    for (const made of [own, silent, revoked, throwing, wrong]) {
      expect(sizeOfBuiltinResult([].map, made)).toBe(PRICES.other);
    }
    expect(log).toEqual([]);
  });
});

describe('what the syntax of a program copies', () => {
  const measured = (source: string, calls = false): string => {
    const ast = parse(source);
    measureHandedOver(ast, { bigInts: namesBigInts(ast), calls });
    return text(ast);
  };
  /** How an error that leaves is measured, from a part of that number on */
  const leaves = (n: number): string =>
    `catch (__ag_part${n}) { try { __ag_caught(__ag_part${n}); } catch (__ag_part${n + 1}) { __ag_part${n} = __ag_part${n + 1}; } throw __ag_part${n}; }`;
  const names = (...used: string[]): string => {
    const runtime = (name: string): string =>
      name === '__ag_rest' ? REST_SOURCE_FN : name.replace('__ag_', '__safe_');
    return `const ${used.map((name) => `${name} = ${runtime(name)}`).join(', ')}; `;
  };

  const shape = (of: Shape): string => JSON.stringify(JSON.stringify(of));
  const items: Shape = { list: true, rest: true, parts: [] };
  const members: Shape = { list: false, rest: false, parts: [] };

  it.each<[what: string, source: string, expected: string]>([
    ['nothing', 'const { a, b: [c] } = x; f({ a, c }, [...d]);', 'const {a, b: [c]} = x; f({ a, c }, [...d]);'],
    ['the members of an object', 'y = { ...x, a: 1 };', `${names('__ag_members')}y = { ...__ag_members(x), a: 1 };`],
    [
      'the members that are left',
      'const { a, ...b } = x;',
      `${names('__ag_membersOf')}const {a, ...b} = __ag_membersOf(x);`,
    ],
    [
      'a pattern in a pattern, by the shape of the whole',
      'const { a: [b, ...c], d = b } = x;',
      `${names('__ag_from')}const {a: [b, ...c], d = b} = __ag_from(x, ${shape({ ...members, parts: [items] })});`,
    ],
    [
      'the default of a pattern in a pattern',
      'let [a, { b, ...c } = {}, , d = 1, e] = x;',
      `${names('__ag_membersOf', '__ag_from')}let [a, {b, ...c} = __ag_membersOf({}), , d = 1, e] = __ag_from(x, ${shape({ list: true, rest: false, parts: [null, { ...members, rest: true, orElse: true }] })});`,
    ],
    [
      'a pattern for the items that are left',
      'const [a, ...[b, ...c]] = x;',
      `${names('__ag_rested', '__ag_noted', '__ag_parts', '__ag_none', '__ag_rest')}const [a, ...{[__ag_noted()]: {}, [__ag_none()]: {[__ag_rested(${shape(items)})]: [b, ...c]} = __ag_parts()}] = __ag_rest(x);`,
    ],
    [
      'the items that are left, in a parameter',
      'f = ([a, ...b], c) => b;',
      `${names('__ag_given', '__ag_values', '__ag_counted')}f = (__ag_part0, __ag_part1, ...{length: __ag_part2, [__ag_counted(__ag_part2)]: {[__ag_given(__ag_part0, ${shape(items)})]: [a, ...b], [__ag_given(__ag_part1)]: c} = __ag_values()}) => b;`,
    ],
    [
      'a parameter with a default, beside a rest parameter',
      'f = ({ a, ...b } = {}, ...c) => b;',
      `${names('__ag_membersOf', '__ag_given', '__ag_noted', '__ag_parts', '__ag_none')}f = (__ag_part0 = void 0, ...{[__ag_noted()]: {}, [__ag_none()]: {[__ag_given(__ag_part0, ${shape({ ...members, rest: true, orElse: true })})]: {a, ...b} = __ag_membersOf({}), list: c} = __ag_parts()}) => b;`,
    ],
    [
      'a setter, which has one parameter',
      'x = { set a([b, ...c]) { this.b = c; } };',
      `${names('__ag_given', '__ag_values', '__ag_counted')}x = { set a(__ag_part2) { ((__ag_part0, ...{length: __ag_part1, [__ag_counted(__ag_part1)]: {[__ag_given(__ag_part0, ${shape(items)})]: [b, ...c]} = __ag_values()}) => { this.b = c; })(__ag_part2); } };`,
    ],
    [
      'patterns in the head of a loop and in a catch',
      'for (const { ...a } of x) f(a); try { g(); } catch ([...b]) {}',
      `${names('__ag_membersOf', '__ag_rest', '__ag_caught')}for (const __ag_part0 of x) { const {...a} = __ag_membersOf(__ag_part0); f(a); } try { g(); } catch (__ag_part1) { try { __ag_caught(__ag_part1); } catch (__ag_part2) { __ag_part1 = __ag_part2; } let [...b] = __ag_rest(__ag_part1); {} }`,
    ],
    [
      'what a loop goes over, which cannot read the names of its head',
      'for (const [...a] of a) f(a);',
      `${names('__ag_rest')}for (const __ag_part0 of (() => { return a; let a; })()) { const [...a] = __ag_rest(__ag_part0); f(a); }`,
    ],
    [
      'the same in a loop that declares nothing',
      'for ({ ...a.b } of x) f(a);',
      `${names('__ag_membersOf')}for (const __ag_part0 of x) { ({...a.b} = __ag_membersOf(__ag_part0)); f(a); }`,
    ],
    [
      'an assignment, whose value stays what is assigned',
      'f = () => y = { ...a.b } = x;',
      `${names('__ag_membersOf', '__ag_source')}f = () => y = __ag_source({...a.b} = __ag_membersOf(x));`,
    ],
    [
      'the arguments, read in a parameter',
      'function f(a = arguments) { return () => arguments; }',
      `${names('__ag_arguments')}function f(a = __ag_arguments(arguments)) { return () => arguments; }`,
    ],
    [
      'the start of a generator, with its variables',
      "function* f(a) { 'use strict'; let b; }",
      `${names('__ag_started')}function* f(a, ...{length: __ag_part0, [__ag_started(${PRICES.generator + 2 * PRICES.variable}, 1, __ag_part0)]: {}}) { let b; }`,
    ],
    [
      'the start of one that collects and reads its arguments',
      'function* f([...a]) { return arguments; }',
      `${names('__ag_given', '__ag_values', '__ag_counted', '__ag_started')}function* f(__ag_part0, ...{length: __ag_part2, [__ag_started(${PRICES.generator + PRICES.variable}, 1, __ag_part2)]: {}, length: __ag_part1, [__ag_counted(__ag_part1)]: {[__ag_given(__ag_part0, ${shape(items)})]: [...a]} = __ag_values()}) { return arguments; }`,
    ],
    [
      'the start of one with a rest parameter',
      'function* f(...a) {}',
      `${names('__ag_noted', '__ag_parts', '__ag_none', '__ag_started')}function* f(...{[__ag_started(${PRICES.generator + PRICES.variable})]: {}, [__ag_noted()]: {}, [__ag_none()]: {list: a} = __ag_parts()}) {}`,
    ],
    [
      'an error, where it is caught and where it leaves an async function',
      'f = async () => { try { g(); } catch { h(); } };',
      `${names('__ag_caught')}f = async () => { try { try { g(); } catch (__ag_part0) { try { __ag_caught(__ag_part0); } catch (__ag_part1) { __ag_part0 = __ag_part1; } h(); } } catch (__ag_part2) { try { __ag_caught(__ag_part2); } catch (__ag_part3) { __ag_part2 = __ag_part3; } throw __ag_part2; } };`,
    ],
    [
      'an error in what a parameter of an async function evaluates',
      'f = async (a = b.c, d = b, { [g()]: h = {} } = 1) => a;',
      `${names('__ag_caught')}f = async (a = (() => { try { return b.c; } ${leaves(0)} })(), d = b, {[(() => { try { return g(); } ${leaves(2)} })()]: h = {}} = 1) => { try { return a; } ${leaves(4)} };`,
    ],
    [
      'the same with a class, which has the name of the parameter',
      'f = async (a = class extends b.c {}) => a;',
      `${names('__ag_caught')}f = async (a = (() => { try { return ({ a: class extends b.c {} }).a; } ${leaves(0)} })()) => { try { return a; } ${leaves(2)} };`,
    ],
    [
      'a long name among the parameters of an async function, which the text of an error does not get',
      `f = async ({ ${LONG}: a, b }, { c = ${LONG} }) => a;`,
      `${names('__ag_caught')}f = async ({["${LONG}"]: a, b}, {c = (() => { try { return ${LONG}; } ${leaves(0)} })()}) => { try { return a; } ${leaves(2)} };`,
    ],
    [
      'an async function with two functions of one name',
      'f = async function () { a(); function a() {} var b; function a() { b(); } };',
      `${names('__ag_caught')}f = async function () { try { var a = function () {}; var a = function () { b(); }; a(); var b; } ${leaves(0)} };`,
    ],
    [
      'no parameter of another function',
      'f = (a = b.c, { [g()]: h }) => a; async function* i(a = b.c) {}',
      `${names('__ag_started', '__ag_caught')}f = (a = b.c, {[g()]: h}) => a; async function* i(a = b.c, ...{length: __ag_part0, [__ag_started(${PRICES.generator + PRICES.variable}, 1, __ag_part0)]: {}}) { try {} ${leaves(1)} }`,
    ],
    [
      'names of its own, which the program does not have',
      'f = (__ag_part0, [...a]) => a;',
      `${names('__ag_given', '__ag_values', '__ag_counted')}f = (__ag_part0, __ag_part1, ...{length: __ag_part2, [__ag_counted(__ag_part2)]: {[__ag_given(__ag_part1, ${shape(items)})]: [...a]} = __ag_values()}) => a;`,
    ],
    [
      'operators, in a program that has BigInts',
      'x = a - 1n; y = a - b; z = a - 1; i++;',
      `${names('__ag_made')}x = __ag_made(a - 1n); y = __ag_made(a - b); z = a - 1; __ag_made(i++);`,
    ],
    ['operators, in one that has none', 'x = a - b; i++;', 'x = a - b; i++;'],
    [
      'a match where the script calls exec',
      'x = /a/.exec(y);',
      `${names('__ag_matched')}x = __ag_matched((/a/).exec(y));`,
    ],
    [
      'exec, read in another way',
      'const { exec } = /a/; x = y[z];',
      `${names('__ag_named', '__ag_measureExec')}__ag_measureExec(); const {exec} = /a/; x = y[__ag_named(z)];`,
    ],
  ])('%s', (_what, source, expected) => {
    expect(measured(source)).toBe(expected);
  });

  it('counts a call of an async function until it has ended, and not one of a generator', () => {
    const start = names('__ag_caught', '__ag_begins', '__ag_ends');
    const ends =
      'catch (__ag_part0) { try { __ag_caught(__ag_part0); } catch (__ag_part1) { __ag_part0 = __ag_part1; } throw __ag_part0; } finally { __ag_ends(); }';
    expect(measured('f = async () => { g(); };', true)).toBe(
      `${start}f = async () => { __ag_begins(); try { g(); } ${ends} };`,
    );
    expect(measured('f = async (a) => a;', true)).toBe(
      `${start}f = async a => { __ag_begins(); try { return a; } ${ends} };`,
    );
    expect(measured('async function* g() { a(); }', true)).toBe(measured('async function* g() { a(); }'));
  });
});
