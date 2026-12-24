// createSecureProxy and createSafeReflect on their own: functions stand on a separate realm, and no host value changes.

import { inspect } from 'node:util';
import * as vm from 'node:vm';
import { createSafeReflect, createSecureProxy } from '../secure-proxy';

function runInOwnRealm(source: string, globals: Record<string, unknown>): unknown {
  return vm.runInContext(source, vm.createContext({ ...globals }));
}

describe('a function behind createSecureProxy', () => {
  it('lends no prototype of the host to an object made with it, or with a bound form of it, as newTarget', () => {
    const fn = createSecureProxy(function hostFunction() {
      return 1;
    });

    const prototypes = runInOwnRealm(
      `const bound = Reflect.apply((function () {}).bind, fn, []);
       [Reflect.construct(function () {}, [], bound), Reflect.construct(Array, [], bound)].map((made) => {
         let root = Reflect.getPrototypeOf(made);
         while (Reflect.getPrototypeOf(root) !== null) root = Reflect.getPrototypeOf(root);
         return root;
       })`,
      { fn },
    ) as object[];

    for (const root of prototypes) {
      expect(root).not.toBe(Object.prototype);
      expect(Reflect.ownKeys(root)).toEqual([]);
      expect(Object.isExtensible(root)).toBe(false);
    }
  });

  it('is handed resolving functions of another realm, without a constructor, by a promise job', async () => {
    const fn = createSecureProxy(function hostFunction() {
      return 1;
    });

    const handed = (await runInOwnRealm(
      `new Promise((resolve) => {
         const then = new Proxy(fn, { apply: (target, receiver, args) => resolve(args) });
         Promise.resolve({ then });
       })`,
      { fn },
    )) as Array<(value: unknown) => void>;

    expect(handed).toHaveLength(2);
    for (const resolver of handed) {
      expect(Object.getPrototypeOf(resolver)).not.toBe(Function.prototype);
      expect((resolver as unknown as { constructor: unknown }).constructor).toBeUndefined();
    }
  });

  it('describes each own property as configurable and reports itself extensible, whatever the function', () => {
    const frozen = Object.freeze(function frozenHostFunction() {
      return 1;
    });
    const fn = createSecureProxy(frozen);

    expect(Object.getOwnPropertyDescriptor(fn, 'length')?.configurable).toBe(true);
    expect(Object.getOwnPropertyDescriptor(fn, 'length')?.value).toBe(0);
    expect(Object.isExtensible(fn)).toBe(true);
    expect(fn()).toBe(1);
  });
});

describe('an object behind createSecureProxy', () => {
  /** What each question is answered with, or 'an error' */
  const answers = (...questions: Array<() => unknown>): unknown[] =>
    questions.map((ask) => {
      try {
        return ask();
      } catch {
        return 'an error';
      }
    });

  const forms: Array<[string, () => object]> = [
    ['an open object', () => ({ b: 1, a: 'x' })],
    ['a frozen object', () => Object.freeze({ b: 1, a: 'x' })],
    ['a sealed object', () => Object.seal({ b: 1, a: 'x' })],
    ['a non-extensible object', () => Object.preventExtensions({ b: 1, a: 'x' })],
    ['a list', () => [3, 'x']],
    ['a frozen list', () => Object.freeze([3, 'x'])],
  ];

  it.each(forms)('has the keys, values and state of the host object: %s', (_form, create) => {
    const seen = (value: object) =>
      answers(
        () => Reflect.ownKeys(value),
        () => Object.entries(value),
        () => Object.getOwnPropertyDescriptors(value),
        () => ['a', 'b', '0', 'length', 'missing'].map((key) => key in value),
        () => [Object.isExtensible(value), Object.isSealed(value), Object.isFrozen(value), Array.isArray(value)],
        () => ({ ...value }),
      );
    const value = createSecureProxy(create());

    expect(seen(value)).toEqual(seen(create()));
    // And again, after its state has been asked for
    expect(seen(value)).toEqual(seen(create()));
  });

  it.each(forms)('has no prototype, and a for...in loop visits its own keys: %s', (_form, create) => {
    const value = createSecureProxy(create());
    const visited = () => {
      const keys: string[] = [];
      for (const key in value) keys.push(key);
      return keys;
    };

    expect(
      answers(
        () => Object.getPrototypeOf(value),
        () => value instanceof Object,
        () => value instanceof Array,
        visited,
      ),
    ).toEqual([null, false, false, Object.keys(create())]);
  });

  it('follows the host object after its state has been asked for', () => {
    const target: Record<string, unknown> = Object.preventExtensions({ a: 1, b: 2 });
    const value = createSecureProxy(target);

    expect(Object.isFrozen(value)).toBe(false);
    delete target['a'];
    target['b'] = 3;
    expect(
      answers(
        () => Object.entries(value),
        () => 'a' in value,
      ),
    ).toEqual([[['b', 3]], false]);
    Object.freeze(target);
    expect(
      answers(
        () => Object.isFrozen(value),
        () => value['b'],
      ),
    ).toEqual([true, 3]);
  });

  /** The name, message and code of what an operation throws */
  const told = (operate: () => unknown): unknown[] => {
    try {
      operate();
      return [];
    } catch (error) {
      const { name, message, code } = error as Error & { code?: unknown };
      return [name, message, code];
    }
  };
  const failWith = (code: unknown) => (): never => {
    throw Object.assign(new RangeError('disk full'), { code });
  };

  it.each(['E_FULL', 28])('gives the name, message and code of an error: %s', (code) => {
    const fail = failWith(code);
    const value = createSecureProxy({
      fail,
      get late() {
        return fail();
      },
    });

    expect(told(() => value.fail())).toEqual(['RangeError', 'disk full', code]);
    expect(told(() => value.late)).toEqual(['RangeError', 'disk full', code]);
  });

  it('gives the name, message and code of an error that onBlocked throws', () => {
    const fail = failWith('E_FULL');
    const refusing = createSecureProxy({ a: 1 }, { additionalBlocked: ['a'], onBlocked: fail });

    expect(told(() => refusing.a)).toEqual(['RangeError', 'disk full', 'E_FULL']);
  });

  it('is printed as the host object is', () => {
    class Point {
      x = 1;
    }
    for (const value of [{ a: { b: 1 } }, [1, { a: 1 }], new Point(), new Map([['a', 1]]), new Date(0)]) {
      expect(inspect(createSecureProxy(value))).toBe(inspect(value));
      expect(inspect({ list: [createSecureProxy(value)] })).toBe(inspect({ list: [value] }));
    }
  });
});

