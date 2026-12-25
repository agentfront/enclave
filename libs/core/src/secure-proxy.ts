/**
 * Secure Proxy - Runtime Property Access Protection
 *
 * Wraps objects with Proxies that block access to dangerous properties like:
 * - constructor: Gives access to Function constructor for code execution
 * - __proto__: Prototype chain manipulation
 * - prototype: Prototype access
 *
 * This provides defense-in-depth against attacks like:
 * ```javascript
 * const m = 'const';
 * const Func = callTool[m + 'ructor'];  // Blocked!
 * ```
 *
 * @packageDocumentation
 */

import type { SecureProxyLevelConfig, SecurityLevel } from './types';
import { createSafeError, isSafeError, thrownMember } from './safe-error';
import {
  builtinMethodHomes,
  hasEngineStack,
  HOST_REGEXP_MESSAGE,
  HOST_VALUE_READ_ONLY_MESSAGE,
  hostFunctionText,
  isBuiltinMethod,
  isFunctionTextMethod,
  isMadeByHost,
  isMutatingBuiltinMethod,
  isOwnMutatingBuiltinMethod,
  isOwnRegExpMatchMethod,
  isRegExpMatchMethod,
  isSourceCompiler,
  NOT_PROVIDED_MESSAGE,
  SOURCE_COMPILER_MESSAGE,
} from './global-function-gate';
import { createCallableShell } from './callable-shell';
import { createAnsweringHandler, createObjectShell } from './object-shell';
import { chainedByScript, readByScript } from './sandbox-rejections';

// SECURITY (GHSA-3279 defense-in-depth): pin pristine reflection intrinsics at module load so the
// membrane traps below never re-read a global that could be overwritten to capture a raw target.
// In single-VM mode these traps run in the host realm (not sandbox-reachable), but pinning keeps the
// guarantee intact if this membrane is ever driven from a shared realm (e.g. a browser adapter).
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectToString = Object.prototype.toString;
const FunctionBind = Function.prototype.bind;
const ReflectGet = Reflect.get;
const ReflectSet = Reflect.set;
const ReflectDefineProperty = Reflect.defineProperty;
const ReflectGetOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;
const ReflectOwnKeys = Reflect.ownKeys;
const ReflectApply = Reflect.apply;
const ObjectIs = Object.is;
const StringValueOf = String.prototype.valueOf;
const ReflectHas = Reflect.has;
const ReflectDeleteProperty = Reflect.deleteProperty;
const ReflectPreventExtensions = Reflect.preventExtensions;
const ReflectConstruct = Reflect.construct;
const ObjectCreate = Object.create;
const ObjectGetPrototypeOf = Object.getPrototypeOf;
const HostObjectPrototype: object = Object.prototype;
// The Reflect namespace itself, pinned so `createSafeReflect` proxies the pristine object rather
// than whatever the `Reflect` binding resolves to when the safe runtime is assembled.
const ReflectObject = Reflect;

/** Whether a property key is an array index ('0' to '4294967294' in canonical form). */
function isArrayIndexKey(property: string | symbol): boolean {
  if (typeof property !== 'string') return false;
  const index = Number(property);
  return index >>> 0 === index && index !== 4294967295 && String(index) === property;
}

/**
 * Snapshot of every own value on the pristine `Reflect` namespace, taken at module load.
 *
 * `createSafeReflect` serves reads from this snapshot instead of re-reading the namespace, so a
 * later `Reflect.get = evil` in a shared realm cannot be observed through the sandbox's Reflect.
 * Pinning the namespace object alone is not enough: the proxy target's own properties stay
 * writable, so only a value snapshot closes the window. Every own property of `Reflect` is a data
 * property (the methods plus `Symbol.toStringTag`), so building the snapshot triggers no getters.
 */
const PINNED_REFLECT_VALUES = new Map<string | symbol, unknown>();
for (const key of ReflectOwnKeys(ReflectObject)) {
  PINNED_REFLECT_VALUES.set(key, ReflectGet(ReflectObject, key));
}

// Function constructors, pinned at module load. `createSafeReflect`'s construct guard compares
// against these: reading them live (`async function () {}.constructor`) walks a prototype whose
// `constructor` is writable, so a shared-realm attacker could point the comparison at a decoy and
// slip the real Function constructor past the check.
const FunctionCtor = Function;
// Intentional empty functions used only to reach the hidden function-constructor intrinsics.
/* eslint-disable @typescript-eslint/no-empty-function */
const AsyncFunctionCtor = async function () {}.constructor;
const GeneratorFunctionCtor = function* () {}.constructor;
const AsyncGeneratorFunctionCtor = async function* () {}.constructor;
/* eslint-enable @typescript-eslint/no-empty-function */

/**
 * Absolute floor for the membrane recursion cap.
 *
 * The recursion counter is a stack-safety backstop, NOT a security control: every level of the
 * membrane already blocks the dangerous properties, so the cap value never decides whether an
 * escape is possible. Its only job is to stop pathological recursion. It must therefore sit
 * comfortably above the deepest value that can legitimately reach the membrane (a tool result is
 * pre-sanitized to at most `maxSanitizeDepth`, which peaks at 50), or legitimate deep data would
 * be rejected (custom host globals are not sanitize-bounded, hence the generous ~5x headroom).
 * The membrane is lazy (one property access = one wrap = O(1) synchronous stack), so a large
 * value costs nothing. Exceeding the cap fails CLOSED (throws) — it must never hand back a raw
 * target.
 *
 * Exported so tests can derive their traversal depth from the real cap instead of hardcoding a
 * value that would silently rot if the cap changed.
 */
export const MIN_MEMBRANE_RECURSION_DEPTH = 256;

/**
 * Categorized blocked properties for defense-in-depth
 *
 * Organized by attack category to support per-security-level configuration
 */
export const BLOCKED_PROPERTY_CATEGORIES = {
  /**
   * Core prototype manipulation properties (always blocked except PERMISSIVE)
   */
  PROTOTYPE: new Set([
    'constructor',
    '__proto__',
    'prototype',
    '__defineGetter__',
    '__defineSetter__',
    '__lookupGetter__',
    '__lookupSetter__',
  ]),

  /**
   * Property-descriptor and prototype MUTATION gadgets. These are the primitives behind the
   * GHSA-3279 membrane self-leak (`Object.defineProperty(Object, 'getOwnPropertyDescriptor', hook)`
   * to intercept the trap's raw target) and classic prototype pollution (`setPrototypeOf`). They
   * are never needed by AgentScript and are already refused by the single-VM SafeObject
   * (`DANGEROUS_OBJECT_STATIC_METHODS`), so they are blocked at every level that blocks the
   * constructor (all except PERMISSIVE). Read-only reflection (getPrototypeOf, keys, entries,
   * getOwnPropertyNames) is intentionally NOT here: the membrane's own getPrototypeOf/ownKeys traps
   * already neutralize it for proxied values, and it has legitimate uses.
   */
  DESCRIPTOR_MUTATION: new Set([
    'getOwnPropertyDescriptor',
    'getOwnPropertyDescriptors',
    'defineProperty',
    'defineProperties',
    'setPrototypeOf',
  ]),

  /**
   * Node.js 24 Iterator helper method names
   * Blocked at STRICT/SECURE to prevent prototype chain access via iterators
   */
  ITERATOR_HELPERS: new Set(['toArray', 'forEach', 'some', 'every', 'find', 'reduce', 'flatMap', 'drop', 'take']),

  /**
   * Reflection properties on Object
   * Blocked at STRICT to prevent introspection attacks
   */
  REFLECTION: new Set([
    'getOwnPropertyDescriptor',
    'getOwnPropertyDescriptors',
    'getOwnPropertyNames',
    'getOwnPropertySymbols',
    'getPrototypeOf',
    'setPrototypeOf',
    'defineProperty',
    'defineProperties',
    'preventExtensions',
    'isExtensible',
    'seal',
    'isSealed',
    'freeze',
    'isFrozen',
  ]),

  /**
   * Timing API properties
   * Blocked at STRICT to prevent timing attacks
   */
  TIMING: new Set(['hrtime', 'timeOrigin']),
} as const;

/**
 * Type representing the available blocked property categories
 *
 * Each category groups related dangerous properties that can be selectively
 * blocked based on security level requirements.
 */
export type BlockedPropertyCategory = keyof typeof BLOCKED_PROPERTY_CATEGORIES;

/**
 * Get blocked properties for a security level
 *
 * @param level Security level
 * @returns Set of property names to block
 */
export function getBlockedPropertiesForLevel(level: SecurityLevel): Set<string> {
  const blocked = new Set<string>();

  // PERMISSIVE: No prototype blocking (handled by explicit config)
  // All other levels: Block core prototype manipulation AND the descriptor/prototype mutation
  // gadgets that enable the membrane self-leak + prototype pollution (GHSA-3279).
  if (level !== 'PERMISSIVE') {
    BLOCKED_PROPERTY_CATEGORIES.PROTOTYPE.forEach((p) => blocked.add(p));
    BLOCKED_PROPERTY_CATEGORIES.DESCRIPTOR_MUTATION.forEach((p) => blocked.add(p));
  }

  switch (level) {
    case 'STRICT':
      // Block everything
      BLOCKED_PROPERTY_CATEGORIES.ITERATOR_HELPERS.forEach((p) => blocked.add(p));
      BLOCKED_PROPERTY_CATEGORIES.REFLECTION.forEach((p) => blocked.add(p));
      BLOCKED_PROPERTY_CATEGORIES.TIMING.forEach((p) => blocked.add(p));
      break;
    case 'SECURE':
      // Block iterator helpers (potential sandbox escape vectors)
      BLOCKED_PROPERTY_CATEGORIES.ITERATOR_HELPERS.forEach((p) => blocked.add(p));
      break;
    case 'STANDARD':
    case 'PERMISSIVE':
      // Handled above
      break;
  }

  return blocked;
}

