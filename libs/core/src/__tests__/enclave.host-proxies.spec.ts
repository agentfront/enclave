/**
 * What a script sees of a Proxy that the host keeps in an object of `globals` (a lazy record, a
 * tracked list), and of a frozen value: the same as of any other value from `globals`.
 */

import { Enclave } from '../enclave';
import type { CreateEnclaveOptions } from '../types';

jest.setTimeout(30000);

const DOUBLE_VM: CreateEnclaveOptions = {};
const VMS: Array<[string, CreateEnclaveOptions]> = [
  ['double VM', DOUBLE_VM],
  ['single VM', { doubleVm: { enabled: false } }],
];

/** Runs a script whose global `store` is an object the host has put `values` into since the enclave was made. */
async function run(script: string, values: Record<string, unknown>, options: CreateEnclaveOptions): Promise<unknown> {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const store: Record<string, unknown> = {};
  const enclave = new Enclave({ timeout: 10_000, globals: { store }, ...options });
  Object.assign(store, values);
  try {
    const result = await enclave.run(script);
    if (!result.success) throw new Error(`script failed: ${result.error?.code}`);
    return result.value;
  } finally {
    enclave.dispose();
    warn.mockRestore();
  }
}

describe.each(VMS)('a Proxy of the host, in the %s', (_name, backend) => {
  const order = (): unknown => new Proxy({ id: 7, customer: { name: 'Ada' }, lines: [{ sku: 'a' }] }, {});
  const rows = (): unknown => new Proxy([{ id: 1 }, { id: 2 }, { id: 3 }], {});

  it('is read, spread and taken apart like the object behind it', async () => {
    const value = await run(
      `const order = store.order;
       const { id, ...rest } = order;
       return {
         name: order.customer.name,
         sku: order.lines[0].sku,
         missing: order.missing === undefined,
         spread: { ...order, id: 8 },
         assigned: Object.keys(Object.assign({}, order)),
         id,
         rest: Object.keys(rest),
       };`,
      { order: order() },
      backend,
    );

    expect(value).toEqual({
      name: 'Ada',
      sku: 'a',
      missing: true,
      spread: { id: 8, customer: { name: 'Ada' }, lines: [{ sku: 'a' }] },
      assigned: ['id', 'customer', 'lines'],
      id: 7,
      rest: ['customer', 'lines'],
    });
  });

  it('is listed, tested for a key and serialized like the object behind it', async () => {
    const value = await run(
      `const order = store.order;
       return [Object.keys(order), Object.entries(order).length, 'id' in order, 'gone' in order, JSON.stringify(order)];`,
      { order: order() },
      backend,
    );

    expect(value).toEqual([
      ['id', 'customer', 'lines'],
      3,
      true,
      false,
      '{"id":7,"customer":{"name":"Ada"},"lines":[{"sku":"a"}]}',
    ]);
  });

  it('is a list for a script when it stands for one', async () => {
    const value = await run(
      `const ids = [];
       for (const row of store.rows) { ids.push(row.id); }
       return [
         Array.isArray(store.rows),
         store.rows.length,
         ids,
         store.rows.map((row) => row.id * 2),
         [...store.rows].length,
         [0].concat(store.rows).length,
         JSON.stringify(store.rows),
       ];`,
      { rows: rows() },
      backend,
    );

    expect(value).toEqual([true, 3, [1, 2, 3], [2, 4, 6], 3, 4, '[{"id":1},{"id":2},{"id":3}]']);
  });

  it('gives the same object for each read of a member, and cannot be written to', async () => {
    const target = { id: 7, customer: { name: 'Ada' } };
    const value = await run(
      `const same = store.order.customer === store.order.customer;
       let refused = false;
       try { store.order.id = 8; } catch (error) { refused = true; }
       return [same, refused, store.order.id];`,
      { order: new Proxy(target, {}) },
      backend,
    );

    expect(value).toEqual([true, true, 7]);
    expect(target.id).toBe(7);
  });

  it('has the keys and values its handler answers with', async () => {
    const lazy = new Proxy({} as Record<string, number>, {
      get: (_target, key) => (key === 'a' ? 1 : key === 'b' ? 2 : undefined),
      has: (_target, key) => key === 'a' || key === 'b',
      ownKeys: () => ['a', 'b'],
      getOwnPropertyDescriptor: () => ({ value: 0, writable: true, enumerable: true, configurable: true }),
    });
    const value = await run(
      `return [store.lazy.a, Object.keys(store.lazy), 'b' in store.lazy, 'c' in store.lazy, Object.values({ ...store.lazy })];`,
      { lazy },
      backend,
    );

    expect(value).toEqual([1, ['a', 'b'], true, false, [1, 2]]);
  });

  it('that fails gives the script an error with its message', async () => {
    const failing = new Proxy(
      {},
      {
        get: () => {
          throw new Error('the record is not loaded');
        },
      },
    );
    const value = await run(
      `try { return store.failing.id; } catch (error) { return 'caught: ' + error.message; }`,
      { failing },
      backend,
    );

    expect(value).toBe('caught: the record is not loaded');
  });
});