describe('the object a function behind createSecureProxy is called on', () => {
  it('is the one the function was read from, whatever realm they are of', () => {
    class Counter {
      #count = 0;
      add(): number {
        this.#count += 1;
        return this.#count;
      }
    }
    const table = runInOwnRealm(`new Map([['a', 1]])`, {}) as Map<string, number>;
    const host = createSecureProxy({ counter: new Counter(), make: () => new Counter(), table });

    expect([host.counter.add(), host.counter.add(), host.make().add()]).toEqual([1, 2, 1]);
    expect([host.table.get('a'), host.table.size]).toEqual([1, 1]);
  });
});

describe('an argument of a function behind createSecureProxy with an ownership hook', () => {
  it('has the properties the function defines on it', () => {
    const prototype = {};
    const label = createSecureProxy(
      (item: object) => {
        Object.defineProperty(item, 'x', { enumerable: false, configurable: true });
        Object.defineProperty(item, 'y', { value: 2, writable: true, enumerable: true, configurable: true });
      },
      { ownedBySandbox: (value) => Object.getPrototypeOf(value) === prototype },
    );
    const mine = Object.assign(Object.create(prototype) as object, { x: 1 });

    label(mine);

    expect(Object.getOwnPropertyDescriptors(mine)).toEqual({
      x: { value: 1, writable: true, enumerable: false, configurable: true },
      y: { value: 2, writable: true, enumerable: true, configurable: true },
    });
  });
});