/**
 * Default blocked properties (for backward compatibility)
 */
const BLOCKED_PROPERTIES = new Set([
  // Code execution
  'constructor',

  // Prototype manipulation
  '__proto__',
  'prototype',

  // Legacy getter/setter definition
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',

  // Descriptor / prototype mutation gadgets (GHSA-3279 self-leak + prototype pollution)
  'getOwnPropertyDescriptor',
  'getOwnPropertyDescriptors',
  'defineProperty',
  'defineProperties',
  'setPrototypeOf',
]);

/**
 * Build blocked properties set from SecureProxyLevelConfig
 *
 * @param config The security level proxy configuration
 * @returns Set of property names to block
 */
export function buildBlockedPropertiesFromConfig(config: SecureProxyLevelConfig): Set<string> {
  const blocked = new Set<string>();

  if (config.blockConstructor) {
    blocked.add('constructor');
    // Blocking the constructor without blocking the descriptor/prototype mutation gadgets leaves
    // the GHSA-3279 self-leak open (patch Object.getOwnPropertyDescriptor, capture the trap's raw
    // target). These share the constructor's threat model and are never needed by AgentScript.
    BLOCKED_PROPERTY_CATEGORIES.DESCRIPTOR_MUTATION.forEach((p) => blocked.add(p));
  }

  if (config.blockPrototype) {
    blocked.add('__proto__');
    blocked.add('prototype');
  }

  if (config.blockLegacyAccessors) {
    blocked.add('__defineGetter__');
    blocked.add('__defineSetter__');
    blocked.add('__lookupGetter__');
    blocked.add('__lookupSetter__');
  }

  return blocked;
}

/**
 * Default SecureProxyLevelConfig (matches current behavior - blocks everything)
 */
export const DEFAULT_SECURE_PROXY_CONFIG: SecureProxyLevelConfig = {
  blockConstructor: true,
  blockPrototype: true,
  blockLegacyAccessors: true,
  proxyMaxDepth: 10,
  throwOnBlocked: true,
};

/**
 * Create a safe Reflect wrapper that blocks dangerous operations
 *
 * @param securityLevel The security level to apply
 * @returns A safe Reflect object or undefined (STRICT blocks Reflect entirely)
 */
export function createSafeReflect(securityLevel: SecurityLevel): typeof Reflect | undefined {
  // STRICT: Block Reflect entirely
  if (securityLevel === 'STRICT') {
    return undefined;
  }

  const dangerousMethods = new Set<string>(['setPrototypeOf']);

  // SECURE: Block additional methods
  if (securityLevel === 'SECURE') {
    dangerousMethods.add('apply');
    dangerousMethods.add('defineProperty');
  }

  // SECURITY: this proxy is installed as the sandbox's `Reflect` global (see vm-adapter), so every
  // MUTATING trap must be refused. With only a `get` trap defined, the defaults forward to the
  // target — `Reflect.get = evil` inside the sandbox wrote straight through to the HOST realm's
  // Reflect namespace, poisoning it for the host application and for any code that still reads it
  // live. The namespace the sandbox sees is read-only.
  const refuseMutation = (): never => {
    throw createSafeError('Reflect is read-only in the sandbox', 'SecurityError');
  };

  // `newTarget` is taken as a rest element, not an optional parameter: `Reflect.construct`
  // treats it as PRESENT as soon as a third argument is passed, so an explicit `undefined`
  // must still reach the native call (and throw) rather than be read as "omitted".
  const safeConstruct = (ctorTarget: unknown, args: unknown[], ...newTarget: unknown[]): unknown => {
    // Block Function, AsyncFunction, GeneratorFunction, AsyncGeneratorFunction constructors
    if (
      ctorTarget === FunctionCtor ||
      ctorTarget === AsyncFunctionCtor ||
      ctorTarget === GeneratorFunctionCtor ||
      ctorTarget === AsyncGeneratorFunctionCtor
    ) {
      throw createSafeError('Reflect.construct with function constructors is blocked', 'SecurityError');
    }
    if (newTarget.length === 0) {
      return ReflectConstruct(ctorTarget as new (...args: unknown[]) => unknown, args as unknown[]);
    }
    return ReflectConstruct(
      ctorTarget as new (...args: unknown[]) => unknown,
      args as unknown[],
      newTarget[0] as new (...args: unknown[]) => unknown,
    );
  };

  // Frozen and wrapped once: every read and the descriptor hand out this one function, and no reader can change it.
  const guardedConstruct = createSecureProxy(Object.freeze(safeConstruct));

  const safeReflect: typeof Reflect = new Proxy(ReflectObject, {
    set: refuseMutation,
    defineProperty: refuseMutation,
    deleteProperty: refuseMutation,
    setPrototypeOf: refuseMutation,
    preventExtensions: refuseMutation,

    getPrototypeOf: () => null,

    // A property is described as read-only data holding what a read of it returns.
    getOwnPropertyDescriptor(target, prop: string | symbol): PropertyDescriptor | undefined {
      const descriptor = ReflectGetOwnPropertyDescriptor(target, prop);
      if (!descriptor) {
        return undefined;
      }
      if (!descriptor.configurable) {
        throw createSafeError(`Reflect.${String(prop)} cannot be described in the sandbox`, 'SecurityError');
      }
      const value: unknown = ReflectGet(safeReflect, prop, safeReflect);
      if (value === undefined) {
        return undefined;
      }
      return { value, writable: false, enumerable: descriptor.enumerable === true, configurable: true };
    },

    get(_target, prop: string | symbol) {
      if (typeof prop === 'string' && dangerousMethods.has(prop)) {
        return undefined;
      }

      // Serve from the module-load snapshot: the proxy target's own properties are writable, so
      // re-reading them here would expose whatever the current realm holds. Keys absent from the
      // snapshot were not on the pristine namespace and are therefore never served.
      if (!PINNED_REFLECT_VALUES.has(prop)) {
        return undefined;
      }
      const value = PINNED_REFLECT_VALUES.get(prop);

      // Wrap Reflect.construct to block Function constructors
      if (typeof value === 'function' && prop === 'construct') {
        return guardedConstruct;
      }

      // SECURITY: never hand back the RAW native Reflect methods. Each is a host-realm function
      // whose prototype chain reaches the host Function constructor, and Reflect.get /
      // Reflect.getOwnPropertyDescriptor are reflection primitives whose STRING-LITERAL key
      // argument bypasses the AST computed-key guard. Wrapping in a secure proxy blocks
      // `.constructor` on the method and keeps every result behind the membrane.
      if (typeof value === 'function') {
        return createSecureProxy(value);
      }

      return value;
    },
  });
  return safeReflect;
}

/**
 * What sandbox code may catch from a call through the membrane.
 *
 * An error raised inside a host function (a `TypeError` from a built-in, a `MemoryLimitError` from
 * the tracker) is a host object with a live prototype chain: handing it to a script's `catch` block
 * is the same leak as handing out the function that threw it. Such an error is replaced by a safe
 * error with the same name, message and `code` (a text or a number).
 *
 * Only an `Error` of THIS realm is replaced. `instanceof` is false for a value the sandbox created
 * (what a script callback threw travels through unchanged) and for a safe error (it has no
 * prototype).
 */
function launderHostError(error: unknown): unknown {
  let isHostError = false;
  try {
    isHostError = error instanceof Error;
  } catch {
    // A hostile getPrototypeOf trap: the value is the script's own, pass it on.
  }
  if (!isHostError) {
    return error;
  }
  const hostError = error as Error;
  return createSafeError(
    String(thrownMember(hostError, 'message') ?? 'Operation failed'),
    String(thrownMember(hostError, 'name') || 'Error'),
    thrownMember(hostError, 'code'),
  );
}

/**
 * Properties that are specifically dangerous on Function objects
 */
const FUNCTION_BLOCKED_PROPERTIES = new Set([
  // Function object properties that could leak information
  'caller', // Deprecated but still exists
  'arguments', // Deprecated but still exists

  // Binding/applying could be used for exploitation
  // Note: We may want to allow these in some cases
  // 'bind',
  // 'call',
  // 'apply',
]);

/**
 * Options for secure proxy creation
 */
export interface SecureProxyOptions {
  /**
   * Security level configuration for the proxy
   * When provided, uses this to determine which properties to block
   */
  levelConfig?: SecureProxyLevelConfig;

  /**
   * Additional properties to block
   */
  additionalBlocked?: string[];

  /**
   * Maximum depth for recursive proxying
   * Default: 10
   */
  maxDepth?: number;

  /**
   * Custom handler for blocked property access
   * If not provided, returns undefined (or throws if throwOnBlocked is true)
   */
  onBlocked?: (target: unknown, property: string | symbol) => void;

  /**
   * Whether to throw an error when blocked properties are accessed.
   *
   * Default behavior:
   * - When using `createSecureProxy()` directly without options: `false` (returns undefined)
   * - When using security levels STRICT/SECURE/STANDARD: `true` (throws error)
   * - When using security level PERMISSIVE: `false` (returns undefined)
   *
   * When true, accessing blocked properties like 'constructor', '__proto__',
   * 'prototype' will throw a SecurityError instead of returning undefined.
   * This makes security violations explicit and easier to detect.
   *
   * **Breaking change note**: Prior versions returned undefined for all security levels.
   * Code that relied on silent undefined returns should either:
   * - Use PERMISSIVE security level, or
   * - Explicitly set `throwOnBlocked: false` in options
   */
  throwOnBlocked?: boolean;

