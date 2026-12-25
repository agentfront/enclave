/**
 * `Proxy` in a script, at the levels whose realm has one.
 *
 * A script gets a constructor of the runtime under that name (see ../realm-proxy). Each case here is
 * a script that runs twice, in plain `node:vm` and in an enclave, and gives the same answer in both.
 */

import * as vm from 'node:vm';

import { Enclave } from '../enclave';
import type { CreateEnclaveOptions } from '../types';

jest.setTimeout(30000);

/** A level that leaves a script the constructor, and settings under which a script may name it. */
const WITH_PROXY: CreateEnclaveOptions = {
  securityLevel: 'PERMISSIVE',
  preset: 'permissive',
  transform: false,
  timeout: 10000,
};

let warn: jest.SpyInstance;
beforeAll(() => {
  // `transform: false` announces itself
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterAll(() => warn.mockRestore());

const plain = (body: string): Promise<unknown> => vm.runInNewContext(`(async () => { ${body} })()`);

async function enclaved(body: string, options: CreateEnclaveOptions = {}): Promise<unknown> {
  const enclave = new Enclave({ ...WITH_PROXY, ...options });
  try {
    const result = await enclave.run(`async function __ag_main() { ${body} }`);
    if (!result.success) throw new Error(result.error?.message ?? 'script failed');
    return result.value;
  } finally {
    enclave.dispose();
  }
}

const CASES: Array<[string, string]> = [
  [
    'reads, writes, membership and deletion',
    `const log = [];
     const proxy = new Proxy({ a: 1 }, {
       get: (target, key, receiver) => { log.push('get ' + String(key) + ' ' + (receiver === proxy)); return target[key]; },
       set: (target, key, value) => { log.push('set ' + key); target[key] = value * 2; return true; },
       has: (target, key) => { log.push('has ' + key); return key === 'b'; },
       deleteProperty: (target, key) => { log.push('delete ' + key); return delete target[key]; },
     });
     proxy.c = 2;
     return { a: proxy.a, c: proxy.c, has: ['a' in proxy, 'b' in proxy], deleted: delete proxy.a, after: proxy.a === undefined, log };`,
  ],
  [
    'keys, and an object that is spread',
    `const proxy = new Proxy({ a: 1, b: 2, c: 3 }, { ownKeys: () => ['c', 'a'] });
     return { keys: Object.keys(proxy), spread: { ...proxy } };`,
  ],
  [
    'a call, with the receiver and the arguments of the call',
    `const holder = { name: 'holder' };
     holder.add = new Proxy(function (a, b) { return a + b; }, {
       apply: (target, self, list) => [self.name, list.length, list instanceof Array, list.map((n) => n * 2), target(...list)],
     });
     return holder.add(1, 2);`,
  ],
  [
    'a construction, with new.target',
    `class Item { constructor(id) { this.id = id; } }
     const Made = new Proxy(Item, {
       construct: (target, list, newTarget) => ({ list, same: newTarget === Made, id: new target(...list).id }),
     });
     return new Made(7);`,
  ],
  [
    'no trap at all',
    `class Item { constructor(id) { this.id = id; } get double() { return this.id * 2; } }
     const Same = new Proxy(Item, {});
     const add = new Proxy((a, b) => a + b, {});
     const list = new Proxy([3, 1, 2], {});
     list.push(0);
     return { made: new Same(4).double, is: new Same(1) instanceof Item, sum: add(2, 3), sorted: list.sort(), array: Array.isArray(list), type: typeof add };`,
  ],
  [
    'a handler that changes after the proxy was made',
    `const handler = {};
     const proxy = new Proxy({ a: 1 }, handler);
     const seen = [proxy.a];
     handler.get = () => 2;
     seen.push(proxy.a);
     delete handler.get;
     seen.push(proxy.a);
     handler.get = null;
     seen.push(proxy.a);
     return seen;`,
  ],
  [
    'a trap that is called on its handler',
    `const handler = { factor: 3, get(target, key) { return target[key] * this.factor; } };
     return new Proxy({ a: 2 }, handler).a;`,
  ],
  [
    'a proxy of a proxy, and one as the handler',
    `const inner = new Proxy({ a: 1 }, { get: (target, key) => (key === 'a' ? target.a + 1 : undefined) });
     const outer = new Proxy(inner, { get: (target, key) => target[key] * 10 });
     const asked = [];
     const meta = new Proxy({}, { get: (target, name) => { asked.push(name); return undefined; } });
     const watched = new Proxy({ b: 5 }, meta);
     return { a: outer.a, b: watched.b, has: 'b' in watched, asked };`,
  ],
  [
    'a proxy without traps in front of one that is watched, once and many times over',
    `const asked = [];
     const watch = new Proxy({}, { get: (_none, name) => (target, ...rest) => { asked.push(name); return Reflect[name](target, ...rest); } });
     const look = (levels) => {
       let proxy = new Proxy({ a: 1, b: { c: 2 } }, watch);
       for (let i = 0; i < levels; i++) proxy = new Proxy(proxy, {});
       asked.length = 0;
       proxy.a; 'a' in proxy; proxy.d = 1; delete proxy.d; Object.keys(proxy); ({ ...proxy });
       return asked.join(' ');
     };
     return [look(1), look(12)];`,
  ],
  [
    'the prototype, whether it can be extended, and a getter that is defined through it',
    `const log = [];
     const proxy = new Proxy({}, {
       getPrototypeOf: (target) => { log.push('getPrototypeOf'); return Reflect.getPrototypeOf(target); },
       setPrototypeOf: (target, prototype) => { log.push('setPrototypeOf ' + prototype); return true; },
       isExtensible: (target) => { log.push('isExtensible'); return Reflect.isExtensible(target); },
       preventExtensions: (target) => { log.push('preventExtensions'); return Reflect.preventExtensions(target); },
       defineProperty: (target, key, descriptor) => {
         log.push('defineProperty ' + key + ' ' + Object.keys(descriptor).sort());
         return Reflect.defineProperty(target, key, descriptor);
       },
     });
     const defined = Reflect.defineProperty(proxy, 'a', { get: () => 'from the getter', enumerable: true });
     const same = Reflect.getPrototypeOf(proxy) === Reflect.getPrototypeOf(proxy);
     proxy.__proto__ = null;
     const extensible = [Reflect.isExtensible(proxy), Reflect.preventExtensions(proxy), Reflect.isExtensible(proxy)];
     return { defined, read: proxy.a, same, extensible, log };`,
  ],
  [
    'the text of an error that does not come from a trap',
    `const tries = [
       () => { 'use strict'; new Proxy({ get a() { return 1; } }, {}).a = 2; },
       () => { 'use strict'; delete new Proxy([], {}).length; },
     ];
     // (Where a script can reach symbols, a memory limit has the engine write an object the second way)
     const text = (error) => error.message.replace('#<Object>', '[object Object]');
     return tries.map((attempt) => { try { attempt(); return 'no error'; } catch (error) { return text(error); } });`,
  ],
  [
    'Proxy.revocable',
    `const { proxy, revoke } = Proxy.revocable({ a: 1 }, { get: () => 'trap' });
     const before = proxy.a;
     revoke();
     let after;
     try { after = proxy.a; } catch (error) { after = error instanceof TypeError; }
     return { before, after };`,
  ],
  [
    'what the engine checks about the answer of a trap',
    `const fixed = Object.freeze({ a: 1 });
     const tries = [
       () => new Proxy(fixed, { get: () => 2 }).a,
       () => ({ ...new Proxy(fixed, { ownKeys: () => [] }) }),
       () => 'a' in new Proxy(fixed, { has: () => false }),
       () => { 'use strict'; new Proxy({}, { set: () => false }).a = 1; },
       () => new Proxy({}, { get: 1 }).a,
     ];
     return tries.map((attempt) => { try { attempt(); return 'no error'; } catch (error) { return error instanceof TypeError; } });`,
  ],
  [
    'what is not a proxy',
    `const tries = [() => Proxy({}, {}), () => new Proxy({}), () => new Proxy(1, {}), () => new Proxy({}, 1), () => new Proxy({}, null)];
     return tries.map((attempt) => { try { attempt(); return 'no error'; } catch (error) { return error instanceof TypeError; } });`,
  ],
  [
    'the constructor itself',
    `return { type: typeof Proxy, name: Proxy.name, length: Proxy.length, prototype: Proxy.prototype === undefined, listed: Object.keys(Proxy) };`,
  ],
  [
    'arrays: their length, and the methods that read them',
    `const seen = [];
     const list = new Proxy([1, 2, 3], { get: (target, key) => { if (key === 'length') seen.push(key); return target[key]; } });
     return { mapped: list.map((n) => n + 1), joined: list.join('-'), spread: [...list], asked: seen.length > 0, json: JSON.stringify(list) };`,
  ],
];

describe('Proxy in a script', () => {
  it.each(CASES)('answers as in plain node:vm: %s', async (_title, body) => {
    const expected = JSON.parse(JSON.stringify(await plain(body)));

    expect(await enclaved(body)).toEqual(expected);
  });

  it('works without the memory accounting too', async () => {
    const [, body] = CASES[2];

    expect(await enclaved(body, { memoryLimit: 0 })).toEqual(JSON.parse(JSON.stringify(await plain(body))));
  });

  it('can be the result of a script, which the host gets as plain data', async () => {
    const value = await enclaved(`return new Proxy({ a: 1, list: new Proxy([1, 2], {}) }, { get: (t, k) => t[k] });`);

    expect(value).toEqual({ a: 1, list: [1, 2] });
  });

  it.each([
    ['STRICT', { securityLevel: 'STRICT' }],
    ['the realm allowlist', { realmGlobals: 'allowlist' }],
  ] as Array<[string, CreateEnclaveOptions]>)('is still not there with %s', async (_title, options) => {
    expect(await enclaved(`return typeof Proxy;`, { preset: 'standard', ...options })).toBe('undefined');
  });
});
