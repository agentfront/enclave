/**
 * The two async contexts of an execution (see ../async-context): what is current in each, and what a
 * callback of the host leaves behind in either.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import { separateAsyncContexts } from '../async-context';

const request = new AsyncLocalStorage<string>();

/**
 * The stores on a promise that is made now, all strings here. Node.js 22 keeps the current ones there, as own
 * symbol-keyed properties next to its own numbers.
 */
function onNewPromise(): unknown[] {
  const promise = Promise.resolve();
  return Object.getOwnPropertySymbols(promise)
    .map((key) => (promise as unknown as Record<symbol, unknown>)[key])
    .filter((value) => typeof value === 'string');
}

describe('separateAsyncContexts', () => {
  it("gives a callback the caller's stores, in the first part of a script and later", async () => {
    const contexts = request.run('the caller', separateAsyncContexts);
    const read = () => contexts.inHostContext(() => request.getStore());

    const first = contexts.inScriptContext(() => [read(), read()]);

    expect(first).toEqual(['the caller', 'the caller']);
    await null;
    expect(read()).toBe('the caller');
    expect(request.getStore()).toBeUndefined();
  });

  it('keeps them for a callback in which another callback ran', () => {
    const contexts = request.run('the caller', separateAsyncContexts);

    const seen = contexts.inScriptContext(() =>
      contexts.inHostContext(() => [contexts.inHostContext(() => request.getStore()), request.getStore()]),
    );

    expect(seen).toEqual(['the caller', 'the caller']);
  });

  it('leaves no store with the script after a callback, also one that the callback made current', () => {
    const span = new AsyncLocalStorage<string>();
    const contexts = request.run('the caller', separateAsyncContexts);

    const left = contexts.inScriptContext(() => {
      const before = onNewPromise();
      contexts.inHostContext(() => {
        request.enterWith('another');
        span.enterWith('a span');
      });
      const after = onNewPromise();
      const inHost = contexts.inHostContext(() => [request.getStore(), span.getStore()]);
      return { before, after, inHost };
    });

    expect(left).toEqual({ before: [], after: [], inHost: ['another', 'a span'] });
    expect([request.getStore(), span.getStore()]).toEqual([undefined, undefined]);
  });

  it('is left in order when a callback or the script throws', () => {
    const contexts = request.run('the caller', separateAsyncContexts);
    const fail = () => {
      throw new Error('stop');
    };

    contexts.inScriptContext(() => {
      expect(() => contexts.inHostContext(fail)).toThrow('stop');
      expect(onNewPromise()).toEqual([]);
      expect(contexts.inHostContext(() => request.getStore())).toBe('the caller');
    });
    expect(() => contexts.inScriptContext(fail)).toThrow('stop');
    expect(contexts.inHostContext(() => request.getStore())).toBe('the caller');
  });
});