describe('a write through createSecureProxy', () => {
  const makeHost = () => ({ count: 1, nested: { label: 'nested' } });

  it('is refused with false, and the host object stays as it was', () => {
    const host = makeHost();
    const proxy = createSecureProxy(host) as Record<string, unknown>;

    expect(Reflect.set(proxy, 'count', 2)).toBe(false);
    expect(Reflect.set(proxy['nested'] as object, 'added', 1)).toBe(false);
    expect(Reflect.defineProperty(proxy, 'added', { value: 1 })).toBe(false);
    expect(Reflect.deleteProperty(proxy, 'count')).toBe(false);
    expect(Reflect.preventExtensions(proxy)).toBe(false);
    expect(host).toEqual(makeHost());
    expect(Object.isExtensible(host)).toBe(true);
    expect(proxy['count']).toBe(1);
  });

  it('throws a SecurityError with throwOnBlocked', () => {
    const host = makeHost();
    const proxy = createSecureProxy(host, { throwOnBlocked: true }) as Record<string, unknown>;

    const thrownBy = (write: () => unknown): unknown => {
      try {
        write();
      } catch (error) {
        return (error as Error).name;
      }
      return 'nothing';
    };

    expect(
      thrownBy(() => {
        proxy['count'] = 2;
      }),
    ).toBe('SecurityError');
    expect(thrownBy(() => delete proxy['count'])).toBe('SecurityError');
    expect(host).toEqual(makeHost());
  });

  it('is refused on a function, and the function keeps its own properties', () => {
    const hostFunction = Object.assign(() => 1, { meta: 'own' });
    const fn = createSecureProxy(hostFunction) as typeof hostFunction & Record<string, unknown>;

    expect(Reflect.set(fn, 'added', 1)).toBe(false);
    expect(Reflect.deleteProperty(fn, 'meta')).toBe(false);
    expect(Object.keys(hostFunction)).toEqual(['meta']);
  });

  it('is refused whether or not a proxy with the ownership hooks was made for the same value first', () => {
    const hooks = { ownedBySandbox: () => false };
    const hookedFirst = makeHost();
    const hooked = createSecureProxy(hookedFirst, hooks);
    const standalone = createSecureProxy(hookedFirst);
    const standaloneFirst = makeHost();
    const laterStandalone = createSecureProxy(standaloneFirst);
    const laterHooked = createSecureProxy(standaloneFirst, hooks);

    expect(standalone).not.toBe(hooked);
    expect(laterHooked).not.toBe(laterStandalone);
    expect(Reflect.set(standalone, 'count', 2)).toBe(false);
    expect(Reflect.set(laterStandalone, 'count', 2)).toBe(false);
    expect(hookedFirst).toEqual(makeHost());
    expect(standaloneFirst).toEqual(makeHost());
  });

  it('is refused in a callback of a host method whether or not a proxy with the hooks guarded the same argument first', () => {
    const element = { name: 'host' };
    const hostSet = new Set([element]);
    const gate = { gates: () => false, call: () => undefined };
    const writes: boolean[] = [];
    let writing = false;
    const setLike = {
      size: 1,
      has(value: Record<string, unknown>) {
        if (writing) writes.push(Reflect.set(value, 'name', 'changed'));
        return true;
      },
      keys: () => [][Symbol.iterator](),
    };
    type SubsetChecking = { isSubsetOf(other: object): boolean };
    const hooked = createSecureProxy(hostSet, {
      callGate: gate,
      ownedBySandbox: () => false,
    }) as unknown as SubsetChecking;
    const standalone = createSecureProxy(hostSet, { callGate: gate }) as unknown as SubsetChecking;

    expect(hooked.isSubsetOf(setLike)).toBe(true);
    writing = true;
    expect(standalone.isSubsetOf(setLike)).toBe(true);
    expect(writes).toEqual([false]);
    expect(element.name).toBe('host');
  });
});

