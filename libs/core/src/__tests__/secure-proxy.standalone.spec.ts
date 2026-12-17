// createSecureProxy and createSafeReflect on their own: functions stand on a separate realm, and no host value changes.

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

  it('refuses a match where reading a flag of the RegExp throws, with its own error', () => {
    const thrownByFlag = { fromTheFlag: true };
    const pattern = Object.defineProperty(/a/, 'global', {
      get() {
        throw thrownByFlag;
      },
    });
    let caught: unknown;
    try {
      createSecureProxy(pattern).test('a');
    } catch (error) {
      caught = error;
    }

    expect(caught).not.toBe(thrownByFlag);
    expect(String((caught as Error).message)).toMatch(/read-only/);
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