  /**
   * Gate for calls into wrapped functions (used for host functions passed in `globals`).
   *
   * When set, a call through this proxy, or through any proxy derived from it (a method read off
   * a wrapped object), whose target `gates()` accepts is handed to `call(target, thisArg, args)`
   * instead of being invoked directly, and its return value is returned unwrapped: the gate is
   * responsible for producing a sandbox-safe value. Calling such a function with `new` is refused.
   *
   * `read(holder, member)` is told of every object and function of the host that comes out of a
   * wrapped object, before it is wrapped itself: what a property holds, what a built-in method
   * returns and, with `holder` undefined, what code of the host hands to a function of the sandbox.
   * A gate that keeps track of what the host provided follows it from there.
   */
  callGate?: {
    gates(target: unknown): boolean;
    call(target: unknown, thisArg: unknown, args: unknown[]): unknown;
    read?(holder: object | undefined, member: object): void;
  };

  /**
   * Applied to every value this membrane passes INTO a script callback (the arguments and the
   * receiver a host built-in calls it with), after the value has been wrapped. The single-VM
   * adapter uses it to put its airlock in front of those values as well (see ./realm-airlock):
   * a callback is called by host code, so what it receives does not come out of a trap.
   */
  exposeToSandbox?: (value: unknown) => unknown;

  /**
   * Whether an object was made in the sandbox realm (by the script, or for it). Such a value is
   * the script's own, wherever it comes back from: passed to a callback by a host built-in (the
   * object a script gave `reduce` to collect into), read out of what a built-in returned (a
   * function a `map` callback returned), or returned by a call. It leaves the membrane as it is,
   * never behind a proxy: a proxy would make the script's object read-only and would send a call
   * to the script's function through the gate for host functions. The test must only say yes to
   * what certainly is of that realm.
   */
  ownedBySandbox?: (value: object) => boolean;

  /**
   * Whether a value is the form in which the sandbox holds a value of the host: what
   * `exposeToSandbox` returned for it earlier (the single VM's airlock proxy). A script passes
   * such a value into a call as it is. Whatever the callee does with it (hands it on to a
   * function of the script, keeps it in what it returns), it leaves the membrane as it went in,
   * and it is not wrapped a second time.
   *
   * With this hook set, a built-in method of host data runs on host data only: on an object
   * that is not a value of the host the call is refused (see the apply trap).
   */
  heldBySandbox?: (value: object) => boolean;
}

/**
 * What a membrane keeps for an object: the proxy it made for it, or the guard (see argumentGuards).
 * A membrane with a call gate or a hook keeps its own, by that gate or hook and by configuration
 * (weakly, so they go away with it). A membrane without them shares its proxies by configuration.
 */
type ExecutionCaches = WeakMap<object, Map<string, WeakMap<object, object>>>;
const executionProxies: ExecutionCaches = new WeakMap();
const executionGuards: ExecutionCaches = new WeakMap();

function executionCache(
  caches: ExecutionCaches,
  options: SecureProxyOptions,
  cacheKey: string,
): WeakMap<object, object> | undefined {
  const owner = options.callGate ?? options.ownedBySandbox ?? options.heldBySandbox ?? options.exposeToSandbox;
  if (!owner) {
    return undefined;
  }
  let byConfig = caches.get(owner);
  if (!byConfig) {
    byConfig = new Map();
    caches.set(owner, byConfig);
  }
  let cache = byConfig.get(cacheKey);
  if (!cache) {
    cache = new WeakMap();
    byConfig.set(cacheKey, cache);
  }
  return cache;
}

/** Whether the ownedBySandbox or heldBySandbox hook is set: without them the membrane is read-only. */
function hasOwnershipHooks(options: SecureProxyOptions): boolean {
  return options.ownedBySandbox !== undefined || options.heldBySandbox !== undefined;
}

/**
 * WeakMap to track already-proxied objects to prevent infinite recursion
 * and ensure we return the same proxy for the same object with the same config.
 *
 * The outer WeakMap is keyed by target object.
 * The inner Map is keyed by a config signature string.
 * This allows the same object to be proxied with different blocking configs.
 */
const proxyCache = new WeakMap<object, Map<string, object>>();

/**
 * WeakSet to track proxy objects (for isSecureProxy checks)
 * This is separate from proxyCache because proxyCache keys are targets, not proxies.
 */
const proxySet = new WeakSet<object>();

/**
 * Reverse map from a secure proxy back to the exact object it wraps.
 *
 * Used to unwrap the `this` receiver when a proxied method is invoked: `proxy.method()`
 * calls `method` with `thisArg === proxy`, but a Proxy does not carry the class's private
 * (`#field`) brand, so such methods would throw. Unwrapping to the original target restores
 * correct `this` (and private-field access) while the method's return value is still wrapped.
 */
const proxyToTarget = new WeakMap<object, object>();

/**
 * Generate a cache key from all SecureProxyOptions that affect proxy behavior
 * This ensures different options create different proxies for the same target
 *
 * NOTE: onBlocked callback is intentionally excluded from cache key.
 * Having different callbacks for the same blocking configuration is unusual,
 * and including function identity would effectively disable caching.
 * If you need different callbacks, use different additionalBlocked values.
 */
function getFullCacheKey(options: SecureProxyOptions): string {
  const parts: string[] = [];

  // Level config signature
  if (options.levelConfig) {
    const cfg = options.levelConfig;
    parts.push(
      `L:${cfg.blockConstructor ? 'C' : 'c'}${cfg.blockPrototype ? 'P' : 'p'}${cfg.blockLegacyAccessors ? 'L' : 'l'}`,
    );
  } else {
    parts.push('L:default');
  }

  // Additional blocked properties (sorted for consistent keys)
  if (options.additionalBlocked && options.additionalBlocked.length > 0) {
    parts.push(`B:${[...options.additionalBlocked].sort().join(',')}`);
  }

  // Max depth (only include if non-default)
  const effectiveMaxDepth = options.maxDepth ?? options.levelConfig?.proxyMaxDepth ?? 10;
  if (effectiveMaxDepth !== 10) {
    parts.push(`D:${effectiveMaxDepth}`);
  }

  // Throw on blocked (only include if true)
  if (options.throwOnBlocked) {
    parts.push('T:1');
  }

  // The hooks decide whether writes reach the host value
  if (hasOwnershipHooks(options)) {
    parts.push('H:1');
  }

  return parts.join('|') || 'default';
}

/**
 * Built-in objects whose methods and accessors read internal slots, so they only work on the
 * original instance and never on a Proxy of it.
 *
 * These used to be handed to the sandbox UNWRAPPED ("not proxyable"): a Map or a typed array
 * passed in `globals`, the iterator a host array's `entries()` returns, a generator. Each one was
 * a raw host object in the script's hands, with the host's prototype chain behind it. They are
 * proxied like everything else; what makes them work is that the membrane always runs their
 * code against the original instance: a method call restores the instance as `this` (see the
 * apply trap), and a property read uses the instance as the receiver (see the get trap), which
 * is what an accessor such as `Map.prototype.size` or a typed array's `length` needs.
 */
const INTERNAL_SLOT_BUILTINS = new Set([
  '[object Map]',
  '[object Set]',
  '[object WeakMap]',
  '[object WeakSet]',
  '[object ArrayBuffer]',
  '[object SharedArrayBuffer]',
  '[object DataView]',
  '[object Int8Array]',
  '[object Uint8Array]',
  '[object Uint8ClampedArray]',
  '[object Int16Array]',
  '[object Uint16Array]',
  '[object Int32Array]',
  '[object Uint32Array]',
  '[object Float16Array]',
  '[object Float32Array]',
  '[object Float64Array]',
  '[object BigInt64Array]',
  '[object BigUint64Array]',
  '[object Date]',
  '[object RegExp]',
  // Generators and iterators
  '[object Generator]',
  '[object AsyncGenerator]',
  '[object Array Iterator]',
  '[object String Iterator]',
  '[object Map Iterator]',
  '[object Set Iterator]',
  '[object RegExp String Iterator]',
  '[object Iterator Helper]',
]);

/**
 * Types that need method binding when proxied
 * These types have internal slots that require `this` to be the original object
 * when calling their methods (e.g., Promise.prototype.then checks [[PromiseState]])
 */
const INTERNAL_SLOT_TYPES = new Set(['[object Promise]']);

/**
 * Host functions that call a callback with values of the host realm: the built-in methods of
 * host data (`forEach`, `map`, `sort`, `reduce`, a Map's `forEach`, ...), their bound forms, and
 * the JSON functions (a reviver or replacer is called with the holder object). The callbacks a
 * script passes to these are guarded (see guardArgument).
 */
const boundBuiltinMethods = new WeakSet<object>();

/** A method bound to the value it was read from (see memberAsRead) -> that method and that value. */
const boundMembers = new WeakMap<object, { method: object; holder: object }>();

/** The last object of a value's prototype chain (the value itself where it has no prototype); undefined where it cannot be asked. */
function chainRoot(value: object): object | undefined {
  let current = value;
  try {
    for (let depth = 0; depth < 64; depth++) {
      const next = ObjectGetPrototypeOf(current) as object | null;
      if (next === null) return current;
      current = next;
    }
  } catch {
    // Not known
  }
  return undefined;
}

/**
 * Whether a function and an object are of one realm: both prototype chains end in the same object. Such a
 * function is a method of the object's own kind (a value of another realm that the host passed on).
 */
