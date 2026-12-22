/**
 * The async context a script runs in
 *
 * A host commonly calls `run()` inside `AsyncLocalStorage.run(store, ...)`: a request context, a
 * tracing span. Where the engine propagates such a store by copying it onto every async resource
 * (Node.js 22, and later versions started without async context frames), a promise that a script
 * creates in a `vm` context is such a resource: the store, an object of the host, hangs on it as
 * an own symbol-keyed property, with no membrane in between.
 *
 * So the script does not run in the caller's async context. Two async resources are made for an
 * execution:
 *
 * - one in which no store is current, for the script: what the engine copies onto the script's
 *   promises there is `undefined`;
 * - one that is the caller's context, for everything of the host that the script causes to run
 *   (the tool handler, the console handler, a function from `globals`): those still read the
 *   store of the `run()` that called them. Until the script's first `await` they run in the script's
 *   resource, with those stores.
 *
 * Where the runtime has no `async_hooks` (a bundle for another runtime), both are plain calls.
 *
 * @packageDocumentation
 */

import { AsyncResource } from 'async_hooks';

/** The two contexts of one execution (see the module documentation). */
export interface AsyncContexts {
  /** Run `fn` with the stores of the caller of `run()`. */
  inHostContext<R>(fn: () => R): R;
  /** Run `fn` in an async context that carries no store of the host. */
  inScriptContext<R>(fn: () => R): R;
}

const PLAIN: AsyncContexts = {
  inHostContext: (fn) => fn(),
  inScriptContext: (fn) => fn(),
};

/**
 * The descriptions of the symbols under which stores are kept on an async resource: one symbol per
 * `AsyncLocalStorage`, or one for an object that holds the stores of all of them (`lib/async_hooks.js`,
 * and `lib/internal/async_local_storage/async_hooks.js` later).
 */
const STORE_SYMBOL = 'kResourceStore';
const ALL_STORES_SYMBOL = 'kAsyncLocalStorageContext';

type StoreHolder = Record<symbol, unknown>;

/** The keys under which `resource` has stores. */
function storeKeys(resource: AsyncResource): symbol[] {
  return Object.getOwnPropertySymbols(resource).filter(
    (key) => key.description === STORE_SYMBOL || key.description === ALL_STORES_SYMBOL,
  );
}

/** Puts the stores of `from` on `to`. An object that holds all of them is copied, so that each resource has its own. */
function copyStores(from: AsyncResource, to: AsyncResource): void {
  for (const key of storeKeys(from)) {
    const value = (from as unknown as StoreHolder)[key];
    (to as unknown as StoreHolder)[key] =
      key.description === ALL_STORES_SYMBOL && value !== null && typeof value === 'object'
        ? Object.assign(Object.create(null), value)
        : value;
  }
}

function dropStores(resource: AsyncResource): void {
  for (const key of storeKeys(resource)) {
    delete (resource as unknown as StoreHolder)[key];
  }
}

/**
 * Make the two async contexts of an execution. Call it where `run()` was called: the host
 * context is the one that is current here.
 */
export function separateAsyncContexts(): AsyncContexts {
  if (typeof AsyncResource !== 'function') {
    return PLAIN;
  }
  try {
    const host = new AsyncResource('EnclaveHostCallback');
    const script = new AsyncResource('EnclaveScript');
    // The script's resource was made in the caller's context and has its stores copied onto it
    // like any other. Without them, what is "current" inside it is no store at all.
    dropStores(script);

    // Up to its first `await` the script runs in one call of `vm`, and a host callback is called from inside
    // it. For that part no second scope is entered: the callback runs in the script's, with the stores of `host`.
    let inSynchronousStart = false;
    let holdsStores = false;
    return {
      inHostContext: (fn) => {
        if (!inSynchronousStart) return host.runInAsyncScope(fn);
        // A callback of the host that was called while another one runs: the stores are there
        if (holdsStores) return fn();
        holdsStores = true;
        copyStores(host, script);
        try {
          return fn();
        } finally {
          // Stores that are kept on the resource leave the script, with what the callback made current (`enterWith`)
          copyStores(script, host);
          dropStores(script);
          holdsStores = false;
        }
      },
      inScriptContext: (fn) =>
        script.runInAsyncScope(() => {
          inSynchronousStart = true;
          try {
            return fn();
          } finally {
            // The first part is over, however it ended
            inSynchronousStart = false;
            holdsStores = false;
            dropStores(script);
          }
        }),
    };
  } catch {
    return PLAIN;
  }
}
