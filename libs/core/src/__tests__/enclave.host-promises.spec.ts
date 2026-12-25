/**
 * What a script gets from a promise that the host keeps in an object of `globals`: the same values as from any other.
 */

import { Enclave } from '../enclave';
import type { CreateEnclaveOptions } from '../types';

jest.setTimeout(30000);

const VMS: Array<[string, CreateEnclaveOptions]> = [
  ['double VM', {}],
  ['single VM', { doubleVm: { enabled: false } }],
];

class Task<T> extends Promise<T> {}

const PROMISES: Array<[string, PromiseConstructor]> = [
  ['a promise', Promise],
  ['a promise of a class of the host', Task],
];

describe.each(VMS)('a promise of the host, in the %s', (_name, backend) => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  /** Runs a script whose global `store` has a promise with an order, one that has failed, and a shop with getters for both. */
  async function run(script: string, Kind: PromiseConstructor): Promise<unknown> {
    const store: Record<string, unknown> = {};
    const enclave = new Enclave({ timeout: 10_000, globals: { store }, ...backend });
    const failed = Kind.reject(new RangeError('out of stock'));
    failed.catch(() => undefined);
    const shop = {
      get order() {
        return Kind.resolve({ id: 8 });
      },
      get failed() {
        return Kind.reject(new RangeError('closed'));
      },
    };
    Object.assign(store, { order: Kind.resolve({ id: 7, lines: [{ sku: 'a' }] }), failed, shop });
    try {
      const result = await enclave.run(script);
      if (!result.success) throw new Error(`script failed: ${result.error?.code}`);
      return result.value;
    } finally {
      enclave.dispose();
    }
  }

  describe.each(PROMISES)('%s', (_kind, Kind) => {
    it('gives its value to await and to a callback', async () => {
      const value = await run(
        `const order = await store.order;
         const id = await store.order.then((o) => o.id);
         const sku = await store.order.then((o) => o.lines).then((lines) => lines[0].sku);
         return [order.id, id, sku];`,
        Kind,
      );

      expect(value).toEqual([7, 7, 'a']);
    });

    it('gives its error to a try statement and to a callback', async () => {
      const value = await run(
        `const seen = [];
         try { await store.failed; } catch (e) { seen.push(e.name + ': ' + e.message); }
         seen.push(await store.failed.catch((e) => e.message));
         seen.push(await store.failed.then(() => 'an order', (e) => e.name));
         return seen;`,
        Kind,
      );

      expect(value).toEqual(['RangeError: out of stock', 'out of stock', 'RangeError']);
    });

    it('comes from a getter as well, with its value or its error', async () => {
      const value = await run(
        `const seen = [(await store.shop.order).id];
         try { await store.shop.failed; } catch (e) { seen.push(e.name + ': ' + e.message); }
         seen.push(await store.shop.failed.catch((e) => e.message));
         return seen;`,
        Kind,
      );

      expect(value).toEqual([8, 'RangeError: closed', 'closed']);
    });

    it('hands on what a callback returns, awaits or throws', async () => {
      const value = await run(
        `const seen = [];
         seen.push(await store.order.then(async (o) => o.id + 1));
         seen.push(await store.order.then((o) => { throw new Error('no order ' + o.id); }).catch((e) => e.message));
         try { await store.order.then(() => { throw new TypeError('not a list'); }); } catch (e) { seen.push(e.name); }
         return seen;`,
        Kind,
      );

      expect(value).toEqual([8, 'no order 7', 'TypeError']);
    });

    it('runs a finally callback without changing the outcome', async () => {
      const value = await run(
        `const seen = [];
         const order = await store.order.finally(() => { seen.push('first'); return 1; });
         const reason = await store.failed.finally(() => { seen.push('second'); }).catch((e) => e.message);
         return [...seen, order.id, reason];`,
        Kind,
      );

      expect(value).toEqual(['first', 'second', 7, 'out of stock']);
    });
  });

  it('leaves nothing to the application when a callback gives a value that gets a `then` later', async () => {
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const value = await run(
        `const late = {};
         store.order.then(() => late);
         store.order.then(() => { late.then = (_done, fail) => fail('late'); });
         return 'ok';`,
        Promise,
      );
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      expect(value).toBe('ok');
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});