function isOfSameRealm(fn: object, value: object): boolean {
  const root = chainRoot(fn);
  return root !== undefined && root !== fn && root === chainRoot(value);
}

/** Handed out in place of a host function that compiles source text (see isSourceCompiler). */
function refuseCompiling(): never {
  throw createSafeError(SOURCE_COMPILER_MESSAGE, 'TypeError');
}

// The guard of an object or function a script passed to a host function (see guardArgument in
// createSecureProxy). A guard hands values on through the membrane that made it, so it is kept
// the way that membrane's proxies are (see executionCache). The same object passed through another
// membrane gets that membrane's guard.
const argumentGuards = new WeakMap<object, Map<string, object>>();

// What each guard stands for, whichever membrane made it
const guardedArguments = new WeakMap<object, object>();

/** What the traps of a guard work on. Every guard of a membrane has the same traps. */
interface Guarded {
  original: object;
  /** The object a method was read from: it is called on that one */
  holder?: object;
  /** Whether it is the `then` of a value of the script (see settlerFor) */
  settles?: boolean;
}

// By the handler of the guard, which holds nothing but the traps
const guardRecords = new WeakMap<object, Guarded>();
const recordOf = (handler: object): Guarded => guardRecords.get(handler) as Guarded;

// Functions of the runtime that copy their arguments before anything of the host sees them
const copiesArguments = new WeakSet<object>();

/** Marks a function of the runtime that takes its arguments as the script passed them, and copies them itself. */
export function markCopiesArguments<T extends object>(fn: T): T {
  copiesArguments.add(fn);
  return fn;
}

/** The object or function of the script that a guard stands for; any other value as it is. */
export function unwrapGuard(value: unknown): unknown {
  return isProxyable(value) ? (guardedArguments.get(value) ?? value) : value;
}

// The functions a `then` of the script gets for the ones it was called with (see settlerFor)
const settlers = new WeakSet<object>();
const JsonParse = JSON.parse;
const JsonStringify = JSON.stringify;

/** What a script is told when it calls a built-in method of host data on an object of its own */
const HOST_RECEIVER_MESSAGE =
  'A built-in method of a value passed in globals can only be called on a value passed in globals. ' +
  'Use the method of the same name of your own value.';

/** What a script is told when it calls a built-in method of one kind of host value on another kind */
const HOST_RECEIVER_KIND_MESSAGE =
  'A built-in method of a value passed in globals can only be called on a value of the same kind ' +
  '(an array method on an array, a Map method on a Map).';

/**
 * Whether a host value is of the kind a built-in method belongs to: one of the prototypes the
 * method is defined on is in its prototype chain. The methods of `Object.prototype` are every
 * object's. A value that cannot be asked is not of the kind.
 */