describe('a built-in method called through createSecureProxy on a host value', () => {
  it('is refused where it would change the value, and runs where it reads it', () => {
    const list = [3, 1, 2];
    const lookup = new Map([['key', 1]]);
    const moment = new Date(0);
    const proxies = {
      list: createSecureProxy(list),
      lookup: createSecureProxy(lookup),
      moment: createSecureProxy(moment),
    };

    expect(() => proxies.list.push(4)).toThrow(/read-only/);
    expect(() => proxies.list.sort()).toThrow(/read-only/);
    expect(() => proxies.lookup.set('added', 2)).toThrow(/read-only/);
    expect(() => proxies.moment.setTime(5)).toThrow(/read-only/);
    expect(list).toEqual([3, 1, 2]);
    expect([...lookup]).toEqual([['key', 1]]);
    expect(moment.getTime()).toBe(0);
    expect(proxies.list.indexOf(1)).toBe(1);
    expect(proxies.lookup.get('key')).toBe(1);
    expect(proxies.moment.getTime()).toBe(0);
  });

  it('matches a RegExp without the global and sticky flags, and refuses one with either', () => {
    const plain = createSecureProxy(/a/);
    const global = /a/g;
    const sticky = /a/y;

    expect(plain.test('a')).toBe(true);
    expect(() => createSecureProxy(global).exec('aa')).toThrow(/read-only/);
    expect(() => createSecureProxy(sticky).test('aa')).toThrow(/read-only/);
    expect(global.lastIndex + sticky.lastIndex).toBe(0);
  });

  it('runs test on a RegExp without reading its properties, and refuses replace where reading global throws, with its own error', () => {
    const thrownByFlag = { fromTheFlag: true };
    const pattern = Object.defineProperty(/a/, 'global', {
      get() {
        throw thrownByFlag;
      },
    });
    const proxy = createSecureProxy(pattern);
    let caught: unknown;
    try {
      proxy[Symbol.replace]('a', 'b');
    } catch (error) {
      caught = error;
    }

    expect(proxy.test('a')).toBe(true);
    expect(caught).not.toBe(thrownByFlag);
    expect(String((caught as Error).message)).toMatch(/read-only/);
  });

  it('goes by the flags of the RegExp itself, whatever its properties say', () => {
    const globalReadingAsNot = Object.defineProperty(/a/g, 'global', { value: false });
    const globalTaggedAsString = Object.defineProperty(/a/g, Symbol.toStringTag, { value: 'String' });
    const plainReadingAsGlobal = Object.defineProperty(/a/, 'global', { value: true });
    plainReadingAsGlobal.lastIndex = 2;
    const messageOf = (match: () => unknown): string => {
      try {
        match();
      } catch (error) {
        return String((error as Error).message);
      }
      return 'nothing';
    };

    expect(messageOf(() => createSecureProxy(globalReadingAsNot).exec('a'))).toMatch(/read-only/);
    expect(messageOf(() => createSecureProxy(globalTaggedAsString).exec('a'))).toMatch(/read-only/);
    expect(messageOf(() => createSecureProxy(plainReadingAsGlobal)[Symbol.replace]('a', 'b'))).toMatch(/read-only/);
    expect(createSecureProxy(plainReadingAsGlobal).exec('a')?.[0]).toBe('a');
    expect(
      messageOf(() => createSecureProxy(Object.defineProperty(/a/, 'flags', { get: () => '' }))[Symbol.match]('a')),
    ).toMatch(/read-only/);
    expect(createSecureProxy(/a/)[Symbol.match]('a')?.[0]).toBe('a');
    expect([globalReadingAsNot.lastIndex, globalTaggedAsString.lastIndex, plainReadingAsGlobal.lastIndex]).toEqual([
      0, 0, 2,
    ]);
  });

  it('refuses search on a RegExp whose lastIndex is not 0, and runs it where lastIndex is 0', () => {
    const moved = /a/;
    moved.lastIndex = 3;
    let caught: unknown;
    try {
      createSecureProxy(moved)[Symbol.search]('a');
    } catch (error) {
      caught = error;
    }

    expect(String((caught as Error).message)).toMatch(/read-only/);
    expect(moved.lastIndex).toBe(3);
    expect(createSecureProxy(/a/)[Symbol.search]('ba')).toBe(1);
  });

  it('refuses growing a SharedArrayBuffer', () => {
    type GrowableBuffer = SharedArrayBuffer & { grow(byteLength: number): void };
    const GrowableSharedArrayBuffer = SharedArrayBuffer as unknown as new (
      byteLength: number,
      options: { maxByteLength: number },
    ) => GrowableBuffer;
    const buffer = new GrowableSharedArrayBuffer(8, { maxByteLength: 16 });

    expect(() => createSecureProxy(buffer).grow(16)).toThrow(/read-only/);
    expect(buffer.byteLength).toBe(8);
  });
});

describe('a promise behind createSecureProxy', () => {
  it('leaves what the application chains on it to the application, handled or not', async () => {
    // (The listeners of Node.js itself: Jest gives a test a stand-in `process`)
    const nodeProcess = vm.runInThisContext('process') as NodeJS.Process;
    const listeners = nodeProcess.listeners('unhandledRejection');
    const reported: unknown[] = [];
    const listener = (reason: unknown): void => void reported.push((reason as Error).message);
    const api = createSecureProxy({ load: async () => ({ id: 7 }), ready: Promise.resolve(true) });
    const fail = (message: string) => () => {
      throw new Error(message);
    };

    nodeProcess.removeAllListeners('unhandledRejection');
    nodeProcess.on('unhandledRejection', listener);
    try {
      void api.load().then(fail('after load'));
      void api.ready.finally(fail('after ready'));
      expect(
        await api
          .load()
          .then(fail('handled'))
          .catch((error: Error) => error.message),
      ).toBe('handled');
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      nodeProcess.off('unhandledRejection', listener);
      for (const other of listeners) nodeProcess.on('unhandledRejection', other);
    }

    expect(reported.sort()).toEqual(['after load', 'after ready']);
  });
});

describe('a write through createSafeReflect', () => {
  it('leaves the methods of the host Reflect as they were', () => {
    const safeReflect = createSafeReflect('PERMISSIVE') as typeof Reflect;
    const ownKeys = safeReflect.ownKeys as typeof Reflect.ownKeys & Record<string, unknown>;

    expect(Reflect.set(ownKeys, 'added', 1)).toBe(false);
    expect(safeReflect.defineProperty(safeReflect.get, 'added', { value: 1 })).toBe(false);
    expect(safeReflect.preventExtensions(safeReflect.has)).toBe(false);
    expect(Object.keys(Reflect.ownKeys)).toEqual([]);
    expect(Object.keys(Reflect.get)).toEqual([]);
    expect(Object.isExtensible(Reflect.has)).toBe(true);
  });
});
