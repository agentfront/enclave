// Callable shells: functions of a separate, frozen realm that compiles no code, for function proxies of the exported membrane.

import * as vm from 'vm';

type ShellFactory = (constructable: boolean) => object;

// Runs inside the shell realm and returns its shell factory.
const SHELL_REALM_SOURCE = `(() => {
  'use strict';
  const { ownKeys, getPrototypeOf, getOwnPropertyDescriptor, deleteProperty, preventExtensions, apply } = Reflect;
  const freeze = Object.freeze;
  const bind = Function.prototype.bind;
  const constructableTarget = function () {};
  const plainTarget = () => {};
  const root = getPrototypeOf({});
  const isReference = (value) => value !== null && (typeof value === 'object' || typeof value === 'function');
  const functionPrototypes = [
    getPrototypeOf(constructableTarget),
    getPrototypeOf(async function () {}),
    getPrototypeOf(function* () {}),
    getPrototypeOf(async function* () {}),
  ];
  for (const prototype of functionPrototypes) deleteProperty(prototype, 'constructor');
  // Instances whose prototypes no global names
  const samples = [[].values(), new Map().entries(), new Set().values(), ''[Symbol.iterator](), /a/g[Symbol.matchAll]('')];
  if (typeof Iterator === 'function' && typeof Iterator.from === 'function') {
    samples.push(Iterator.from({ next: () => ({ done: true }) }), [].values().map((value) => value));
  }
  if (typeof Intl === 'object' && typeof Intl.Segmenter === 'function') {
    const segments = new Intl.Segmenter().segment('');
    samples.push(segments, segments[Symbol.iterator]());
  }
  const seen = new WeakSet([root, globalThis]);
  const pending = [globalThis, constructableTarget, plainTarget, ...functionPrototypes, ...samples];
  while (pending.length > 0) {
    const value = pending.pop();
    const linked = [getPrototypeOf(value)];
    for (const key of ownKeys(value)) {
      const descriptor = getOwnPropertyDescriptor(value, key);
      linked.push(descriptor.value, descriptor.get, descriptor.set);
    }
    for (const next of linked) {
      if (isReference(next) && !seen.has(next)) {
        seen.add(next);
        pending.push(next);
      }
    }
    if (value !== globalThis) freeze(value);
  }
  for (const key of ownKeys(root)) deleteProperty(root, key);
  preventExtensions(root);
  return freeze((constructable) => apply(bind, constructable ? constructableTarget : plainTarget, []));
})()`;

let shellFactory: ShellFactory | null | undefined;

function createShellFactory(): ShellFactory | null {
  if (typeof vm.createContext !== 'function' || typeof vm.runInContext !== 'function') {
    return null;
  }
  try {
    // A global object without a prototype: nothing of the host is reachable from the realm's own global
    const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
    return vm.runInContext(SHELL_REALM_SOURCE, context) as ShellFactory;
  } catch {
    return null;
  }
}

/** A new extensible shell (own properties `length` and `name` only), constructable when asked; undefined without node:vm. */
export function createCallableShell(constructable: boolean): object | undefined {
  if (shellFactory === undefined) {
    shellFactory = createShellFactory();
  }
  return shellFactory ? shellFactory(constructable) : undefined;
}