function isOfBuiltinKind(receiver: object, homes: readonly object[]): boolean {
  for (let h = 0; h < homes.length; h++) {
    const home = homes[h];
    if (home === HostObjectPrototype) {
      return true;
    }
    try {
      let proto: unknown = ObjectGetPrototypeOf(receiver);
      for (let depth = 0; depth < 32 && proto !== null; depth++) {
        if (proto === home) {
          return true;
        }
        proto = ObjectGetPrototypeOf(proto as object);
      }
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Array methods that only compare their arguments with the elements of the receiver (and convert a
 * position with `valueOf`): they call no method of an argument with a host value. An array that a
 * built-in made holds a value of the script as its guard where the membrane has the ownership hooks,
 * and as it is where it has none (`list.concat([mine]).includes(mine)`), so an argument that has a
 * guard is looked up by it, and any other is passed as it is. The lookups of a Map or Set stay on the
 * guarded path: where a collection takes keys (`set`, `add`) it stores the guard, and a lookup must
 * use the same.
 */
const TypedArrayPrototype = ObjectGetPrototypeOf(Uint8Array.prototype) as Record<string, unknown>;
const COMPARING_BUILTINS: ReadonlySet<unknown> = new Set<unknown>([
  Array.prototype.includes,
  Array.prototype.indexOf,
  Array.prototype.lastIndexOf,
  TypedArrayPrototype['includes'],
  TypedArrayPrototype['indexOf'],
  TypedArrayPrototype['lastIndexOf'],
]);

/**
 * The built-in method that hands its own arguments on, to the elements of an array. Without the ownership
 * hooks they are passed as they are, as to any function of the host.
 */
const ArrayToLocaleString: unknown = Array.prototype.toLocaleString;

function passesHostValuesToCallbacks(fn: unknown, builtinMethod: boolean): boolean {
  if (COMPARING_BUILTINS.has(fn)) return false;
  return (
    builtinMethod ||
    fn === JsonParse ||
    fn === JsonStringify ||
    (typeof fn === 'function' && boundBuiltinMethods.has(fn))
  );
}

/**
 * Check if a value is a proxyable target (object or function). Every object and function is:
 * a value of the host realm that reached the sandbox unwrapped would bring the host's prototype
 * chain with it.
 */
function isProxyable(value: unknown): value is object {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

/** The `Object.prototype.toString` tag of a value (through pinned intrinsics). */
function builtinTag(value: object): string {
  // ReflectApply, not `.call`: `.call` resolves Function.prototype.call live, which a
  // shared-realm attacker can replace to intercept every tag check.
  try {
    return ReflectApply(ObjectToString, value, []) as string;
  } catch {
    return '';
  }
}

/** What a constructor answers for `prototype` where it would otherwise answer with no object. */
const INERT_PROTOTYPE: object = Object.freeze(Object.create(null));

const CONSTRUCT_PROBE: ProxyHandler<object> = { construct: () => INERT_PROTOTYPE };

/** Whether a value can be called with `new`, asked without calling it. */
function isConstructor(value: unknown): boolean {
  if (typeof value !== 'function') return false;
  try {
    ReflectConstruct(new Proxy(value, CONSTRUCT_PROBE) as new () => object, []);
    return true;
  } catch {
    return false;
  }
}

/** The traps of a proxy over a callable shell: the shell has none of the properties described, so each is configurable. */
function describedOnShell<U extends object>(handler: ProxyHandler<U>): ProxyHandler<U> {
  const describe = handler.getOwnPropertyDescriptor as (target: U, property: string | symbol) => PropertyDescriptor;
  return {
    ...handler,
    getOwnPropertyDescriptor(shell: U, property: string | symbol): PropertyDescriptor | undefined {
      const descriptor = describe(shell, property);
      return descriptor && { ...descriptor, configurable: true };
    },
  };
}

const RegExpPrototype = RegExp.prototype;
const RegExpGlobalFlag = ObjectGetOwnPropertyDescriptor(RegExpPrototype, 'global')?.get as (this: RegExp) => boolean;
const RegExpStickyFlag = ObjectGetOwnPropertyDescriptor(RegExpPrototype, 'sticky')?.get as (this: RegExp) => boolean;
const RegExpFlags = ObjectGetOwnPropertyDescriptor(RegExpPrototype, 'flags')?.get;
const RegExpSearch = RegExpPrototype[Symbol.search];

// The matches that set `lastIndex` to 0 first where the RegExp's `global` or `flags` property reads as global
const LAST_INDEX_RESETTING_MATCHES: ReadonlySet<unknown> = new Set([
  RegExpPrototype[Symbol.match],
  RegExpPrototype[Symbol.replace],
]);

/**
 * Whether a built-in method writes to the value it is called on (a RegExp match writes `lastIndex`). Asked where
 * the membrane is used on its own, for the methods of the realm it runs in.
 */
function changesReceiver(method: unknown, receiver: object): boolean {
  if (isOwnMutatingBuiltinMethod(method)) {
    return true;
  }
  if (!isOwnRegExpMatchMethod(method)) {
    return false;
  }
  const statefulFlag = regExpStatefulFlag(receiver);
  if (statefulFlag === undefined) {
    return !isStringObject(receiver);
  }
  if (statefulFlag) {
    return true;
  }
  // search sets a lastIndex other than 0 to 0 while it runs
  if (method === RegExpSearch) {
    return !ObjectIs(ReflectGet(receiver, 'lastIndex'), 0);
  }
  return LAST_INDEX_RESETTING_MATCHES.has(method) && !hasBuiltinFlagProperties(receiver);
}

/**
 * Whether the RegExp's own `global` or `sticky` flag is set, the flags `exec` goes by, read from the
 * RegExp itself and not through its properties; undefined where the value is not a RegExp.
 */
function regExpStatefulFlag(value: object): boolean | undefined {
  try {
    return ReflectApply(RegExpGlobalFlag, value, []) === true || ReflectApply(RegExpStickyFlag, value, []) === true;
  } catch {
    return undefined;
  }
}

/**
 * Whether a property is still what a guard describes after a definition: writable, and configurable but for the
 * `length` of an array (`fixed`). A field that a definition leaves out keeps its value on a property that is there,
 * and is false on a new one or on an accessor that becomes data.
 */
function staysAsDescribed(
  definition: PropertyDescriptor,
  current: PropertyDescriptor | undefined,
  fixed: boolean,
): boolean {
  const keepsKind = current !== undefined && ('value' in current || !('value' in definition));
  const writable = 'writable' in definition ? definition.writable === true : keepsKind;
  const configurable = 'configurable' in definition ? definition.configurable === true : current !== undefined;
  return writable && (configurable || fixed);
}

function isStringObject(value: object): boolean {
  try {
    ReflectApply(StringValueOf, value, []);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether `global` and `flags` of a RegExp are the built-in getters of `RegExp.prototype`, which read its own
 * flags. Only own descriptors and the prototype of the RegExp are looked at, so no code of the host runs.
 */
function hasBuiltinFlagProperties(regExp: object): boolean {
  if (ReflectGetOwnPropertyDescriptor(regExp, 'global') || ReflectGetOwnPropertyDescriptor(regExp, 'flags')) {
    return false;
  }
  if (ObjectGetPrototypeOf(regExp) !== RegExpPrototype) {
    return false;
  }
  return (
    ReflectGetOwnPropertyDescriptor(RegExpPrototype, 'global')?.get === RegExpGlobalFlag &&
    ReflectGetOwnPropertyDescriptor(RegExpPrototype, 'flags')?.get === RegExpFlags
  );
}

/**
 * Create a secure proxy that blocks dangerous property access
 *
 * Without the `ownedBySandbox` and `heldBySandbox` hooks it is read-only and stands functions and objects on shells (see
 * ./callable-shell and ./object-shell).
 *
 * @param target The object to wrap
 * @param options Configuration options
 * @returns A proxy that blocks dangerous property access
 */
export function createSecureProxy<T extends object>(target: T, options: SecureProxyOptions = {}): T {
  // Return primitives as-is
  if (!isProxyable(target)) {
    return target;
  }

  // Generate cache key based on all options that affect proxy behavior
  const cacheKey = getFullCacheKey(options);

  // The proxies of this execution, or the ones shared by configuration
  const ownProxies = executionCache(executionProxies, options, cacheKey);
  const lookupCached = (obj: object): object | undefined =>
    ownProxies ? ownProxies.get(obj) : proxyCache.get(obj)?.get(cacheKey);

  // The guards this membrane made for the objects that were passed to its host functions
  const ownGuards = executionCache(executionGuards, options, cacheKey);
  const lookupGuard = (obj: object): object | undefined =>
    ownGuards ? ownGuards.get(obj) : argumentGuards.get(obj)?.get(cacheKey);
  const storeGuard = (obj: object, guard: object): void => {
    if (ownGuards) {
      ownGuards.set(obj, guard);
      return;
    }
    let guards = argumentGuards.get(obj);
    if (!guards) {
      guards = new Map<string, object>();
      argumentGuards.set(obj, guards);
    }
    guards.set(cacheKey, guard);
  };

  // Check if already proxied with this config
  const cached = lookupCached(target);
  if (cached) {
    return cached as T;
  }

  // Build blocked set from levelConfig if provided, otherwise use defaults
  const baseBlocked = options.levelConfig
    ? buildBlockedPropertiesFromConfig(options.levelConfig)
    : new Set(BLOCKED_PROPERTIES);

  // Add any additional blocked properties
  const blockedSet = new Set([...baseBlocked, ...(options.additionalBlocked || [])]);

  // Use maxDepth from levelConfig if provided, otherwise from options or default.
  // Floor it so the (fail-closed) recursion cap can never sit below the deepest value that can
  // legitimately arrive; a higher cap only wraps MORE of the graph, so it is never less secure.
  const configuredMaxDepth = options.maxDepth ?? options.levelConfig?.proxyMaxDepth ?? 10;
  // A non-finite value (NaN/Infinity) would make `depth > maxDepth` never trip, silently
  // disabling the fail-closed backstop — reject it and fall back to the floor. Valid values are
  // floored so the cap can never sit below the deepest value that can legitimately arrive.
  const maxDepth = Number.isFinite(configuredMaxDepth)
    ? Math.max(configuredMaxDepth, MIN_MEMBRANE_RECURSION_DEPTH)
    : MIN_MEMBRANE_RECURSION_DEPTH;

  // Use throwOnBlocked from options or levelConfig (options takes precedence)
  const throwOnBlocked = options.throwOnBlocked ?? options.levelConfig?.throwOnBlocked ?? false;

  // Whether this membrane can tell a value the sandbox may hold as it is from a value of the
  // host (see ownedBySandbox and heldBySandbox). Without either hook everything is wrapped.
  const { ownedBySandbox, heldBySandbox } = options;
  const classifiesValues = hasOwnershipHooks(options);
  const passesAsItIs = (value: object): boolean =>
    (heldBySandbox !== undefined && heldBySandbox(value)) ||
    (ownedBySandbox !== undefined && !proxySet.has(value) && ownedBySandbox(value));

  // Without the hooks no write through the membrane reaches a host value; it is refused as a blocked name is.
  const readOnly = !classifiesValues;
  const readOnlyError = (action: string): Error =>
    createSafeError(
      `Security violation: ${action} is blocked. Values behind the membrane are read-only.`,
      throwOnBlocked ? 'SecurityError' : 'TypeError',
    );
  const refuseWrite = (action: string): boolean => {
    if (throwOnBlocked) {
      throw readOnlyError(action);
    }
    return false;
  };

  /**
   * A value of the host on its way into a function of the script that code of the host calls: an
   * argument, or the receiver. A host error (a rejection reason, say) arrives as a safe error, as a
   * thrown one does; a safe error is inert and passes as it is; a guard is the value it stands for;
   * every other object or function is the host's and is wrapped.
   */
  const toSandbox = (value: unknown): unknown => {
    if (!isProxyable(value)) {
      return value;
    }
    // A host value in the form the script holds it: what the script passed, handed on
    if (heldBySandbox && heldBySandbox(value)) {
      return value;
    }
    const laundered = guardedArguments.has(value) ? value : launderHostError(value);
    if (!isProxyable(laundered) || isSafeError(laundered)) {
      return options.exposeToSandbox ? options.exposeToSandbox(laundered) : laundered;
    }
    noteRead(undefined, laundered);
    // A value of the script's own realm is the script's: the object it gave `reduce` to
    // collect into comes back as it is, and stays writable. Everything else is the host's
    // and goes behind the membrane. (proxyWithDepth decides which is which, and resolves an
    // argument guard that a built-in handed back.)
    const wrapped = proxyWithDepth(laundered, 1);
    return options.exposeToSandbox ? options.exposeToSandbox(wrapped) : wrapped;
  };

  /** Tells the gate what came out of the host. What a guard stands for is the script's. */
  const noteRead = (holder: object | undefined, member: object): void => {
    const read = options.callGate?.read;
    if (!read || guardedArguments.has(member) || (holder === undefined && passesAsItIs(member))) return;
    read(holder, member);
  };

  /**
   * What stands in the host for an object or function of the script that a built-in method was given.
   *
   * Such a method runs in the host's realm, and it is not the only code there that sees the value: the
   * built-in may call it or one of its methods (a callback, `has` of the other collection in a set
   * operation, `toLocaleString` of an element), it may keep it in what it returns, and a method of the
   * host may run on that. All of them get the guard. It answers every property read from the script's
   * value, and a function is called through it with its arguments and its receiver behind the membrane
   * (`toSandbox`). What it answers, returns or throws, an element of an array included, is a guard as
   * well. So nothing in the host holds the script's value itself, and whatever comes back out of the
   * host is the script's where it is a guard and the host's where it is not. That goes for every operation of
   * the host on the object: reading, calling, writing, testing for a name, listing and describing it.
   *
   * Without the ownership hooks nothing tells the script's values from the host's on their way out. There
   * an element, and what a callback returns or throws, is kept as it is, and comes back wrapped.
   *
   * Its own properties are listed as they are, so a function that copies or serializes the object
   * sees the same data. A value that is behind the membrane gets a guard as well.
   *
   * It stands on a fresh object, not on the script's: a frozen member of the target would have to be
   * reported as it is (proxy invariant), unguarded.
   */
  const guardArgument = (value: unknown): unknown => {
    if (!isProxyable(value) || guardedArguments.has(value)) return value;
    const existing = lookupGuard(value);
    if (existing) return existing;
    const guard = makeGuard({ original: value });
    storeGuard(value, guard);
    return guard;
  };

  const makeGuard = (guarded: Guarded): object => {
    const { original } = guarded;
    const shell = typeof original === 'function' ? () => undefined : Array.isArray(original) ? [] : ObjectCreate(null);
    const handler = ObjectCreate(guardTraps) as ProxyHandler<object>;
    guardRecords.set(handler, guarded);
    const guard = new Proxy(shell as object, handler);
    guardedArguments.set(guard, original);
    return guard;
  };

  /** What the script returned or threw, for code of the host that may keep it */
  const kept = (value: unknown): unknown => (classifiesValues ? guardArgument(value) : value);

  /** Does something with an object of the script for code of the host, which gets a guard of what it throws */
  const askSandbox = <A extends unknown[], R>(operation: (...args: A) => R, ...args: A): R => {
    try {
      return operation(...args);
    } catch (thrown) {
      throw kept(thrown);
    }
  };

  const readGuarded = ({ original }: Guarded, property: string | symbol): unknown => {
    const member: unknown = askSandbox(ReflectGet, original, property, original);
    if (typeof member === 'function' && (!classifiesValues || property === 'then')) {
      return makeGuard({ original: member, holder: original, settles: classifiesValues });
    }
    return isArrayIndexKey(property) && Array.isArray(original) ? kept(member) : guardArgument(member);
  };

  /**
   * A function that code of the host passed to the `then` of a value of the script: it awaits the value,
   * or a callback of a host promise returned it. What the script settles it with goes to the host, so it is
   * passed as a guard.
   */
  const settlerFor = (settle: (value: unknown) => unknown): unknown => {
    const settler = (value: unknown): void => {
      settle(guardArgument(value));
    };
    settlers.add(settler);
    return toSandbox(settler);
  };

  const guardTraps: ProxyHandler<object> = {
    get(_shell, property) {
      return readGuarded(recordOf(this), property);
    },
    has(_shell, property) {
      return askSandbox(ReflectHas, recordOf(this).original, property);
    },
    // A function that lists the object (to copy or to serialize it, as JSON.stringify does)
    // sees the script's own properties, each as a data property holding what a read gives.
    ownKeys() {
      return askSandbox(ReflectOwnKeys, recordOf(this).original);
    },
    getOwnPropertyDescriptor(shell, property) {
      const guarded = recordOf(this);
      const descriptor = askSandbox(ReflectGetOwnPropertyDescriptor, guarded.original, property);
      if (!descriptor) return undefined;
      const fixed = property === 'length' && Array.isArray(shell);
      return {
        value: readGuarded(guarded, property),
        writable: true,
        enumerable: descriptor.enumerable === true,
        configurable: !fixed,
      };
    },
    // What a host function stores in the object is a host value like any other
    set(_shell, property, stored) {
      const { original } = recordOf(this);
      return askSandbox(ReflectSet, original, property, toSandbox(stored), original);
    },
    defineProperty(shell, property, descriptor) {
      if ('get' in descriptor || 'set' in descriptor) return false;
      const { original } = recordOf(this);
      const current = askSandbox(ReflectGetOwnPropertyDescriptor, original, property);
      const fixed = property === 'length' && Array.isArray(shell);
      if (!staysAsDescribed(descriptor, current, fixed)) return false;
      const defined = ObjectCreate(null) as PropertyDescriptor;
      if ('value' in descriptor) defined.value = toSandbox(descriptor.value);
      if ('writable' in descriptor) defined.writable = descriptor.writable;
      if ('enumerable' in descriptor) defined.enumerable = descriptor.enumerable;
      if ('configurable' in descriptor) defined.configurable = descriptor.configurable;
      return askSandbox(ReflectDefineProperty, original, property, defined);
    },
    deleteProperty: () => false,
    // The shell stays extensible: on any other the engine would refuse what the traps answer.
    preventExtensions: () => false,
    apply(_shell, receiver: unknown, args: unknown[]) {
      const { original, holder, settles } = recordOf(this);
      const passed = args.map((arg) =>
        settles && typeof arg === 'function' ? settlerFor(arg as (value: unknown) => unknown) : toSandbox(arg),
      );
      let answer: unknown;
      try {
        answer = ReflectApply(original as (...a: unknown[]) => unknown, holder ?? toSandbox(receiver), passed);
      } catch (thrown) {
        throw kept(thrown);
      }
      return holder ? guardArgument(answer) : kept(answer);
    },
  };

  /**
   * The arguments a function of the host is called with: guards, whatever the function is. Without the
   * ownership hooks only a function that calls its callbacks with host values gets them (see
   * passesHostValuesToCallbacks).
   */
  const preparedArguments = (fn: object, builtinMethod: boolean, args: unknown[]): unknown[] => {
    if (!classifiesValues) {
      return passesHostValuesToCallbacks(fn, builtinMethod) && fn !== ArrayToLocaleString
        ? args.map(guardArgument)
        : args;
    }
    if (copiesArguments.has(fn)) {
      return args;
    }
    return args.map(
      COMPARING_BUILTINS.has(fn) ? (arg) => (isProxyable(arg) ? (lookupGuard(arg) ?? arg) : arg) : guardArgument,
    );
  };

  /** What a script may catch in place of what code of the host threw: a guard is the value it stands for */
  const unguarded = (thrown: unknown): unknown => (classifiesValues ? unwrapGuard(thrown) : thrown);

  // Create inner function for recursive proxying with depth tracking
  function proxyWithDepth<U extends object>(obj: U, depth: number): U {
    // Return primitives as-is
    if (!isProxyable(obj)) {
      return obj;
    }

    // An argument guard (see guardArgument) that a host built-in kept in what it returned
    // stands for the value it was made for: that value is what leaves the membrane.
    if (guardedArguments.has(obj)) {
      const guarded = guardedArguments.get(obj) as U;
      if (!classifiesValues) {
        return guarded;
      }
      // A guard is made for whatever a built-in was called with, which is a value of the script
      // only as a rule: it leaves like any other value.
      obj = guarded;
    }

    // Check cache first with config key
    const cachedProxy = lookupCached(obj);
    if (cachedProxy) {
      return cachedProxy as U;
    }

    // A value the script may hold as it is (its own, or a host value in the form it holds one).
    // Asked after the cache, so only for a value this membrane has not wrapped before, and never
    // for the value the caller of createSecureProxy asked to have wrapped.
    if (depth > 0 && passesAsItIs(obj)) {
      return obj;
    }

    // However it was come by: read, answered by a method, handed to a callback, or the object this membrane is made for
    if (isSourceCompiler(obj)) {
      return proxyWithDepth(refuseCompiling as unknown as U, depth + 1);
    }

    // Recursion backstop. Fail CLOSED: returning the raw target here would hand sandbox code an
    // unwrapped reference whose prototype chain reaches the host Function constructor (the
    // reported `.bind`-chain / deep-graph escape). Throwing keeps the membrane total.
    if (depth > maxDepth) {
      throw createSafeError(
        `Security violation: secure-proxy recursion depth (${maxDepth}) exceeded. ` +
          `The value cannot be exposed without breaking the sandbox barrier.`,
        'SecurityError',
      );
    }

    // Whether this object's own code reads internal slots (see INTERNAL_SLOT_BUILTINS)
    const hasInternalSlots = INTERNAL_SLOT_BUILTINS.has(builtinTag(obj));

    // Without the hooks a function stands on a shell of another realm (see ./callable-shell), an object on a fresh one
    // (see ./object-shell).
    const isFunction = typeof obj === 'function';
    const createShell = (): object | undefined =>
      isFunction ? createCallableShell(isConstructor(obj)) : createObjectShell(obj);
    const shell = classifiesValues ? undefined : createShell();

    // What any trap throws, without the hooks (see createAnsweringHandler): a host error as a safe error, and an object
    // that is not an Error wrapped like a returned one.
    const thrownToSandbox = (thrown: unknown): unknown => {
      const laundered = launderHostError(thrown);
      if (!isProxyable(laundered) || isSafeError(laundered) || proxySet.has(laundered)) {
        return laundered;
      }
      return proxyWithDepth(laundered, depth + 1);
    };

    // With the hooks: a host error that a call threw as a safe error, and what a getter or a setter threw left to the
    // airlock in front (see ./realm-airlock).
    const thrownByCall = (thrown: unknown): unknown =>
      classifiesValues ? launderHostError(unguarded(thrown)) : thrown;
    const thrownByAccessor = unguarded;

    // Without the hooks a script holds this proxy itself: a constructor answers `prototype` with an object.
    const lendsRealmPrototype = (holder: object, property: string | symbol, answer: unknown): boolean =>
      !classifiesValues && property === 'prototype' && !isProxyable(answer) && isConstructor(holder);

    // What a read of a blocked name answers where it does not throw.
    const blockedAnswer = (holder: object, property: string | symbol): unknown =>
      lendsRealmPrototype(holder, property, undefined) ? INERT_PROTOTYPE : undefined;

    // For methods on objects with internal slots (like Promise), we need to:
    // 1. Bind the method to the original object so internal slot checks pass
    // 2. Proxy the bound method to block constructor access
    // This prevents attacks like: callTool(...).then.constructor
    const memberAsRead = (holder: object, member: object): unknown => {
      noteRead(holder, member);
      if (isSourceCompiler(member)) {
        return proxyWithDepth(refuseCompiling, depth + 1);
      }
      if (typeof member === 'function' && INTERNAL_SLOT_TYPES.has(builtinTag(holder))) {
        let boundMethod: object;
        try {
          boundMethod = ReflectApply(FunctionBind, member, [holder]);
        } catch (error) {
          throw thrownByAccessor(error);
        }
        if (isBuiltinMethod(member)) {
          boundBuiltinMethods.add(boundMethod);
        }
        boundMembers.set(boundMethod, { method: member, holder });
        noteRead(holder, boundMethod);
        return proxyWithDepth(boundMethod, depth + 1);
      }
      return proxyWithDepth(member, depth + 1);
    };

    const handler: ProxyHandler<U> = {
      get(_shell: U, property: string | symbol, receiver: unknown): unknown {
        // Convert symbol to string for checking
        const propName = typeof property === 'symbol' ? property.toString() : property;

        // A non-configurable, non-writable data property must be reported with its exact
        // value (proxy invariant), so it can neither be wrapped nor hidden. Primitives are
        // inert and safe to hand back — this covers constants such as Math.PI and hardened
        // slots pinned to undefined. An object or function cannot be handed back: it would
        // cross the barrier unwrapped and its prototype chain reaches the host Function
        // constructor, so deny the read instead. Throwing always satisfies the invariant.
        const descriptor = ObjectGetOwnPropertyDescriptor(obj, property);
        if (descriptor && !descriptor.configurable && descriptor.writable === false && 'value' in descriptor) {
          const exactValue: unknown = descriptor.value;
          if (isProxyable(exactValue) || lendsRealmPrototype(obj, property, exactValue)) {
            throw createSafeError(
              `Security violation: Access to '${String(propName)}' is blocked. ` +
                `This property cannot be exposed without breaking the sandbox barrier.`,
              'SecurityError',
            );
          }
          return exactValue;
        }

        // Block dangerous properties. Every descriptor shape that would force the trap's
        // return value has been handled above, so denying here is invariant-safe.
        if (typeof propName === 'string' && blockedSet.has(propName)) {
          if (options.onBlocked) {
            options.onBlocked(obj, propName);
          }

          if (throwOnBlocked) {
            throw createSafeError(
              `Security violation: Access to '${propName}' is blocked. ` +
                `This property can be used for sandbox escape attacks.`,
              'SecurityError',
            );
          }
          return blockedAnswer(obj, property);
        }

        // Block function-specific properties if target is a function
        if (typeof obj === 'function' && typeof propName === 'string' && FUNCTION_BLOCKED_PROPERTIES.has(propName)) {
          if (options.onBlocked) {
            options.onBlocked(obj, propName);
          }

          if (throwOnBlocked) {
            throw createSafeError(
              `Security violation: Access to '${propName}' is blocked. ` +
                `This property can be used for sandbox escape attacks.`,
              'SecurityError',
            );
          }
          return undefined;
        }

        // The stack of an error stays with the code that made it (see hasEngineStack)
        if (property === 'stack' && hasEngineStack(obj)) {
          return undefined;
        }

        // Get the actual value. An accessor runs on the object it is read from, as a method does, not
        // on this proxy: one of the host is the host's own code on its own object, and one of the script
        // is not handed a proxy of the host. (An accessor of a built-in with internal slots, a Map's size
        // or a typed array's length, takes nothing else.)
        let value: unknown;
        try {
          value = ReflectGet(obj, property, hasInternalSlots || receiver === proxy ? obj : receiver);
        } catch (error) {
          throw thrownByAccessor(error);
        }

        if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
          // (Without the hooks the reader may be code of the application, whose rejections are its own)
          if (classifiesValues) readByScript(obj, property, value);
          return memberAsRead(obj, value as object);
        }

        return lendsRealmPrototype(obj, property, value) ? INERT_PROTOTYPE : value;
      },

      // Block setting dangerous properties
      set(_shell: U, property: string | symbol, value: unknown, receiver: unknown): boolean {
        const propName = typeof property === 'symbol' ? property.toString() : property;

        // Block setting dangerous properties
        if (typeof propName === 'string' && blockedSet.has(propName)) {
          if (options.onBlocked) {
            options.onBlocked(obj, propName);
          }
          if (throwOnBlocked) {
            throw createSafeError(
              `Security violation: Setting '${propName}' is blocked. ` +
                `This property can be used for sandbox escape attacks.`,
              'SecurityError',
            );
          }
          return false; // Silently fail
        }

        if (readOnly) {
          return refuseWrite(`Setting '${propName}'`);
        }

        try {
          return ReflectSet(obj, property, value, receiver);
        } catch (error) {
          throw thrownByAccessor(error);
        }
      },

      // Block defining dangerous properties
      defineProperty(_shell: U, property: string | symbol, descriptor: PropertyDescriptor): boolean {
        const propName = typeof property === 'symbol' ? property.toString() : property;

        if (typeof propName === 'string' && blockedSet.has(propName)) {
          if (options.onBlocked) {
            options.onBlocked(obj, propName);
          }
          if (throwOnBlocked) {
            throw createSafeError(
              `Security violation: Defining '${propName}' is blocked. ` +
                `This property can be used for sandbox escape attacks.`,
              'SecurityError',
            );
          }
          return false;
        }

        if (readOnly) {
          return refuseWrite(`Defining '${propName}'`);
        }

        return ReflectDefineProperty(obj, property, descriptor);
      },

      deleteProperty(_shell: U, property: string | symbol): boolean {
        if (readOnly) {
          return refuseWrite(`Deleting '${String(property)}'`);
        }
        return ReflectDeleteProperty(obj, property);
      },

      preventExtensions(_shell: U): boolean {
        if (readOnly) {
          return refuseWrite('Preventing extensions');
        }
        return ReflectPreventExtensions(obj);
      },

      has(_shell: U, property: string | symbol): boolean {
        return ReflectHas(obj, property);
      },

      // Filter blocked property names from enumeration (Object.keys, Object.entries, etc.)
      // Must respect proxy invariants: non-configurable own properties cannot be hidden
      ownKeys(_shell: U): (string | symbol)[] {
        const keys = ReflectOwnKeys(obj);
        return keys.filter((key) => {
          const keyStr = typeof key === 'symbol' ? key.toString() : key;
          // Keep non-blocked properties
          if (typeof keyStr !== 'string' || !blockedSet.has(keyStr)) {
            return true;
          }
          // Must keep non-configurable properties (proxy invariant)
          const descriptor = ObjectGetOwnPropertyDescriptor(obj, key);
          if (descriptor && !descriptor.configurable) {
            return true;
          }
          // Filter out blocked configurable properties
          return false;
        });
      },

      // Hide blocked properties from property descriptor queries (defense-in-depth)
      // Must respect proxy invariants: non-configurable properties must return actual descriptor
      getOwnPropertyDescriptor(_shell: U, property: string | symbol): PropertyDescriptor | undefined {
        const propName = typeof property === 'symbol' ? property.toString() : property;
        const descriptor = ReflectGetOwnPropertyDescriptor(obj, property);
        if (property === 'stack' && descriptor?.configurable && hasEngineStack(obj)) {
          return { value: undefined, writable: true, enumerable: descriptor.enumerable === true, configurable: true };
        }

        // Mirror the get trap: a non-configurable, non-writable data property must be reported
        // with its exact value (proxy invariant), so an object/function value cannot be wrapped
        // or hidden and would cross the barrier unwrapped via `descriptor.value`. Deny the read
        // instead (throwing satisfies the invariant); primitives are inert and safe to report.
        if (descriptor && !descriptor.configurable && descriptor.writable === false && 'value' in descriptor) {
          const exactValue: unknown = descriptor.value;
          if (exactValue !== null && (typeof exactValue === 'object' || typeof exactValue === 'function')) {
            throw createSafeError(
              `Security violation: Access to property descriptor for '${String(propName)}' is blocked. ` +
                `This property cannot be exposed without breaking the sandbox barrier.`,
              'SecurityError',
            );
          }
          return descriptor;
        }

        // Accessor descriptors expose raw getter/setter functions. A non-configurable accessor
        // must be reported with its exact get/set (proxy invariant), so it cannot be wrapped —
        // deny it if it carries a function whose prototype chain reaches the host constructor.
        if (
          descriptor &&
          !descriptor.configurable &&
          (typeof descriptor.get === 'function' || typeof descriptor.set === 'function')
        ) {
          throw createSafeError(
            `Security violation: Access to property descriptor for '${String(propName)}' is blocked. ` +
              `This property cannot be exposed without breaking the sandbox barrier.`,
            'SecurityError',
          );
        }

        // A non-configurable property that is still writable is described with the value a read answers with.
        if (descriptor && !descriptor.configurable) {
          if (!('value' in descriptor)) {
            return descriptor;
          }
          // A blocked name must stay listed (proxy invariant), so it is described without its value.
          if (typeof propName === 'string' && blockedSet.has(propName)) {
            if (options.onBlocked) {
              options.onBlocked(obj, propName);
            }
            return { ...descriptor, value: blockedAnswer(obj, property) };
          }
          const writableValue: unknown = descriptor.value;
          if (isProxyable(writableValue)) {
            return { ...descriptor, value: memberAsRead(obj, writableValue) };
          }
          if (lendsRealmPrototype(obj, property, writableValue)) {
            return { ...descriptor, value: INERT_PROTOTYPE };
          }
          return descriptor;
        }

        // Return undefined (or throw) for blocked configurable properties
        if (typeof propName === 'string' && blockedSet.has(propName)) {
          if (options.onBlocked) {
            options.onBlocked(obj, propName);
          }
          if (throwOnBlocked) {
            throw createSafeError(
              `Security violation: Access to property descriptor for '${propName}' is blocked. ` +
                `This property can be used for sandbox escape attacks.`,
              'SecurityError',
            );
          }
          return undefined;
        }

        // A configurable accessor's getter/setter may be safely proxied so the descriptor never
        // hands back a raw function whose prototype chain reaches the host Function constructor.
        if (descriptor && (typeof descriptor.get === 'function' || typeof descriptor.set === 'function')) {
          return {
            ...descriptor,
            get: typeof descriptor.get === 'function' ? proxyWithDepth(descriptor.get, depth + 1) : descriptor.get,
            set: typeof descriptor.set === 'function' ? proxyWithDepth(descriptor.set, depth + 1) : descriptor.set,
          };
        }

        // Wrap object/function values so a descriptor read cannot hand back a raw reference that
        // the get trap would have proxied (a configurable property's value may be safely wrapped).
        if (descriptor && 'value' in descriptor) {
          const value: unknown = descriptor.value;
          if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
            return { ...descriptor, value: memberAsRead(obj, value as object) };
          }
          if (lendsRealmPrototype(obj, property, value)) {
            return { ...descriptor, value: INERT_PROTOTYPE };
          }
        }

        return descriptor;
      },

      // Block getPrototypeOf to prevent prototype chain walking
      getPrototypeOf(): object | null {
        // Return null to hide the prototype chain
        return null;
      },

      // Block setPrototypeOf
      setPrototypeOf(): boolean {
        return false;
      },

      // Intercept function calls to proxy return values
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Proxy handler signature requires any for compatibility
      apply(_shell: any, thisArg: any, argArray: any[]): any {
        // Preserve the ORIGINAL instance as `this`. When the sandbox calls `proxy.method()`,
        // thisArg is our proxy; running the method with the proxy as `this` breaks methods
        // that read `#private` fields (a Proxy lacks the class's private brand). Unwrap a
        // known secure proxy back to its wrapped target before invoking the method. This only
        // affects proxies WE created, and the method's return value is still wrapped below.
        const receiverIsReference = thisArg !== null && (typeof thisArg === 'object' || typeof thisArg === 'function');
        const wrappedReceiver = receiverIsReference ? proxyToTarget.get(thisArg) : undefined;
        const unwrappedThis = wrappedReceiver !== undefined ? wrappedReceiver : thisArg;

        // The text of a host function is a fixed form, never its source: asked of a function
        // of the host, toString (and toLocaleString, which calls it) answer with that form.
        // Before the gate: the answer is not a call into the function.
        if (classifiesValues && typeof wrappedReceiver === 'function' && isFunctionTextMethod(obj)) {
          return hostFunctionText(wrappedReceiver);
        }

        // A function that settles what code of the host awaits (see settlerFor)
        if (settlers.has(obj)) {
          ReflectApply(obj as unknown as (...args: unknown[]) => unknown, undefined, argArray);
          return undefined;
        }

        // Gated functions (host functions from `globals`) are called by the gate, which
        // enforces the limits and returns a value that is already safe for the sandbox.
        // A method bound to the value it was read from is gated as that method, on that value.
        const boundMember = boundMembers.get(obj);
        const gatedFunction = boundMember ? boundMember.method : obj;

        // A built-in method that would change a value of the host is not run on one, however the
        // caller came by it, and with the hooks no pattern is run either (see ./realm-airlock, which
        // refuses both where they are read).
        const changed = boundMember ? boundMember.holder : wrappedReceiver;
        if (changed !== undefined) {
          if (classifiesValues && isMutatingBuiltinMethod(gatedFunction)) {
            throw createSafeError(HOST_VALUE_READ_ONLY_MESSAGE, 'TypeError');
          }
          if (classifiesValues && isRegExpMatchMethod(gatedFunction)) {
            throw createSafeError(HOST_REGEXP_MESSAGE, 'TypeError');
          }
          if (!classifiesValues && changesReceiver(gatedFunction, changed)) {
            throw readOnlyError('Calling a built-in method that changes the value');
          }
        }
        if (options.callGate && options.callGate.gates(gatedFunction)) {
          // Only a receiver this membrane wrapped is passed on, and the gate leaves out one that is
          // not known to be the host's. A script value as `this` never reaches a host function, for the
          // same reason its arguments are copied first (see sanitizeArguments in global-function-gate).
          const wrappedHolder = unwrappedThis !== thisArg ? unwrappedThis : undefined;
          const hostReceiver = boundMember ? boundMember.holder : wrappedHolder;
          return options.callGate.call(gatedFunction, hostReceiver, argArray);
        }

        // A built-in method of host data runs on host data only. Its arguments are prepared for
        // host code (a guard in place of a script object, a wrapper in place of a callback), and
        // on host data that is where they stay: nothing of the script is called with them except
        // through those guards.
        //
        // And on host data of its own kind: an array method on an array, a Date method on a
        // Date. What a method reads off its receiver, returns and reports in an error is what
        // the membrane expects of it only for the kind of value it is defined for.
        const homes = builtinMethodHomes(obj);
        const builtinMethod = homes !== undefined;
        if (builtinMethod && heldBySandbox !== undefined && receiverIsReference) {
          if (wrappedReceiver === undefined) {
            throw createSafeError(HOST_RECEIVER_MESSAGE, 'TypeError');
          }
          if (!isOfBuiltinKind(wrappedReceiver, homes)) {
            throw createSafeError(HOST_RECEIVER_KIND_MESSAGE, 'TypeError');
          }
        }

        // With the ownership hooks, a function that is not a built-in method is run from here on if it
        // is known to be the host's.
        if (classifiesValues && !builtinMethod && !isMadeByHost(gatedFunction as object)) {
          throw createSafeError(NOT_PROVIDED_MESSAGE, 'TypeError');
        }

        // The receiver. With the hooks a function of the host runs on a value of the host only. Without
        // them one that is not known to be the host's runs on the object itself where both are of one
        // realm, and otherwise gets the receiver as the caller holds it: wrapped.
        let receiver: unknown = unwrappedThis;
        if (wrappedReceiver !== undefined && !builtinMethod) {
          if (classifiesValues) {
            receiver = isMadeByHost(wrappedReceiver) ? wrappedReceiver : undefined;
          } else if (!isMadeByHost(obj) && !isOfSameRealm(obj, wrappedReceiver)) {
            receiver = thisArg;
          }
        }

        // Call the original function
        let result: unknown;
        try {
          result = ReflectApply(
            obj as unknown as (...args: unknown[]) => unknown,
            receiver,
            preparedArguments(obj, builtinMethod, argArray),
          );
        } catch (error) {
          throw thrownByCall(error);
        }

        // Proxy the return value if it's an object or function
        if (isProxyable(result)) {
          // (Without the hooks the caller may be code of the application, whose rejections are its own)
          if (classifiesValues) chainedByScript(gatedFunction, result);
          const holder = boundMember ? boundMember.holder : builtinMethod ? wrappedReceiver : undefined;
          if (holder) {
            noteRead(holder, result);
          }
          return proxyWithDepth(result, depth + 1);
        }

        return result;
      },

      // Intercept constructor calls to proxy the created instance. Without this, code such as
      // `new (wrappedCtor)()` would return a RAW object whose prototype chain reaches the
      // host Function constructor — the same escape class the apply trap closes for calls.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Proxy handler signature requires any for compatibility
      construct(_shell: any, argArray: any[], newTarget: any): any {
        // A gated host function is only ever called; constructing one would hand back a raw
        // host instance without going through the gate.
        if (options.callGate && options.callGate.gates(boundMembers.get(obj)?.method ?? obj)) {
          throw createSafeError('Host functions cannot be called with new', 'TypeError');
        }

        // When invoked as `new (proxy)(...)`, newTarget is the proxy itself; reading its
        // blocked `.prototype` would fail, so fall back to the original constructor.
        let instance: unknown;
        try {
          const constructor = obj as unknown as new (...args: unknown[]) => unknown;
          instance = ReflectConstruct(constructor, argArray, newTarget === proxy ? constructor : newTarget);
        } catch (error) {
          throw thrownByCall(error);
        }

        // Proxy the instance so the created object stays behind the security barrier.
        if (isProxyable(instance)) {
          return proxyWithDepth(instance, depth + 1);
        }

        return instance;
      },
    };
    const answers = shell && isFunction ? describedOnShell(handler) : handler;
    const proxy = new Proxy(
      (shell ?? obj) as U,
      classifiesValues ? answers : createAnsweringHandler(answers, thrownToSandbox, isFunction ? undefined : obj),
    );

    // Cache the proxy with config key
    if (ownProxies) {
      ownProxies.set(obj, proxy);
    } else {
      let objCacheMap = proxyCache.get(obj);
      if (!objCacheMap) {
        objCacheMap = new Map<string, object>();
        proxyCache.set(obj, objCacheMap);
      }
      objCacheMap.set(cacheKey, proxy);
    }

    // Track the proxy in the WeakSet for isSecureProxy checks
    proxySet.add(proxy);
    // Record proxy -> target so method calls can restore the original `this` (see apply trap).
    proxyToTarget.set(proxy, obj);

    return proxy;
  }

  return proxyWithDepth(target, 0);
}

/**
 * Wrap multiple globals with secure proxies
 *
 * @param globals Object containing global values to wrap
 * @param options Proxy options
 * @returns New object with all values wrapped in secure proxies
 */
export function wrapGlobalsWithSecureProxy(
  globals: Record<string, unknown>,
  options: SecureProxyOptions = {},
): Record<string, unknown> {
  const wrapped: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(globals)) {
    if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
      wrapped[key] = createSecureProxy(value as object, options);
    } else {
      // Primitives don't need proxying
      wrapped[key] = value;
    }
  }

  return wrapped;
}

/**
 * Create a secure version of standard library objects
 *
 * This creates proxied versions of Math, JSON, Array, Object, etc.
 * that block access to dangerous properties.
 */
export function createSecureStandardLibrary(options: SecureProxyOptions = {}): Record<string, unknown> {
  return wrapGlobalsWithSecureProxy(
    {
      Math,
      JSON,
      Array,
      Object,
      String,
      Number,
      Date,
      // Note: We intentionally don't include:
      // - Function (dangerous)
      // - eval (dangerous)
      // - Proxy, Reflect (meta-programming)
    },
    options,
  );
}

/**
 * Check if an object is a secure proxy
 *
 * @param obj Object to check
 * @returns true if the object is wrapped in a secure proxy
 */
export function isSecureProxy(obj: unknown): boolean {
  // A proxied function is a secure proxy too (its typeof is 'function', not 'object')
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) {
    return false;
  }
  return proxySet.has(obj as object);
}

/**
 * The object a secure proxy wraps or a guard stands for, or `value` itself when it is neither.
 *
 * For host code that must read a sandbox value's internal slots, which a proxy does not carry
 * (a proxied Date fails `Date.prototype.getTime`). Never hand the result back to the sandbox.
 */
export function unwrapSecureProxy<T>(value: T): T {
  let current: unknown = value;
  while (current !== null && (typeof current === 'object' || typeof current === 'function')) {
    const target = proxyToTarget.get(current as object) ?? guardedArguments.get(current as object);
    if (target === undefined) break;
    current = target;
  }
  return current as T;
}

/**
 * Clear the proxy cache
 *
 * @deprecated This function always throws an error. WeakMap and WeakSet entries are
 * automatically garbage collected when their target objects become unreachable.
 * Manual cache clearing is not supported or necessary.
 *
 * @throws {Error} Always throws to inform callers that this operation is not supported
 */
export function clearProxyCache(): void {
  throw new Error(
    'clearProxyCache is not supported. WeakMap/WeakSet entries are automatically garbage collected when target objects become unreachable.',
  );
}
