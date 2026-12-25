/**
 * Realm Airlock (single-VM adapter)
 *
 * What the single VM hands a script from the host (a value from `globals`, a host function
 * behind the call gate) is a secure proxy: a HOST Proxy whose handler is host code. Three things
 * are wrong with a script holding one of those directly:
 *
 * - the engine attributes a Proxy to the realm of its target, so a callable one counts as a host
 *   function wherever the engine creates something on a callable's behalf;
 * - its traps are host functions, entered straight from the script: a stack overflow at the
 *   entry of a trap is a host `RangeError` in the script's catch block, raised before any host
 *   code could launder it;
 * - its `set` trap writes through to the host object.
 *
 * The airlock puts a second proxy in front, made INSIDE the sandbox realm (see
 * INNER_REALM_GUARD_SOURCE in ./double-vm/parent-vm-bootstrap): its target is a fresh object of
 * that realm, its traps are functions of that realm, and what those call is the handler built
 * here, which forwards to the secure proxy. The secure proxy keeps deciding what may be read and
 * called. This layer decides three things only: host values are read-only, what a script
 * passes into a call goes on, and comes back, as the script holds it (an airlock proxy is never
 * taken off a value on the way in; `call` and `apply` read off a host function are the sandbox
 * realm's own), and an object of the host that a trap throws reaches the script as an error.
 *
 * @packageDocumentation
 */

import { createSecureProxy, isSecureProxy, unwrapGuard, unwrapSecureProxy } from './secure-proxy';
import {
  GROWING_LIST_METHODS,
  HOST_REGEXP_MESSAGE,
  HOST_VALUE_READ_ONLY_MESSAGE,
  growingBuiltinMethod,
  isMutatingBuiltinMethod,
  isRegExpMatchMethod,
  isBuiltinMethod,
  sizeOfBuiltinResult,
} from './global-function-gate';
import { PRICES } from './handed-over';
import type { RealmAccounting } from './memory-tracker';
import { isList } from './object-shell';
import { createSafeError, isSafeError } from './safe-error';

/** The sandbox realm's half of the membrane: what INNER_REALM_GUARD_SOURCE evaluates to */
export interface RealmMembrane {
  /** A proxy of the realm on `target`, whose traps call `handler`'s inside a try block */
  makeProxy(target: object, handler: object): object;
  /** A function of the realm that calls `fn` inside a try block */
  wrap<A extends unknown[], R>(fn: (...args: A) => R, needsReserve: boolean): (...args: A) => R;
  /** What a script may be handed in place of a thrown value or a rejection reason */
  own(value: unknown): unknown;
  /** A fresh object of the realm to put a proxy on */
  shell(kind: 'function' | 'array' | 'object'): object;
}

/** Both directions of the airlock */
export interface RealmAirlock {
  /** What the script gets for a value that came out of a secure proxy (or is one) */
  toRealm(value: unknown): unknown;
  /** The secure proxy behind an airlock proxy; any other value as it is */
  toHost<T>(value: T): T;
  /**
   * Whether an object is known to be of the sandbox realm: its prototype chain reaches that realm's
   * `Object.prototype`. Says no to everything else, and to an object that cannot be asked.
   */
  isRealmValue(value: object): boolean;
  /** Whether a value is an airlock proxy: the form in which the script holds a value of the host */
  isAirlockProxy(value: object): boolean;
  /** From here on, what methods of host values make is made in the realm, under `accounting` */
  chargeTo(accounting: RealmAccounting): void;
}

// Captured at load: these run while scripts do.
const HostFunctionCall = Function.prototype.call;
const HostFunctionApply = Function.prototype.apply;
const HostFunctionBind = Function.prototype.bind;
const HostArrayConcat = Array.prototype.concat;
const HostArraySlice = Array.prototype.slice;
const HostArrayAt = Array.prototype.at;
const ReflectGet = Reflect.get;
const ReflectHas = Reflect.has;
const ReflectOwnKeys = Reflect.ownKeys;
const ReflectGetOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;
const ReflectApply = Reflect.apply;
const ObjectGetPrototypeOf = Object.getPrototypeOf;
const HostString = String;
/** The methods that go through the items of a list, a Map, a Set or a list of bytes */
const HOST_ITERATORS: ReadonlyMap<unknown, string> = new Map<unknown, string>(
  [[], new Map(), new Set(), new Uint8Array()].flatMap((items) =>
    (['values', 'keys', 'entries'] as const).map((name): [unknown, string] => [items[name], name]),
  ),
);