describe('the form of a value from globals, in the double VM', () => {
  const FORMS: Array<[string, () => object, unknown]> = [
    ['an open object', () => ({ b: 1, a: 'x' }), [['b', 'a'], true, false, false]],
    ['a sealed object', () => Object.seal({ b: 1, a: 'x' }), [['b', 'a'], false, true, false]],
    ['a frozen object', () => Object.freeze({ b: 1, a: 'x' }), [['b', 'a'], false, true, true]],
    ['a frozen list', () => Object.freeze([1, 2]), [['0', '1'], false, true, true]],
  ];

  it.each(FORMS)('%s keeps its keys in order, and is as open as it was', async (_form, create, expected) => {
    const describeIt = (name: string): string =>
      `[Object.keys(store.${name}), Object.isExtensible(store.${name}), Object.isSealed(store.${name}), Object.isFrozen(store.${name})]`;
    const value = await run(
      `return [${describeIt('plain')}, ${describeIt('proxied')}, ${describeIt('plain')}];`,
      { plain: create(), proxied: new Proxy(create(), {}) },
      { ...DOUBLE_VM, securityLevel: 'PERMISSIVE' },
    );

    expect(value).toEqual([expected, expected, expected]);
  });

  it('a list that the host makes shorter is as long as it is', async () => {
    const queue = Object.preventExtensions([1, 2, 3]);
    const value = await run(
      `const before = [Object.isExtensible(store.queue), Object.keys(store.queue)];
       store.take();
       return [...before, Object.isExtensible(store.queue), Object.keys(store.queue), store.queue.length];`,
      { queue, take: () => void queue.pop() },
      { ...DOUBLE_VM, securityLevel: 'PERMISSIVE', allowFunctionsInGlobals: true },
    );

    expect(value).toEqual([false, ['0', '1', '2'], false, ['0', '1'], 2]);
  });

  it('a key that the host deletes from an object that takes no new ones is gone', async () => {
    const entry: { id?: number; name: string } = Object.preventExtensions({ id: 1, name: 'x' });
    const value = await run(
      `const before = [Object.isExtensible(store.entry), Object.hasOwn(store.entry, 'id')];
       store.forget();
       return [...before, Object.hasOwn(store.entry, 'id'), Object.hasOwn(store.entry, 'name'), Object.keys(store.entry)];`,
      { entry, forget: () => void delete entry.id },
      { ...DOUBLE_VM, securityLevel: 'PERMISSIVE', allowFunctionsInGlobals: true },
    );

    expect(value).toEqual([false, true, false, true, ['name']]);
  });

  it('a frozen object answers instanceof after the script has asked whether it is frozen', async () => {
    const value = await run(
      `return [Object.isFrozen(store.frozen), store.frozen instanceof Array, Object.isFrozen(store.frozen)];`,
      { frozen: Object.freeze({ a: 1 }) },
      { ...DOUBLE_VM, securityLevel: 'PERMISSIVE' },
    );

    expect(value).toEqual([true, false, true]);
  });
});

describe.each(VMS)('a frozen value from globals, in the %s', (_name, backend) => {
  it('answers instanceof like any other value from globals', async () => {
    const value = await run(
      `return [store.open instanceof Array, store.frozen instanceof Array, store.frozenList instanceof Array];`,
      { open: { a: 1 }, frozen: Object.freeze({ a: 1 }), frozenList: Object.freeze([1]) },
      backend,
    );

    expect(value).toEqual([false, false, false]);
  });

  it.each([
    ['a frozen object', Object.freeze({ name: 'shop', max: 3 })],
    ['a frozen list', Object.freeze([1, 2])],
    ['a sealed object', Object.seal({ name: 'shop', limits: { max: 3 } })],
    ['an object that takes no new properties', Object.preventExtensions({ name: 'shop' })],
  ])('is what a script returns: %s', async (_form, config) => {
    expect(await run('return store.config;', { config }, backend)).toEqual(config);
    expect(await run('return { config: store.config };', { config }, backend)).toEqual({ config });
  });

  it('lists its keys in a for...in loop', async () => {
    const value = await run(
      `async function __ag_main() {
         const keys = [];
         for (const key in store.frozen) keys.push(key);
         return keys;
       }`,
      { frozen: Object.freeze({ b: 1, a: 2 }) },
      { ...backend, validate: false, transform: false },
    );

    expect(value).toEqual(['b', 'a']);
  });
});