function isReference(value: unknown): value is object {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

/** The text a thrown object has under a name; undefined for anything else. */
function textMember(thrown: object, name: string): string | undefined {
  try {
    const value: unknown = ReflectGet(thrown, name);
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Create the airlock of one execution.
 *
 * @param realm The sandbox realm's half of the membrane
 */
export function createRealmAirlock(realm: RealmMembrane): RealmAirlock {
  const outward = new WeakMap<object, object>();
  const inward = new WeakMap<object, object>();

  let accounting: RealmAccounting | undefined;

  /**
   * The realm's own method in place of a host method that can make far more than it is called on
   * (see growingBuiltinMethod), for a value of the host that the script holds as `held`; undefined
   * for every other method. The items of a list are copied for it, each as the script holds it, and
   * the list it makes is handed over as one of the host, like every list out of a value of the host.
   * A method of a `String` object is called on a primitive value as well: that is `hostValue` then, and
   * an object is asked for its text when the method is called. A method of a `Set` runs in the host,
   * through `callable`, with its argument counted.
   */
  function realmMethodFor(
    method: unknown,
    hostValue: unknown,
    held: unknown,
    callable?: unknown,
  ): ((...args: unknown[]) => unknown) | undefined {
    if (!accounting) return undefined;
    const ofRealm = isReference(hostValue) || accounting.onCopy === null ? undefined : realmListMethods.get(method);
    if (ofRealm !== undefined) return (...args) => ReflectApply(ofRealm, hostValue, args);
    const value: unknown = isReference(hostValue) ? unwrapSecureProxy(hostValue) : hostValue;
    const growing = growingBuiltinMethod(method, value);
    if (growing === undefined) return undefined;
    const { name, of } = growing;
    const arity = (method as { length: number }).length;
    if (of === 'text') {
      const text = isReference(value)
        ? realm.wrap(
            guard(() => HostString(value)),
            true,
          )
        : value;
      return accounting.onText?.(name, arity, text);
    }
    if (of === 'set') {
      const call = (other: unknown): unknown =>
        toRealm(ReflectApply(callable as (...a: unknown[]) => unknown, hostValue, [other]));
      return accounting.onSet?.(name, arity, held, realm.wrap(guard(call), true));
    }
    if (of === 'helper') return accounting.onHelper?.(held);
    if (of === 'function' || accounting.onCopy === null) return undefined;

    const { mostSlots, anotherItem } = accounting;
    let collected: unknown[] | undefined;
    // An item as the script holds it, read off the list once and through the membrane, like the script reads it
    const itemAt = (list: unknown[], index: number, secure: unknown[]): unknown => {
      const own = ReflectGetOwnPropertyDescriptor(list, index);
      if (own && !own.writable && !own.configurable && isReference(own.value)) {
        // (An object in a frozen list cannot be read behind a proxy of the list: a method of the list answers with it)
        if (ReflectGet(list, 'at') === HostArrayAt) return toRealm(secure.at(index));
        if (ReflectGet(list, 'slice') === HostArraySlice) {
          return toRealm(secure.slice(index, index + 1)[0]);
        }
      }
      return toRealm(ReflectGet(secure, index, secure));
    };
    const makesText = name === 'join' || name === 'toString' || name === 'toLocaleString';
    // (`inside`: a list inside the list, as the script holds it, to copy in the place of the list)
    const fill = (copy: unknown[], from: number, one = false, inside?: object): boolean => {
      if (of === 'iterator') {
        // The host makes the list, of one item more than the limit holds at most
        collected = (hostValue as { take(most: number): { toArray(): unknown[] } }).take(mostSlots + 1).toArray();
        anotherItem(collected.length);
        copy.length = collected.length;
        return true;
      }
      const secure = (inside ? inward.get(inside) : hostValue) as unknown[] | undefined;
      if (!secure) return false;
      const list = unwrapSecureProxy(secure);
      const length = from === 0 ? list.length : copy.length;
      const end = one ? from + 1 : length;
      for (let i = from; i < end; i++) {
        if (!(i in list)) continue;
        copy[i] = itemAt(list, i, secure);
        // (Its callback, or the text of an object, is asked for before the next item is read)
        if (name === 'flatMap' || (makesText && isReference(copy[i]))) break;
      }
      if (copy.length !== length) copy.length = length;
      return true;
    };
    // The list goes to the host through the membrane, which stands in front of what the script made. A list
    // with members of its own in the place of the two methods gives an ordinary one.
    const isOrdinary = (list: object): boolean =>
      ReflectGet(list, 'slice') === HostArraySlice && ReflectGet(list, 'concat') === HostArrayConcat;
    const handOver = (made: unknown[]): unknown => {
      const list =
        collected ?? (isOrdinary(value as object) ? (hostValue as unknown[]).slice(0, 0) : secured([])).concat(made);
      collected = undefined;
      return toRealm(list);
    };
    return accounting.onCopy(
      name,
      arity,
      held,
      realm.wrap(guard(fill), true),
      realm.wrap(guard(fill), false),
      realm.wrap(guard(handOver), true),
    );
  }

  /** `fn`, with what it throws as the script may catch it. */
  function guard<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
    return (...args) => {
      try {
        return fn(...args);
      } catch (thrown) {
        throw thrownToRealm(thrown);
      }
    };
  }

  const refuseWrite = (): never => {
    throw createSafeError(HOST_VALUE_READ_ONLY_MESSAGE, 'TypeError');
  };
  // What a script gets for push, sort, Map.prototype.set, ... read off a host object: called on
  // host data they would write to it without ever reaching the set trap.
  const refusedMethod = realm.wrap(refuseWrite, false);

  // The realm's own Object.prototype, read off an object the realm makes
  const realmObjectPrototype: unknown = ObjectGetPrototypeOf(realm.shell('object'));

  // A script never holds the host's `call`, `apply` or `bind`. They invoke their receiver, and
  // the only call into a host function this membrane prepares is one that goes through the
  // apply trap below. For `call` and `apply` read off a host function the script gets its own
  // realm's, read here off a function the realm makes, before any script runs: used on a host
  // function they end in that trap like any other call, and used on a function of the script
  // they are the script's own business. A host function is not bound for a script, as before
  // (a bound host function could never be handed over).
  const realmFunction = realm.shell('function');
  const realmCounterparts = new Map<unknown, unknown>([
    [HostFunctionCall, ReflectGet(realmFunction, 'call')],
    [HostFunctionApply, ReflectGet(realmFunction, 'apply')],
    [
      HostFunctionBind,
      realm.wrap((): never => {
        throw createSafeError(
          'A host function cannot be bound in the sandbox. Call it from a function of your own.',
          'TypeError',
        );
      }, false),
    ],
  ]);

  // The realm's own methods of a list for those that can make far more than it: a text or a number has no items of the
  // host, so the realm's does the work, within the memory limit (see chargeTo)
  const realmListMethods = new Map<unknown, (...args: unknown[]) => unknown>();

  function isAirlockProxy(value: object): boolean {
    return inward.has(value);
  }

  function isRealmValue(value: object): boolean {
    if (!isReference(realmObjectPrototype) || inward.has(value)) {
      return false;
    }
    let current: unknown = value;
    for (let depth = 0; depth < 32; depth++) {
      try {
        current = ObjectGetPrototypeOf(current as object);
      } catch {
        return false;
      }
      if (current === realmObjectPrototype) {
        return true;
      }
      if (!isReference(current)) {
        return false;
      }
    }
    return false;
  }
  /**
   * What a script may catch, by the rule of the double VM: a primitive, an error of the runtime, a value it
   * holds and one of its realm as they are, also where code of the host threw the guard of one. An error of
   * the host becomes one of the realm (see {@link RealmMembrane.own}), and any other object a safe error with
   * its name, message and code.
   */
  const thrownToRealm = (raised: unknown): unknown => {
    const thrown = unwrapGuard(raised);
    const own = realm.own(thrown);
    if (own !== thrown || !isReference(thrown) || isSafeError(thrown) || inward.has(thrown) || isRealmValue(thrown)) {
      return own;
    }
    return createSafeError(
      textMember(thrown, 'message') ?? 'Operation failed',
      textMember(thrown, 'name') || 'Error',
      textMember(thrown, 'code'),
    );
  };

  // What a script gets for test, exec and the methods a string calls on a regular expression of
  // the host: the pattern is not run for the script, at any security level.
  const refusedMatch = realm.wrap((): never => {
    throw createSafeError(HOST_REGEXP_MESSAGE, 'TypeError');
  }, false);

  function toHost<T>(value: T): T {
    return isReference(value) ? ((inward.get(value) as T | undefined) ?? value) : value;
  }

  /** A value of the host behind the membrane of this airlock */
  function secured<T extends object>(value: T): T {
    return createSecureProxy(value, {
      exposeToSandbox: toRealm,
      ownedBySandbox: isRealmValue,
      heldBySandbox: isAirlockProxy,
    });
  }

  function toRealm(value: unknown): unknown {
    if (!isReference(value)) {
      return value;
    }
    const known = outward.get(value);
    if (known) {
      return known;
    }
    if (inward.has(value)) {
      // Already an airlock proxy
      return value;
    }

    let hostProxy: object;
    if (isSecureProxy(value)) {
      hostProxy = value;
    } else if (isSafeError(value)) {
      // The host's inert errors: no prototype, frozen, nothing to climb
      return value;
    } else if (isRealmValue(value)) {
      // A value of the sandbox realm: the script's own, what the call gate re-created there, a promise of the realm
      return value;
    } else {
      // Everything else is wrapped
      hostProxy = secured(value);
    }

    accounting?.hand(PRICES.airlock);
    const callable = typeof hostProxy === 'function';
    if (callable) {
      const counterpart = realmCounterparts.get(unwrapSecureProxy(hostProxy));
      if (counterpart !== undefined) {
        outward.set(hostProxy, counterpart as object);
        return counterpart;
      }
    }
    const kind = callable ? 'function' : isList(hostProxy) ? 'array' : 'object';
    const method: unknown = callable ? unwrapSecureProxy(hostProxy) : undefined;

    // The iterator of a list, a Map, a Set or a list of bytes (see `steps` in ./realm-memory)
    const stepsOf = (method: unknown) => (): unknown => {
      const iterator = ReflectApply(method as () => Iterator<unknown>, hostProxy, []);
      const pairs = HOST_ITERATORS.get(unwrapSecureProxy(method as object)) === 'entries';
      return realm.wrap(
        guard((held: unknown[]): boolean => {
          const step = iterator.next();
          if (step.done) return false;
          const item = step.value;
          held[0] = toRealm(pairs ? (item as unknown[])[0] : item);
          if (pairs) held[1] = toRealm((item as unknown[])[1]);
          return true;
        }),
        false,
      );
    };

    // What a script reads for a key. The refusals apply on every read path: a method the get
    // trap withholds must not be had from a property descriptor instead.
    const readValue = (key: string | symbol): unknown => {
      const value: unknown = ReflectGet(hostProxy, key, hostProxy);
      if (typeof value === 'function' && !isRealmValue(value)) {
        const method = unwrapSecureProxy(value);
        // The realm's own iterator: one of the host would hand over each item in an object that needs two proxies
        const ofItems = HOST_ITERATORS.get(method);
        if (ofItems !== undefined && accounting)
          return accounting.steps(ofItems, realm.wrap(guard(stepsOf(value)), true));
        // The items of an iterator helper: known to a for...of by the function it reads
        if (key === Symbol.iterator && !callable) {
          const items = realmMethodFor(method, hostProxy, outward.get(hostProxy));
          if (items !== undefined) return items;
        }
        if (isMutatingBuiltinMethod(method)) {
          return refusedMethod;
        }
        if (isRegExpMatchMethod(method)) {
          return refusedMatch;
        }
      }
      return toRealm(value);
    };

    const handler = {
      get(_shell: object, key: string | symbol): unknown {
        try {
          return readValue(key);
        } catch (thrown) {
          throw thrownToRealm(thrown);
        }
      },
      has(_shell: object, key: string | symbol): boolean {
        try {
          return ReflectHas(hostProxy, key);
        } catch (thrown) {
          throw thrownToRealm(thrown);
        }
      },
      ownKeys(): (string | symbol)[] {
        try {
          return ReflectOwnKeys(hostProxy);
        } catch (thrown) {
          throw thrownToRealm(thrown);
        }
      },
      getOwnPropertyDescriptor(_shell: object, key: string | symbol): PropertyDescriptor | undefined {
        try {
          const descriptor = ReflectGetOwnPropertyDescriptor(hostProxy, key);
          if (!descriptor) {
            return undefined;
          }
          if (kind === 'array' && key === 'length') {
            // The one own property an array shell has itself: it must be reported non-configurable
            return { value: readValue(key), writable: true, enumerable: false, configurable: false };
          }
          // Every other property exists on the host object only, so it is reported configurable
          // (a proxy may not report a property its target lacks as non-configurable), and as plain
          // read-only data: the value the get trap would return.
          return {
            value: readValue(key),
            writable: false,
            enumerable: descriptor.enumerable === true,
            configurable: true,
          };
        } catch (thrown) {
          throw thrownToRealm(thrown);
        }
      },
      getPrototypeOf(): null {
        return null;
      },
      isExtensible(): boolean {
        return true;
      },
      set: refuseWrite,
      defineProperty: refuseWrite,
      deleteProperty: refuseWrite,
      setPrototypeOf: refuseWrite,
      preventExtensions: refuseWrite,
      apply(_shell: object, thisArg: unknown, args: ArrayLike<unknown>): unknown {
        // `args` is the array the engine built for the trap: read by index, never through its
        // methods (they are the sandbox realm's, and a script can replace those).
        //
        // The arguments go on as the script holds them: an airlock proxy stays one. Whatever the
        // callee does with an argument (a built-in hands it to a callback as its receiver, or
        // keeps it in the array it returns), what comes back to the script is the value it
        // passed, never the secure proxy behind it. Host code reads through the airlock proxy
        // like through any object; the gate for host functions copies what it stands for.
        const passed: unknown[] = [];
        for (let i = 0; i < args.length; i++) {
          passed[i] = args[i];
        }
        // The receiver is the one value the secure proxy needs as its own: it runs a method on
        // the host object behind it, and passes no other receiver on to host code.
        const receiver = toHost(thisArg);
        if (receiver !== thisArg || !isReference(thisArg)) {
          let own: ((...args: unknown[]) => unknown) | undefined;
          try {
            own = realmMethodFor(method, receiver, thisArg, hostProxy);
          } catch (thrown) {
            throw thrownToRealm(thrown);
          }
          // Not in a block: what it throws is an error of the realm already
          if (own !== undefined) return ReflectApply(own, undefined, passed);
        }
        try {
          const made: unknown = ReflectApply(hostProxy as (...a: unknown[]) => unknown, receiver, passed);
          // (What a function from `globals` answers with is data of the host)
          if (accounting && isBuiltinMethod(method)) {
            accounting.hand(sizeOfBuiltinResult(method, isReference(made) ? unwrapSecureProxy(made) : made));
          }
          return toRealm(made);
        } catch (thrown) {
          throw thrownToRealm(thrown);
        }
      },
      construct(): never {
        throw createSafeError('Host functions cannot be called with new', 'TypeError');
      },
    };

    const proxy = realm.makeProxy(realm.shell(kind), handler);
    outward.set(hostProxy, proxy);
    if (hostProxy !== value) {
      outward.set(value, proxy);
    }
    inward.set(proxy, hostProxy);
    return proxy;
  }

  function chargeTo(target: RealmAccounting): void {
    accounting = target;
    // (The realm's own by now, which reads its list of arguments within the memory limit)
    realmCounterparts.set(HostFunctionApply, ReflectGet(realmFunction, 'apply'));
    const realmList = realm.shell('array');
    for (const name of GROWING_LIST_METHODS) {
      realmListMethods.set(ReflectGet(Array.prototype, name), ReflectGet(realmList, name));
    }
  }

  return { toRealm, toHost, isRealmValue, isAirlockProxy, chargeTo };
}
