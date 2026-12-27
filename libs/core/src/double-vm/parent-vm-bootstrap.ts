/**
 * Parent VM Bootstrap Script Generator
 *
 * Generates the JavaScript code that runs inside the Parent VM.
 * The Parent VM is responsible for:
 * - Creating and managing the Inner VM where user code runs
 * - Intercepting and validating all tool calls from the Inner VM
 * - Applying enhanced security validation (rate limiting, pattern detection)
 * - Proxying validated tool calls to the host
 *
 * @packageDocumentation
 */

import type { NormalizedToolNamespace } from '@enclave-vm/ast';
import type { SerializableParentValidationConfig, SerializableSuspiciousPattern } from './types';
import type { SecurityLevel } from '../types';
import {
  GROWING_LIST_METHODS,
  HOST_VALUE_READ_ONLY_MESSAGE,
  HOST_REGEXP_MESSAGE,
  NOT_PROVIDED_MESSAGE,
  SOURCE_COMPILER_MESSAGE,
} from '../global-function-gate';
import { globalFunctionLimitMessage } from '../tool-bridge';
import { TOOL_NAMESPACE_FACTORY_SOURCE } from '../tool-namespaces';
import { MEMBERS_PER_TICK } from '../bounded-json';
import { CONSOLE_FACTORY_SOURCE, TEXT_WITHIN_SOURCE, UTF8_LENGTH_SOURCE } from '../console-handler';
import { REALM_STEPS_FN } from '../realm-long-lists';
import { REALM_REGEX_BACKSTOP_SOURCE as INNER_REALM_REGEX_BACKSTOP_SOURCE } from '../realm-regex-backstop';
import { REALM_TICK_FN, realmTickSource } from '../deadline-guard';
import { PRICES } from '../handed-over';
import { CLOCK_FAILED, RANDOM_FAILED, REALM_CLOCK_SOURCE } from '../realm-clock';
import { booleanLiteral, numericLiteral } from '../enclave-options';
import { STACK_CAPTURE_OFF_SOURCE } from '../realm-stack';
import { realmArrayAccountingSource } from '../realm-memory';
import { REALM_FOR_OF_SOURCE } from '../realm-for-of';
import { START_OF_MAIN } from '../script-jobs';
import { realmJsonSource } from '../realm-json';
import { realmSafeGlobalsSource } from '../realm-safe-globals';
import { REALM_SAFE_REFLECT_SOURCE, realmReflectBlockedMethods } from '../realm-safe-reflect';
import { REALM_PROTOTYPE_FREEZER_SOURCE } from '../realm-prototypes';
import { REALM_PROXY_GUARD_SOURCE } from '../realm-proxy';
import { checkReplayResumeAt, copyReplayedCalls, type ReplayedCall } from '../replayed-calls';

/**
 * Recursion backstop for the in-VM secure-proxy membranes.
 *
 * The counter is a stack-safety limit, NOT a security control: every membrane level already
 * blocks the dangerous properties, so this number never decides whether an escape is possible.
 * Exceeding it must fail CLOSED (throw) — returning the raw target used to hand sandbox code an
 * unwrapped host reference (the reported `.bind`-chain escape inflated the counter past the old
 * cap of 10 and received a raw function whose chain reaches the host Function constructor).
 * It sits well above the deepest value that can legitimately arrive (a tool result is
 * pre-sanitized to at most `maxSanitizeDepth`, which peaks at 50; custom host globals are not
 * sanitize-bounded, hence the generous ~5x headroom) so legitimate data is never rejected. The
 * membrane is lazy (one property access = one wrap = O(1) synchronous stack), so a large value
 * costs nothing in stack depth or performance.
 */
const MEMBRANE_MAX_RECURSION_DEPTH = 256;

/**
 * Options for generating the parent VM bootstrap script
 */
export interface ParentVmBootstrapOptions {
  /** User code to execute (already transformed by ast-guard) */
  userCode: string;

  /** Timeout for the inner VM in milliseconds */
  innerTimeout: number;

  /** Maximum iterations allowed in loops */
  maxIterations: number;

  /** Maximum tool calls allowed */
  maxToolCalls: number;

  /**
   * Tool bridge mode used for host tool calls.
   * @default 'string'
   */
  toolBridgeMode: 'string' | 'direct';

  /**
   * Maximum size (in bytes) of a tool request/response payload.
   * @default 5 * 1024 * 1024 (5MB)
   */
  toolBridgeMaxPayloadBytes: number;

  /**
   * Whether to sanitize stack traces in the sandbox.
   * Prevents host stack frame/path leakage via `error.stack` when user code catches errors.
   */
  sanitizeStackTraces: boolean;

  /** Security level for dangerous global removal */
  securityLevel: SecurityLevel;

  /** Serialized validation config */
  validationConfig: SerializableParentValidationConfig;

  /** Serialized suspicious patterns */
  suspiciousPatterns: SerializableSuspiciousPattern[];

  /** List of property names to block via secure proxy */
  blockedProperties: string[];

  /** Whether composite reference handles are allowed (for string concatenation) */
  allowComposites?: boolean;

  /** Memory limit in bytes (0 = unlimited) */
  memoryLimit?: number;

  /** See `ExecutionContext.setsArrayConstructor` */
  setsArrayConstructor?: boolean;

  /** Whether to throw errors instead of returning undefined for blocked properties */
  throwOnBlocked?: boolean;

  /**
   * Maximum number of calls into host functions passed in `globals`
   * @default 1000
   */
  maxGlobalFunctionCalls?: number;

  /** Validated tool namespaces to bind in the inner VM */
  toolNamespaces?: readonly NormalizedToolNamespace[];

  /**
   * The global names the inner realm may hold (`realmGlobals: 'allowlist'`). When set, every
   * other global is removed from the inner realm before the script runs, the safe standard
   * globals that are not on the list are not defined, and regular expressions cannot be executed
   * there. Absent: only the security level's dangerous globals are removed.
   */
  realmGlobalAllowlist?: readonly string[];

  /** The run's `replayedCalls` */
  replayedCalls?: readonly ReplayedCall[];

  /** The run's `replayedCallsResumeAtMs` */
  replayedCallsResumeAtMs?: number;
}

/**
 * Node.js 24 dangerous globals that should be removed per security level
 * (Same as in vm-adapter.ts)
 *
 * Defense-in-depth: Even though codeGeneration.strings=false blocks
 * new Function() from strings, removing Function entirely eliminates
 * any potential bypass vectors discovered in the future.
 *
 * ATK-RECON-01 identified these accessible globals as attack surface:
 * Function, eval, Proxy, Reflect, WeakRef, FinalizationRegistry,
 * SharedArrayBuffer, Atomics, gc, WebAssembly, globalThis
 */
const NODEJS_24_DANGEROUS_GLOBALS: Record<SecurityLevel, string[]> = {
  STRICT: [
    // Code execution - CRITICAL
    'Function', // Constructor for functions - primary escape vector
    'eval', // Direct code execution
    'globalThis', // Indirect access to all globals

    // Metaprogramming - sandbox escape vectors
    'Proxy', // Can intercept all operations
    'Reflect', // Metaprogramming primitive

    // Memory/timing attacks
    'SharedArrayBuffer', // Spectre/timing attacks
    'Atomics', // Shared memory operations
    'gc', // Force garbage collection (shouldn't be exposed)

    // Future/experimental APIs
    'Iterator', // Iterator helpers
    'AsyncIterator', // Async iterator helpers
    'ShadowRealm', // New realm creation (major escape risk)
    'WeakRef', // Can observe GC behavior
    'FinalizationRegistry', // Can observe GC behavior
    'performance', // Timing information
    'Temporal', // New date/time API
  ],
  SECURE: [
    // Code execution - CRITICAL
    'Function',
    'eval',
    'globalThis',

    // Most dangerous metaprogramming
    'Proxy',

    // Memory/timing attacks
    'SharedArrayBuffer',
    'Atomics',
    'gc',

    // Future APIs
    'Iterator',
    'AsyncIterator',
    'ShadowRealm',
    'WeakRef',
    'FinalizationRegistry',
  ],
  STANDARD: [
    // Code execution - always block these
    'Function',
    'eval',

    // Memory/timing attacks
    'SharedArrayBuffer',
    'Atomics',
    'gc',

    // Definitely dangerous
    'ShadowRealm',
    'WeakRef',
    'FinalizationRegistry',
  ],
  PERMISSIVE: [
    // Even PERMISSIVE should block the most dangerous
    'ShadowRealm', // Too dangerous to allow
    'gc', // Shouldn't be exposed at all
    'SharedArrayBuffer', // Spectre risk
    'Atomics', // Goes with SharedArrayBuffer
    'FinalizationRegistry', // The collector calls its functions, at a time of its own
  ],
};

/**
 * Source of an expression evaluated in the inner realm as soon as that realm exists. Its value is
 * the function that removes globals from the realm at the end of setup; compiling it first means
 * it holds the realm's pristine intrinsics whatever setup replaces afterwards.
 *
 * `scrub(remove, keep)`:
 * - `remove`: the global names to delete, or `null` for every own key of the global object;
 * - `keep`: names that are never deleted;
 * - returns the keys that still resolve as a global afterwards, for the caller to shadow.
 *
 * Two facts about `node:vm` shape it (both verified on Node 22 and 24):
 *
 * 1. The intrinsics live on the realm's own global object, not on the sandbox object passed to
 *    `vm.createContext`: `'Function' in sandbox` is false and `delete sandbox.Function` does
 *    nothing. A `delete` evaluated INSIDE the realm removes the name from both.
 * 2. A bare identifier is also resolved through the PROTOTYPE CHAIN of the global object, so
 *    `constructor`, `toString`, `valueOf`, `hasOwnProperty`, `__lookupGetter__`, ... all name a
 *    function. The scrub therefore ends that chain (`setPrototypeOf(global, null)`), and reports
 *    any inherited name that still resolves. (The sandbox object has its own chain, which the
 *    realm consults FIRST: see where the inner context is created.)
 */
const INNER_REALM_SCRUB_SOURCE = `
(function () {
  'use strict';
  var global = globalThis;
  var getOwnPropertyNames = Object.getOwnPropertyNames;
  var getOwnPropertySymbols = Object.getOwnPropertySymbols;
  var getPrototypeOf = Object.getPrototypeOf;
  var setPrototypeOf = Object.setPrototypeOf;

  return function scrub(remove, keep) {
    var kept = { __proto__: null };
    var i;
    var j;
    for (i = 0; i < keep.length; i++) kept[keep[i]] = true;

    var targets = [];
    if (remove) {
      for (i = 0; i < remove.length; i++) targets[targets.length] = remove[i];
    } else {
      var names = getOwnPropertyNames(global);
      for (i = 0; i < names.length; i++) targets[targets.length] = names[i];
      var symbols = getOwnPropertySymbols(global);
      for (i = 0; i < symbols.length; i++) targets[targets.length] = symbols[i];
    }

    // What the global object inherits resolves as a bare identifier too.
    var inherited = [];
    try {
      var hops = 0;
      for (var proto = getPrototypeOf(global); proto !== null && hops < 32; proto = getPrototypeOf(proto)) {
        hops++;
        var protoNames = getOwnPropertyNames(proto);
        for (j = 0; j < protoNames.length; j++) inherited[inherited.length] = protoNames[j];
      }
    } catch (e) {}
    try { setPrototypeOf(global, null); } catch (e) {}

    var left = [];
    for (i = 0; i < targets.length; i++) {
      var key = targets[i];
      if (typeof key === 'string' && kept[key] === true) continue;
      try { delete global[key]; } catch (e) {}
      if (key in global) left[left.length] = key;
    }
    for (i = 0; i < inherited.length; i++) {
      if (kept[inherited[i]] !== true && inherited[i] in global) left[left.length] = inherited[i];
    }
    return left;
  };
})()
`.trim();

/**
 * Source of an expression evaluated in the pristine inner realm. Its value is the function that
 * runs `parallel(items, fn)` once the parent realm has checked the arguments: it calls the
 * script's callback for every item and awaits the results with the inner realm's own
 * `Promise.all`.
 *
 * Doing this in the inner realm keeps two parent-realm objects out of the script's hands: the
 * resolving functions that `Promise.all` passes to the `then` of each result (a callback may
 * return any thenable), and the array the results arrive in.
 */
const INNER_REALM_PARALLEL_SOURCE = `
(function () {
  'use strict';
  var RealmPromise = Promise;
  var all = Promise.all;
  var reject = Promise.reject;
  var apply = Reflect.apply;
  return function runParallel(items, length, callback) {
    var results = [];
    try {
      for (var i = 0; i < length; i++) {
        results[i] = callback(items[i], i, items);
      }
    } catch (error) {
      // As from the async function this replaces: a callback that throws rejects the promise.
      return apply(reject, RealmPromise, [error]);
    }
    return apply(all, RealmPromise, [results]);
  };
})()
`.trim();

/**
 * How many arguments the stack reserve pushes (see INNER_REALM_GUARD_SOURCE): 8 bytes each, so
 * 64 KB.
 *
 * The size follows from one measured fact: V8 refuses to compile a function for its first call
 * when less than about 40 KB of stack is left (39.9 KB with Node.js 24, 46.4 KB with Node.js 22).
 * Below that, any function of the runtime that has not run yet in this process throws a
 * RangeError at its call site, in the middle of whatever was calling it. With half this reserve
 * (the first version) a host function passed in globals could run and then fail to hand its
 * result back. 64 KB is that zone plus room for the frames between the script and the deepest
 * call of the runtime's own code (measured: under 10 KB). Code the application supplied gets a
 * larger reserve of its own, where it starts: see ../stack-reserve.
 *
 * The check costs about 2.7 microseconds (the engine pushes every argument).
 */
export const STACK_RESERVE_ARGUMENTS = 8192;

/**
 * Source of an expression evaluated in a pristine sandbox realm (the inner realm of the double
 * VM, the one realm of the single VM). Its value is that realm's half of the membrane:
 * `makeProxy(target, parentHandler, onShell)`, `wrap(fn, needsReserve)`, `own(value)` (what a
 * script may be handed in place of a thrown value or a rejection reason) and `shell(kind)`.
 *
 * Why the membrane needs a half in the script's realm: an error is created in the realm of the
 * function that is running when it is raised, and a stack overflow is raised at the ENTRY of the
 * function that no longer fits. A script that recurses until the stack is full and then touches a
 * membrane proxy overflows at the entry of the trap, before any catch of the trap exists: the
 * RangeError it catches is a raw object of the trap's realm, never laundered. With a host function
 * called directly from inner-realm code (the memory accounting hook was one) it is a HOST error,
 * and its constructor chain reaches the one Function constructor that can generate code.
 *
 * So the first frame a script enters is always a function of its own realm:
 *
 * - a Proxy handler is an inner-realm object whose traps call the parent realm's traps inside a
 *   try block;
 * - every parent or host function that inner-realm code holds directly is wrapped the same way.
 *
 * Whatever comes out of that try block is passed on only if a script may have it: a primitive,
 * an object without a prototype (the runtime's inert errors), or an object of this realm.
 * Anything else is replaced by an error of this realm with the same name and message. The catch
 * runs in this realm as well, so if IT overflows, that error is this realm's too.
 *
 * The stack reserve: a call (and a construct) first checks that some stack is left, by calling a
 * function with STACK_RESERVE_ARGUMENTS arguments, which the engine has to push. With less room
 * than that the script gets a RangeError of its own realm before anything of the runtime has
 * started. The runtime's code therefore never begins at a nearly full stack, where a failure
 * halfway through is not something it is written for. Reading a property (the get trap and the
 * other traps) is not checked: it happens far too often for a check of this price.
 */
export const INNER_REALM_GUARD_SOURCE = `
(function () {
  'use strict';
  var apply = Reflect.apply;
  var reflectGet = Reflect.get;
  var reflectGetPrototypeOf = Reflect.getPrototypeOf;
  var ProxyCtor = Proxy;
  var ObjectPrototype = Object.prototype;
  var RealmError = Error;
  var RealmRangeError = RangeError;
  var RealmTypeError = TypeError;
  var freeze = Object.freeze;
  var defineProperty = Object.defineProperty;
  var reflectDefineProperty = Reflect.defineProperty;
  var reflectDeleteProperty = Reflect.deleteProperty;
  var reflectGetOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;
  var reflectIsExtensible = Reflect.isExtensible;
  var reflectOwnKeys = Reflect.ownKeys;
  var reflectPreventExtensions = Reflect.preventExtensions;
  var reflectSetPrototypeOf = Reflect.setPrototypeOf;
  var isArray = Array.isArray;

  var pad = [];
  for (var i = 0; i < ${STACK_RESERVE_ARGUMENTS}; i++) pad[i] = 0;
  function nothing() {}
  function reserve() {
    apply(nothing, undefined, pad);
  }

  function passes(value) {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return true;
    var proto = reflectGetPrototypeOf(value);
    if (proto === null) return true;
    for (var depth = 0; depth < 32; depth++) {
      if (proto === ObjectPrototype) return true;
      proto = reflectGetPrototypeOf(proto);
      if (proto === null) return false;
    }
    return false;
  }

  function own(thrown) {
    var ok = false;
    try { ok = passes(thrown); } catch (e) { ok = false; }
    if (ok) return thrown;
    var name = 'Error';
    var message = 'Operation failed';
    try { var n = reflectGet(thrown, 'name'); if (typeof n === 'string') name = n; } catch (e) { /* keep the default */ }
    try { var m = reflectGet(thrown, 'message'); if (typeof m === 'string') message = m; } catch (e) { /* keep the default */ }
    var Ctor = name === 'RangeError' ? RealmRangeError : (name === 'TypeError' ? RealmTypeError : RealmError);
    var error = new Ctor(message);
    if (name && error.name !== name) {
      defineProperty(error, 'name', { __proto__: null, value: name, writable: true, enumerable: false, configurable: true });
    }
    return error;
  }

  function wrap(fn, needsReserve) {
    return function () {
      if (needsReserve) reserve();
      try {
        return apply(fn, undefined, arguments);
      } catch (thrown) {
        throw own(thrown);
      }
    };
  }

  // The traps every membrane proxy shares. 'this' is the proxy's handler, whose 'p' is the parent
  // realm's handler. A trap the parent handler does not define behaves as if there were none.
  // (One function body for all of them: this text is compiled for every execution.)
  function trap(name, fallback, needsReserve) {
    return function () {
      var p = this.p;
      var parentTrap = p[name];
      if (needsReserve) reserve();
      try {
        return parentTrap ? apply(parentTrap, p, arguments) : apply(fallback, undefined, arguments);
      } catch (thrown) {
        throw own(thrown);
      }
    };
  }
  var traps = freeze({
    __proto__: null,
    get: trap('get', Reflect.get, false),
    set: trap('set', Reflect.set, false),
    has: trap('has', Reflect.has, false),
    deleteProperty: trap('deleteProperty', Reflect.deleteProperty, false),
    defineProperty: trap('defineProperty', Reflect.defineProperty, false),
    getOwnPropertyDescriptor: trap('getOwnPropertyDescriptor', reflectGetOwnPropertyDescriptor, false),
    ownKeys: trap('ownKeys', reflectOwnKeys, false),
    getPrototypeOf: trap('getPrototypeOf', reflectGetPrototypeOf, false),
    setPrototypeOf: trap('setPrototypeOf', Reflect.setPrototypeOf, false),
    isExtensible: trap('isExtensible', reflectIsExtensible, false),
    preventExtensions: trap('preventExtensions', reflectPreventExtensions, false),
    apply: trap('apply', apply, true),
    construct: trap('construct', Reflect.construct, true)
  });

  // The traps of a proxy on a shell, whose handler answers for an object that is not the target. The
  // language has some answers agree with the target, so the shell takes on what they say: a property
  // that is not configurable, and the keys and the missing prototype of an object that takes no new
  // properties. (The length of an array is there already, and agrees while it is writable.)
  var placeholder = freeze({ __proto__: null, value: undefined, writable: true, enumerable: true, configurable: true });
  var shellTraps = freeze({
    __proto__: traps,
    has: function (shell, key) {
      var answer = apply(traps.has, this, arguments);
      if (!answer) reflectDeleteProperty(shell, key);
      return answer;
    },
    getOwnPropertyDescriptor: function (shell, key) {
      var described = apply(traps.getOwnPropertyDescriptor, this, arguments);
      if (!described) reflectDeleteProperty(shell, key);
      else if (!described.configurable && !(described.writable && key === 'length' && isArray(shell))) {
        reflectDefineProperty(shell, key, described);
      }
      return described;
    },
    ownKeys: function (shell) {
      var keys = apply(traps.ownKeys, this, arguments);
      if (!reflectIsExtensible(shell)) {
        var listed = { __proto__: null };
        for (var i = 0; i < keys.length; i++) listed[keys[i]] = true;
        var held = reflectOwnKeys(shell);
        for (var h = 0; h < held.length; h++) {
          if (!listed[held[h]]) reflectDeleteProperty(shell, held[h]);
        }
      }
      return keys;
    },
    isExtensible: function (shell) {
      var answer = apply(traps.isExtensible, this, arguments);
      if (!answer && reflectIsExtensible(shell)) {
        var keys = apply(traps.ownKeys, this, [shell]);
        for (var i = 0; i < keys.length; i++) {
          if (!reflectGetOwnPropertyDescriptor(shell, keys[i])) reflectDefineProperty(shell, keys[i], placeholder);
        }
        reflectSetPrototypeOf(shell, null);
        reflectPreventExtensions(shell);
      }
      return answer;
    }
  });

  function makeProxy(target, parentHandler, onShell) {
    return new ProxyCtor(target, { __proto__: onShell ? shellTraps : traps, p: parentHandler });
  }

  // A fresh object of this realm to put a proxy on: an arrow function (callable, no 'prototype',
  // no [[Construct]]), an array, or a plain object.
  function shell(kind) {
    return kind === 'function' ? () => {} : (kind === 'array' ? [] : {});
  }

  return freeze({ wrap: wrap, makeProxy: makeProxy, own: own, shell: shell });
})()
`.trim();

/**
 * Source of a statement evaluated in the inner realm: `Symbol.for` refuses keys in the
 * `nodejs.` namespace, and `__safe_refusedKey` makes the keys of the reads the computed-key guard
 * refuses without throwing (an allowlist can leave the realm no `Symbol`).
 *
 * The symbol registry is the isolate's, shared with the host, and Node.js looks up some of its
 * own protocols there. `util.inspect` calls the method an object has under
 * `Symbol.for('nodejs.util.inspect.custom')` and passes it the host's own `inspect` function;
 * anything of the host that formats a value of a script (a log line, the printer for an uncaught
 * error) would hand that function to the script. No intrinsic of a fresh realm carries such a
 * key, so a script that cannot ask the registry for one cannot define the method.
 */
export const INNER_REALM_SYMBOL_REGISTRY_SOURCE = `
(function () {
  'use strict';
  var RealmSymbol = Symbol;
  var symbolFor = Symbol.for;
  var RealmString = String;
  var RealmTypeError = TypeError;
  var apply = Reflect.apply;
  var indexOf = String.prototype.indexOf;
  var defineProperty = Object.defineProperty;
  var guardedFor = function (key) {
    if (typeof key === 'symbol') throw new RealmTypeError('Cannot convert a Symbol value to a string');
    // (The text of a BigInt is one the memory accounting has not seen, see ../realm-memory)
    var name = typeof key === 'string' ? key : RealmString(__safe_asText(key));
    if (apply(indexOf, name, ['nodejs.']) === 0) {
      throw new RealmTypeError('Symbol.for: keys in the "nodejs." namespace are not available in this sandbox');
    }
    return apply(symbolFor, RealmSymbol, [name]);
  };
  defineProperty(guardedFor, 'name', { value: 'for', configurable: true });
  defineProperty(RealmSymbol, 'for', { value: guardedFor, writable: false, enumerable: false, configurable: false });
  defineProperty(globalThis, '__safe_refusedKey', { value: () => RealmSymbol('refused key') });
})();
`.trim();

/**
 * Global names the runtime itself needs in the inner realm when a realm allowlist is in force,
 * whatever the caller's list says: its own script-facing API, the three value globals (which
 * cannot be deleted), and the error constructors that trusted in-realm helpers construct lazily
 * (the computed-key guard, the console factory, `__safe_concat`). Every `__safe_*` and `__ag_*`
 * name the runtime defines is kept as well (see generateSanitizeContextCode).
 */
const REALM_RUNTIME_GLOBALS = [
  'callTool',
  'parallel',
  '__maxIterations',
  'undefined',
  'NaN',
  'Infinity',
  'Error',
  'TypeError',
  'RangeError',
] as const;

/**
 * Source of an expression that, evaluated in a pristine realm, yields a function freezing that
 * realm's intrinsics: every constructor, prototype and namespace object the global object names
 * (including the constructors inside namespaces such as `Intl` and `WebAssembly`), and the ones
 * only syntax reaches (generator, async and iterator prototypes, the typed array base). Used for
 * the PARENT realm, right before the script runs.
 *
 * Why: the parent realm's trusted code (the membrane, the tool gate) calls `Object.keys`,
 * `JSON.stringify`, `Array.isArray`, `Reflect.apply`, ... on every operation. A value of the parent
 * realm that reached the script unwrapped used to be enough to replace one of those with a function
 * of the script's, which the trusted code then called with raw objects. A handful of them were
 * pinned after such a report; freezing the objects that hold them covers the ones nobody listed.
 * A method is replaced by writing to the object that holds it, so the method functions themselves
 * are left alone: that keeps this to about two hundred objects per execution.
 *
 * The objects are collected when the expression is evaluated. Only objects of the realm itself
 * are taken from the global object: a value another realm put there (a host bridge) has a
 * prototype chain that never reaches this realm's `Object.prototype`. The global object itself is
 * not frozen. Accessors are never invoked: properties are read as descriptors.
 *
 * It is NOT used for the inner realm: the membrane hands out the methods of the inner realm's safe
 * globals (`Math.max`, `JSON.parse`, ...) as wrapped forwarders, and a Proxy must report the exact
 * value of a frozen target's property, so freezing those objects would unwrap them.
 */
export const REALM_LOCKDOWN_SOURCE = `
(function () {
  'use strict';
  var global = globalThis;
  var freeze = Object.freeze;
  var getPrototypeOf = Object.getPrototypeOf;
  var getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  var getOwnPropertyNames = Object.getOwnPropertyNames;
  var objectPrototype = Object.prototype;
  var targets = [];

  function isReference(value) {
    return value !== null && (typeof value === 'object' || typeof value === 'function');
  }

  function ofThisRealm(value) {
    try {
      var hops = 0;
      for (var current = value; current !== null && hops < 64; current = getPrototypeOf(current)) {
        if (current === objectPrototype) return true;
        hops++;
      }
    } catch (e) {}
    return false;
  }

  function dataValue(object, key) {
    var descriptor = getOwnPropertyDescriptor(object, key);
    return descriptor && 'value' in descriptor ? descriptor.value : undefined;
  }

  function add(value) {
    if (isReference(value) && value !== global) targets[targets.length] = value;
  }

  // An intrinsic together with what it links to: the prototype it creates instances with, the
  // constructor it names (the only way to GeneratorFunction and its relatives) and its own prototype.
  function addLinked(value) {
    if (!isReference(value)) return;
    add(value);
    add(dataValue(value, 'prototype'));
    add(dataValue(value, 'constructor'));
    add(getPrototypeOf(value));
  }

  var names = getOwnPropertyNames(global);
  for (var i = 0; i < names.length; i++) {
    var value = dataValue(global, names[i]);
    if (!isReference(value) || value === global || !ofThisRealm(value)) continue;
    add(value);
    if (typeof value === 'function') {
      add(dataValue(value, 'prototype'));
    } else {
      // A plain object on the global is a namespace (Intl, WebAssembly, Reflect, Math, ...).
      // The constructors it holds are intrinsics too.
      var members = getOwnPropertyNames(value);
      for (var m = 0; m < members.length; m++) {
        var member = dataValue(value, members[m]);
        if (typeof member !== 'function') continue;
        var memberPrototype = dataValue(member, 'prototype');
        if (isReference(memberPrototype)) {
          add(member);
          add(memberPrototype);
        }
      }
    }
  }

  // Intrinsics that no global names.
  var hidden = [
    function () { return getPrototypeOf(async function () {}); },
    function () { return getPrototypeOf(function* () {}); },
    function () { return getPrototypeOf(async function* () {}); },
    function () { return getPrototypeOf(getPrototypeOf(async function* () {}).prototype); },
    function () { return getPrototypeOf([][Symbol.iterator]()); },
    function () { return getPrototypeOf(''[Symbol.iterator]()); },
    function () { return getPrototypeOf(new Map()[Symbol.iterator]()); },
    function () { return getPrototypeOf(new Set()[Symbol.iterator]()); },
    function () { return getPrototypeOf(''.matchAll(/(?:)/g)); },
    function () { return getPrototypeOf(Int8Array); }
  ];
  for (var h = 0; h < hidden.length; h++) {
    try { addLinked(hidden[h]()); } catch (e) {}
  }

  return function lockdown() {
    for (var t = 0; t < targets.length; t++) {
      try { freeze(targets[t]); } catch (e) {}
    }
    return targets.length;
  };
})()
`.trim();

/**
 * Generate code (run in the PARENT realm, as the last setup step) that removes globals from the
 * inner realm with the realm's own scrub function (see INNER_REALM_SCRUB_SOURCE).
 *
 * - Without a realm allowlist, the dangerous globals of the security level are removed.
 * - With one, EVERY global is removed except the names the runtime defined on the sandbox object
 *   that are on the allowlist or carry a reserved prefix. An allowlisted name the runtime did not
 *   define (the engine's own `console`, say) goes too: what remains is what the runtime put there.
 *
 * Whatever cannot be deleted is shadowed with an `undefined`, read-only property on the sandbox
 * object, which the realm's global lookup consults first. With an allowlist a failure here aborts
 * the execution: a realm that could not be reduced to its allowlist does not run the script.
 */
function generateSanitizeContextCode(securityLevel: SecurityLevel, hasRealmAllowlist: boolean): string {
  const shadow = `__ag_defineProperty(innerContext, left[i], {
        value: undefined,
        writable: false,
        configurable: false,
        enumerable: false
      });`;

  if (hasRealmAllowlist) {
    return `
  (function() {
    var defined = __ag_ReflectOwnKeys(innerContext);
    var keep = ['undefined', 'NaN', 'Infinity'];
    for (var d = 0; d < defined.length; d++) {
      var name = defined[d];
      if (typeof name !== 'string') continue;
      if (replacedBuiltIns[name] !== undefined && replacedBuiltIns[name] === innerContext[name] && name.indexOf('__safe_') !== 0) continue;
      if (__ag_realmAllowed[name] === true || name.indexOf('__safe_') === 0 || name.indexOf('__ag_') === 0) {
        keep.push(name);
      }
    }
    var left = __ag_scrubInnerRealm(null, keep);
    for (var i = 0; i < left.length; i++) {
      ${shadow}
    }
  })();`;
  }

  const globalsToRemove = NODEJS_24_DANGEROUS_GLOBALS[securityLevel];
  return `
  (function() {
    var names = ${JSON.stringify(globalsToRemove)};
    var left;
    try {
      left = __ag_scrubInnerRealm(names, []);
    } catch (e) {
      left = names;
    }
    for (var i = 0; i < left.length; i++) {
      try {
        ${shadow}
      } catch (e) { /* already defined by the runtime under this name */ }
    }
  })();`;
}

/**
 * Generate code for pattern detectors
 */
function generatePatternDetectorsCode(patterns: SerializableSuspiciousPattern[]): string {
  const patternDefs = patterns
    .map(
      (p) => `{
    id: ${JSON.stringify(p.id)},
    description: ${JSON.stringify(p.description)},
    detect: (${p.detect}
    )
  }`,
    )
    .join(',\n    ');

  return `[
    ${patternDefs}
  ]`;
}

/**
 * Generate the parent VM bootstrap script
 *
 * This returns JavaScript code as a string that will be executed
 * inside the parent VM context.
 */
/**
 * `value` as a JavaScript string literal made of ASCII characters only.
 *
 * The bootstrap is ASCII, so the engine stores its source with one byte per character. A single
 * character outside Latin-1 anywhere in the text doubles that, and the engine keeps the source of
 * every script it compiled until several major garbage collections have passed. The script to run
 * is the one part of the bootstrap that can contain any character.
 */
export function asciiStringLiteral(value: string): string {
  return JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/**
 * Source of the statements that define `__safe_concat` and `__safe_template` inside a sandbox
 * realm (the inner realm of the double VM, the one realm of the single VM): the `+` operator
 * and template literals of a transformed script, with memory accounting and reference handling.
 *
 * They are functions OF the realm on purpose. As host or parent-realm functions they would be
 * raw objects of another realm in the script's hands, and a stack overflow inside one would
 * span realms (see INNER_REALM_GUARD_SOURCE). The realm must still have its `Proxy`, `Reflect`
 * and `globalThis` when this runs, and `__host_memory_track__` if memory is accounted for.
 */
export function innerRealmRuntimeSource(params: {
  stackTraceHardeningCode: string;
  allowComposites: boolean;
  memoryLimit: number;
  blockedProperties: readonly string[];
}): string {
  const { stackTraceHardeningCode, allowComposites, memoryLimit, blockedProperties } = params;
  return `
(function() {
${stackTraceHardeningCode}
})();

	(function() {
	  var __ag_Object = Object;
	  var __ag_Reflect = (typeof Reflect !== 'undefined') ? Reflect : null;
	  var __ag_Proxy = (typeof Proxy !== 'undefined') ? Proxy : null;
	  var __ag_WeakMap = (typeof WeakMap !== 'undefined') ? WeakMap : null;
	  var __ag_proxyCache = __ag_WeakMap ? new __ag_WeakMap() : null;

	  // Capture intrinsics before any later global sanitization/proxying.
	  var __ag_String = String;
	  var __ag_ArrayProto = __ag_Object.getPrototypeOf([]);
	  var __ag_refIdPattern = /^__REF_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}__$/i;
  // This pattern keeps its own matcher: where the script may not use regular expressions, the
  // realm's RegExp.prototype methods are replaced afterwards (INNER_REALM_REGEX_BACKSTOP_SOURCE).
  try {
    __ag_Object.defineProperty(__ag_refIdPattern, 'exec', { value: __ag_refIdPattern.exec });
    __ag_Object.defineProperty(__ag_refIdPattern, 'test', { value: __ag_refIdPattern.test });
  } catch (e) {}
  var __ag_allowComposites = ${allowComposites};
  var __ag_memoryLimit = ${memoryLimit};
  var __ag_track = (typeof __host_memory_track__ === 'function') ? __host_memory_track__ : null;

	  // Best-effort secure proxy to block dangerous property access on these runtime helpers.
	  // This mirrors the "constructor/__proto__/prototype" defense-in-depth used elsewhere.
	  var __ag_blocked = new Set(${JSON.stringify(blockedProperties)});
	  function __ag_createSecureProxy(obj, depth) {
	    if (depth === undefined) depth = 0;
	    if (!__ag_Proxy || !__ag_Reflect) return obj;
	    // Fail CLOSED past the recursion backstop: returning the raw target would leak an
	    // unwrapped reference (see MEMBRANE_MAX_RECURSION_DEPTH). Use the hardened safe-error
	    // helper (sanitized stack, nulled constructor/proto) rather than a raw Error.
	    if (depth > ${MEMBRANE_MAX_RECURSION_DEPTH}) {
	      throw __ag_createSafeError('Security violation: secure-proxy recursion depth exceeded.');
	    }
	    if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) return obj;

	    if (__ag_proxyCache) {
	      try {
	        var cached = __ag_proxyCache.get(obj);
	        if (cached) return cached;
	      } catch (e) {}
	    }

	    var proxy = new __ag_Proxy(obj, {
	      __proto__: null,
	      get: function(target, property, receiver) {
	        var propName = __ag_String(property);
	        if (__ag_blocked.has(propName)) {
	          throw new Error(
	            "Security violation: Access to '" + propName + "' is blocked. " +
            "This property can be used for sandbox escape attacks."
          );
        }
        var value = __ag_Reflect.get(target, property, receiver);
        if (typeof value === 'function') {
          // Bind methods to preserve internal slots when relevant.
          try { value = value.bind(target); } catch (e) {}
          return __ag_createSecureProxy(value, depth + 1);
        }
        // Only objects still need proxying; primitives (e.g. length/name) are inert and must be
        // returned directly, so a deep chain cannot turn a safe primitive read into a
        // recursion-depth error.
        if (value !== null && typeof value === 'object') {
          return __ag_createSecureProxy(value, depth + 1);
        }
        return value;
	      },
	      // (No trap: every \`+\` is a call)
	      apply: undefined,
	      construct: function(target, args, newTarget) {
	        return __ag_Reflect.construct(target, args, newTarget);
	      }
	    });

	    if (__ag_proxyCache) {
	      try {
	        __ag_proxyCache.set(obj, proxy);
	      } catch (e) {}
	    }

	    return proxy;
	  }

  function __ag_createSafeError(message, name) {
    if (name === undefined) name = 'Error';
    var error = new Error(message);
    // NOTE: Use __ag_Object.defineProperty instead of direct assignment because
    // Error.prototype.name is frozen, and in strict mode direct assignment fails.
    try {
      __ag_Object.defineProperty(error, 'name', {
        value: name,
        writable: true,
        enumerable: false,
        configurable: true
      });
    } catch (e) {}
    try {
      var SafeConstructor = __ag_Object.create(null);
      __ag_Object.defineProperties(SafeConstructor, {
        constructor: { value: SafeConstructor, writable: false, enumerable: false, configurable: false },
        prototype: { value: null, writable: false, enumerable: false, configurable: false },
        name: { value: 'SafeError', writable: false, enumerable: false, configurable: false }
      });
      __ag_Object.freeze(SafeConstructor);
      __ag_Object.defineProperty(error, 'constructor', {
        value: SafeConstructor,
        writable: false,
        enumerable: false,
        configurable: false
      });
    } catch (e) {}
    try {
      __ag_Object.defineProperty(error, '__proto__', {
        value: null,
        writable: false,
        enumerable: false,
        configurable: false
      });
    } catch (e) {}
    try {
      __ag_Object.defineProperty(error, 'stack', {
        value: undefined,
        writable: false,
        enumerable: false,
        configurable: false
      });
    } catch (e) {}
    try { __ag_Object.freeze(error); } catch (e) {}
    return error;
  }

  function __ag_innerConcat(left, right) {
    if (typeof left === 'number' && typeof right === 'number') {
      return left + right;
    }

    if (typeof left === 'string' && typeof right === 'string') {
      var leftLen = left.length;
      var rightLen = right.length;

      var leftIsRef = __ag_refIdPattern.test(left);
      var rightIsRef = __ag_refIdPattern.test(right);

      if (!leftIsRef && !rightIsRef) {
        if (__ag_track && __ag_memoryLimit > 0) {
          __ag_track(rightLen * 2);
        }
        return left + right;
      }

      if (!__ag_allowComposites) {
        throw __ag_createSafeError(
          'Cannot concatenate reference IDs. Pass references directly to callTool arguments. ' +
          'Composite handles are disabled in the current security configuration.'
        );
      }

      return {
        __type: 'composite',
        __operation: 'concat',
        __parts: [left, right],
        __estimatedSize: 0
      };
    }

    if (typeof left === 'string' || typeof right === 'string') {
      var leftIsRef2 = typeof left === 'string' && __ag_refIdPattern.test(left);
      var rightIsRef2 = typeof right === 'string' && __ag_refIdPattern.test(right);

      if (leftIsRef2 || rightIsRef2) {
        if (!__ag_allowComposites) {
          throw __ag_createSafeError(
            'Cannot concatenate reference IDs. Pass references directly to callTool arguments. ' +
            'Composite handles are disabled in the current security configuration.'
          );
        }

        var leftStr = __ag_String(left);
        var rightStr = __ag_String(right);
        return {
          __type: 'composite',
          __operation: 'concat',
          __parts: [leftStr, rightStr],
          __estimatedSize: 0
        };
      }
    }

    var result = left + right;
    if (typeof result === 'string' && __ag_track && __ag_memoryLimit > 0) {
      __ag_track(result.length * 2);
    }
    return result;
  }

  function __ag_innerTemplate(quasis, ...values) {
    var parts = [];
    var hasReferences = false;

    for (var i = 0; i < quasis.length; i++) {
      parts.push(quasis[i]);
      if (i < values.length) {
        var valueStr = __ag_String(values[i]);
        parts.push(valueStr);
        if (__ag_refIdPattern.test(valueStr)) {
          hasReferences = true;
        }
      }
    }

    if (!hasReferences) {
      var joined = parts.join('');
      if (typeof joined === 'string' && __ag_track && __ag_memoryLimit > 0) {
        __ag_track(joined.length * 2);
      }
      return joined;
    }

    if (!__ag_allowComposites) {
      throw __ag_createSafeError(
        'Cannot concatenate reference IDs in template literals. Pass references directly to callTool arguments. ' +
        'Composite handles are disabled in the current security configuration.'
      );
    }

    return {
      __type: 'composite',
      __operation: 'concat',
      __parts: parts,
      __estimatedSize: 0
    };
  }

  try {
    __ag_Object.defineProperty(globalThis, '__safe_concat', {
      value: __ag_createSecureProxy(__ag_innerConcat, 0),
      writable: false,
      configurable: false,
      enumerable: false
    });
  } catch (e) {}

  try {
    __ag_Object.defineProperty(globalThis, '__safe_template', {
      value: __ag_createSecureProxy(__ag_innerTemplate, 0),
      writable: false,
      configurable: false,
      enumerable: false
    });
  } catch (e) {}
})();
`.trim();
}

export function generateParentVmBootstrap(options: ParentVmBootstrapOptions): string {
  const {
    userCode,
    innerTimeout,
    maxIterations,
    maxToolCalls,
    toolBridgeMode = 'string',
    toolBridgeMaxPayloadBytes = 5 * 1024 * 1024,
    sanitizeStackTraces,
    securityLevel,
    validationConfig,
    suspiciousPatterns,
    blockedProperties,
    allowComposites = false,
    memoryLimit = 0,
    setsArrayConstructor = false,
    throwOnBlocked = true,
    maxGlobalFunctionCalls = 1000,
    toolNamespaces = [],
    realmGlobalAllowlist,
    replayedCalls,
    replayedCallsResumeAtMs,
  } = options;

  // The limits and switches below are written into the script this function returns. Whatever
  // checked them before, only a finite number or a boolean is: a parameter of any other type is
  // refused here, so that no caller's value can become program text of the bootstrap.
  numericLiteral('innerTimeout', innerTimeout);
  numericLiteral('maxIterations', maxIterations);
  numericLiteral('maxToolCalls', maxToolCalls);
  numericLiteral('toolBridgeMaxPayloadBytes', toolBridgeMaxPayloadBytes);
  numericLiteral('memoryLimit', memoryLimit);
  numericLiteral('maxGlobalFunctionCalls', maxGlobalFunctionCalls);
  booleanLiteral('sanitizeStackTraces', sanitizeStackTraces);
  booleanLiteral('allowComposites', allowComposites);
  booleanLiteral('setsArrayConstructor', setsArrayConstructor);
  booleanLiteral('throwOnBlocked', throwOnBlocked);
  if (toolBridgeMode !== 'string' && toolBridgeMode !== 'direct') {
    throw new TypeError(`Invalid toolBridgeMode: ${String(toolBridgeMode)}`);
  }
  const checkedReplayedCalls = copyReplayedCalls(replayedCalls, maxToolCalls);
  const replayedCallsJson = JSON.stringify(checkedReplayedCalls ?? []);
  const replayResumeAtJson = JSON.stringify(checkReplayResumeAt(replayedCallsResumeAtMs, checkedReplayedCalls) ?? null);

  // Realm allowlist: the caller's names plus what the runtime itself needs there. Custom globals
  // are added inside the parent VM (it holds them), so the list is right whoever built it.
  const hasRealmAllowlist = Array.isArray(realmGlobalAllowlist);
  const realmAllowedNames = hasRealmAllowlist
    ? [
        ...new Set([
          ...(realmGlobalAllowlist as readonly string[]),
          ...REALM_RUNTIME_GLOBALS,
          ...toolNamespaces.map((ns) => ns.name),
        ]),
      ]
    : [];

  const sanitizeContextCode = generateSanitizeContextCode(securityLevel, hasRealmAllowlist);
  // Where the realm keeps Reflect, the script gets the reduced one the single VM installs
  const reducedReflectMethods = realmReflectBlockedMethods(securityLevel);
  const patternDetectorsCode = generatePatternDetectorsCode(suspiciousPatterns);

  // Patch code executed inside VM realms to prevent leaking host stack traces via error.stack.
  // We avoid including any file names/paths/line numbers in the formatted stack.
  const stackTraceHardeningCode = `
(function() {
  function __ag_redactStackString(stackStr) {
    try {
      if (typeof stackStr !== 'string' || !stackStr) return 'Error';
      var lines = String(stackStr).split('\\n');
      var header = lines[0] ? String(lines[0]) : 'Error';
      var frameCount = (lines.length > 1) ? (lines.length - 1) : 0;
      var max = frameCount;
      if (max > 25) max = 25;
      var out = [header];
      for (var i = 0; i < max; i++) out.push('    at [REDACTED]');
      if (frameCount > max) out.push('    at [REDACTED]');
      return out.join('\\n');
    } catch (e) {
      return 'Error';
    }
  }

  function __ag_prepareStackTrace(err, stack) {
    try {
      var name = (err && err.name) ? String(err.name) : 'Error';
      var message = (err && err.message) ? String(err.message) : '';
      var header = message ? (name + ': ' + message) : name;
      if (!stack || !stack.length) return header;
      var lines = [header];
      var max = stack.length;
      if (max > 25) max = 25;
      for (var i = 0; i < max; i++) {
        lines.push('    at [REDACTED]');
      }
      if (stack.length > max) {
        lines.push('    at [REDACTED]');
      }
      return lines.join('\\n');
    } catch (e) {
      return 'Error';
    }
  }

  function __ag_lockStackGetter(proto) {
    if (!proto) return;
    try {
      var desc = Object.getOwnPropertyDescriptor(proto, 'stack');
      if (!desc || typeof desc.get !== 'function') return;
      var origGet = desc.get;
      var origSet = desc.set;
      Object.defineProperty(proto, 'stack', {
        get: function() {
          try {
            return __ag_redactStackString(origGet.call(this));
          } catch (e) {
            return 'Error';
          }
        },
        set: function(v) {
          try {
            if (typeof origSet === 'function') return origSet.call(this, v);
          } catch (e) {}
        },
        configurable: false,
        enumerable: false
      });
    } catch (e) {}
  }

  function __ag_lockPrepareStackTrace(ErrCtor) {
    if (!ErrCtor) return;
    try {
      Object.defineProperty(ErrCtor, 'prepareStackTrace', {
        value: __ag_prepareStackTrace,
        writable: false,
        configurable: false,
        enumerable: false
      });
    } catch (e) {}
    try {
      Object.defineProperty(ErrCtor, 'stackTraceLimit', {
        value: 25,
        writable: false,
        configurable: false,
        enumerable: false
      });
    } catch (e) {}
  }

  // Each one on its own: this code also runs at the start of the script itself, where a realm
  // reduced to its allowlist no longer has a binding for most of these names.
  try { __ag_lockStackGetter(Error.prototype); } catch (e) {}
  try { __ag_lockPrepareStackTrace(Error); } catch (e) {}
  try { __ag_lockPrepareStackTrace(EvalError); } catch (e) {}
  try { __ag_lockPrepareStackTrace(RangeError); } catch (e) {}
  try { __ag_lockPrepareStackTrace(ReferenceError); } catch (e) {}
  try { __ag_lockPrepareStackTrace(SyntaxError); } catch (e) {}
  try { __ag_lockPrepareStackTrace(TypeError); } catch (e) {}
  try { __ag_lockPrepareStackTrace(URIError); } catch (e) {}
  try { __ag_lockPrepareStackTrace(AggregateError); } catch (e) {}
})();
`.trim();
  const stackTraceHardeningCodeJson = JSON.stringify(stackTraceHardeningCode);

  // Detect and report code-generation attempts (Function/eval) even if user code catches the thrown error.
  // Used to fail closed in STRICT/SECURE modes.
  const codeGenViolationDetectorCode = `
(function() {
  var __ag_report = (typeof __ag_reportViolation__ === 'function') ? __ag_reportViolation__ : null;
  function __ag_reportOnce(kind) {
    try {
      if (__ag_report) __ag_report(kind);
    } catch (e) {}
  }

  var __ag_Reflect = (typeof Reflect !== 'undefined') ? Reflect : null;
  var __ag_Proxy = (typeof Proxy !== 'undefined') ? Proxy : null;
  var __ag_Object = (typeof Object !== 'undefined') ? Object : null;

  function __ag_wrapCtor(Ctor, kind) {
    if (!Ctor || !__ag_Proxy || !__ag_Reflect || !__ag_Object) return;
    try {
      var proxy = new __ag_Proxy(Ctor, {
        __proto__: null,
        apply: function(target, thisArg, args) {
          __ag_reportOnce(kind);
          return __ag_Reflect.apply(target, thisArg, args);
        },
        construct: function(target, args, newTarget) {
          __ag_reportOnce(kind);
          return __ag_Reflect.construct(target, args, newTarget);
        }
      });

      try {
        if (Ctor.prototype) {
          __ag_Object.defineProperty(Ctor.prototype, 'constructor', {
            value: proxy,
            writable: false,
            configurable: false,
            enumerable: false
          });
        }
      } catch (e) {}
    } catch (e) {}
  }

  try { __ag_wrapCtor(Function, 'CODE_GENERATION'); } catch (e) {}
  try { __ag_wrapCtor((async function(){}).constructor, 'CODE_GENERATION'); } catch (e) {}
  try { __ag_wrapCtor((function*(){}).constructor, 'CODE_GENERATION'); } catch (e) {}
  try { __ag_wrapCtor((async function*(){}).constructor, 'CODE_GENERATION'); } catch (e) {}
})();
`.trim();
  const codeGenViolationDetectorCodeJson = JSON.stringify(codeGenViolationDetectorCode);

  // Define __safe_concat/__safe_template inside the INNER VM realm.
  //
  // Why: when `__safe_concat` is a host/parent-realm function (injected into the inner context),
  // stack-overflow errors can span multiple realms and Node/V8 may bypass Error.prepareStackTrace
  // formatting entirely, leaking internal filenames like "parent-vm.js" into user-accessible stacks.
  //
  // By defining these helpers inside the inner realm, stack overflows stay within the inner realm
  // and our stack-trace hardening can reliably redact frames.
  const innerRealmSafeConcatAndTemplateCode = innerRealmRuntimeSource({
    stackTraceHardeningCode,
    allowComposites,
    memoryLimit,
    blockedProperties,
  });
  const innerRealmSafeConcatAndTemplateCodeJson = JSON.stringify(innerRealmSafeConcatAndTemplateCode);

  // Generate allowed/blocked pattern reconstruction code
  let patternReconstructCode = '';
  if (validationConfig.allowedOperationPatternSource) {
    patternReconstructCode += `
  const allowedOperationPattern = new RegExp(${JSON.stringify(
    validationConfig.allowedOperationPatternSource,
  )}, ${JSON.stringify(validationConfig.allowedOperationPatternFlags || '')});
`;
  }

  if (validationConfig.blockedOperationPatternSources && validationConfig.blockedOperationPatternSources.length > 0) {
    const blockedPatterns = validationConfig.blockedOperationPatternSources
      .map(
        (src, i) =>
          `new RegExp(${JSON.stringify(src)}, ${JSON.stringify(
            validationConfig.blockedOperationPatternFlags?.[i] || '',
          )})`,
      )
      .join(', ');
    patternReconstructCode += `
  const blockedOperationPatterns = [${blockedPatterns}];
`;
  }

  return `
'use strict';

// Parent VM Bootstrap Script
// This code runs inside the Parent VM and creates/manages the Inner VM

  ${START_OF_MAIN}async function parentVmMain() {
    // The script to run. It is the first thing in this text so that the bootstraps of two
    // different scripts differ near their start: the engine's compilation cache compares a new
    // source with the sources of the same length it still holds, character by character.
    var userCode = ${asciiStringLiteral(userCode)};

    // This realm captures no stack traces (see ../realm-stack). First, before any error is made.
    ${STACK_CAPTURE_OFF_SOURCE}

    // Get injected references from host
    const vm = __host_vm_module__;
    const hostCallTool = __host_callTool__;
    const hostStats = __host_stats__;
    const hostIsOver = __host_abort_check__;
    // (Where it is over because the time is, the script gets the timeout, as from its own checks)
    const hostAbortCheck = function() {
      if (!hostIsOver()) return false;
      if (__ag_deadlineChecks !== undefined) __ag_deadlineChecks.refusedForTime();
      return true;
    };
    const hostReportViolation = __host_reportViolation__;
    const hostConfig = __host_config__;
    const hostMemoryTrack = typeof __host_memory_track__ === 'function' ? __host_memory_track__ : function(){};
    const hostInvokeGlobal = typeof __host_invokeGlobal__ === 'function' ? __host_invokeGlobal__ : null;
    const hostSizeOfBuiltinResult = typeof __host_sizeOfBuiltinResult__ === 'function' ? __host_sizeOfBuiltinResult__ : function() { return 0; };
    const hostIsBuiltinMethod = typeof __host_isBuiltinMethod__ === 'function' ? __host_isBuiltinMethod__ : function() { return false; };
    const hostChainedByScript = typeof __host_chainedByScript__ === 'function' ? __host_chainedByScript__ : function(method, made) { return made; };
    const hostScriptJobs = __host_scriptJobs__;
    const hostPrepareRealmChecks = __host_prepareRealmChecks__;
    const hostReadByScript = typeof __host_readByScript__ === 'function' ? __host_readByScript__ : function(holder, property, value) { return value; };
    // Fail closed without the classifier: every built-in method of host data counts as mutating.
    const hostIsMutatingBuiltin = typeof __host_isMutatingBuiltin__ === 'function' ? __host_isMutatingBuiltin__ : function() { return true; };
    // Fail closed without the classifier: every host function read off a host value is refused.
    const hostCompilesSource = typeof __host_compilesSource__ === 'function' ? __host_compilesSource__ : function() { return true; };
    // Fail closed without the classifier: no 'stack' of a host value is read.
    const hostHasEngineStack = typeof __host_hasEngineStack__ === 'function' ? __host_hasEngineStack__ : function() { return true; };
    const hostIsBoxedPrimitive = typeof __host_isBoxedPrimitive__ === 'function' ? __host_isBoxedPrimitive__ : null;
    const hostReceiveRealmAccounting = typeof __host_receiveRealmAccounting__ === 'function' ? __host_receiveRealmAccounting__ : null;
    // What a method of a host function answers in place of the function's source text, or
    // undefined for a method that does not answer with it.
    const hostFunctionText = typeof __host_functionText__ === 'function' ? __host_functionText__ : function() { return undefined; };
    const hostConsoleSink = typeof __host_consoleSink__ === 'function' ? __host_consoleSink__ : null;
    const hostClock = typeof __host_clock__ === 'function' ? __host_clock__ : null;
    const hostRefusedCall = typeof __host_refusedCall__ === 'function' ? __host_refusedCall__ : null;
    const hostRandom = typeof __host_random__ === 'function' ? __host_random__ : null;
    // Writes one line to the host console at a level. The host console OBJECT is never in this realm.
    const hostConsoleWrite = typeof __host_console_write__ === 'function' ? __host_console_write__ : function() {};
    const toolBridgeMode = ${JSON.stringify(toolBridgeMode)};
    const toolBridgeMaxPayloadBytes = ${toolBridgeMaxPayloadBytes};

    // Defense-in-depth: remove direct access to host bridge references after capture.
    // If the inner VM escapes to the parent global, these names should not be discoverable.
    try { delete globalThis.__host_callTool__; } catch (e) { /* ignore */ }
    try { delete globalThis.__host_vm_module__; } catch (e) { /* ignore */ }
    try { delete globalThis.__host_stats__; } catch (e) { /* ignore */ }
    try { delete globalThis.__host_abort_check__; } catch (e) { /* ignore */ }
    try { delete globalThis.__host_reportViolation__; } catch (e) { /* ignore */ }
    try { delete globalThis.__host_config__; } catch (e) { /* ignore */ }
    try { delete globalThis.__host_memory_track__; } catch (e) { /* ignore */ }
    try { delete globalThis.__host_invokeGlobal__; } catch (e) { /* ignore */ }
    try { delete globalThis.__host_isBuiltinMethod__; } catch (e) { /* ignore */ }
    try { delete globalThis.__host_scriptJobs__; } catch (e) { /* ignore */ }
    try { delete globalThis.__host_prepareRealmChecks__; } catch (e) { /* ignore */ }
    try { delete globalThis.__host_chainedByScript__; } catch (e) { /* ignore */ }
    try { delete globalThis.__host_readByScript__; } catch (e) { /* ignore */ }
    try { delete globalThis.__host_sizeOfBuiltinResult__; } catch (e) { /* ignore */ }
    try { delete globalThis.__host_isMutatingBuiltin__; } catch (e) { /* ignore */ }
    try { delete globalThis.__host_compilesSource__; } catch (e) { /* ignore */ }
    try { delete globalThis.__host_hasEngineStack__; } catch (e) { /* ignore */ }
    try { delete globalThis.__host_isBoxedPrimitive__; } catch (e) { /* ignore */ }
    try { delete globalThis.__host_receiveRealmAccounting__; } catch (e) { /* ignore */ }
    try { delete globalThis.__host_functionText__; } catch (e) { /* ignore */ }
    try { delete globalThis.__host_consoleSink__; } catch (e) { /* ignore */ }
    try { delete globalThis.__host_clock__; } catch (e) { /* ignore */ }
    try { delete globalThis.__host_refusedCall__; } catch (e) { /* ignore */ }
    try { delete globalThis.__host_random__; } catch (e) { /* ignore */ }
    try { delete globalThis.__host_console_write__; } catch (e) { /* ignore */ }

    // The function that freezes this realm's intrinsics right before the script runs (see
    // REALM_LOCKDOWN_SOURCE). Built now, while the realm is pristine and the host bridges are
    // already off its global.
    const __ag_lockdownParentRealm = ${REALM_LOCKDOWN_SOURCE};

    // Policy violation reporter (best-effort; host decides how to handle based on security level)
    function __ag_reportViolation(kind) {
      try {
        if (typeof hostReportViolation === 'function') hostReportViolation(kind);
    } catch (e) { /* ignore */ }
  }

  // SECURITY HARDENING: prevent leaking host stack traces via error.stack inside the sandbox.
  const sanitizeStackTraces = ${sanitizeStackTraces};
  if (sanitizeStackTraces) {
    try {
      // Patch the PARENT VM realm (errors thrown from safe runtime functions).
      // Note: we execute code directly here, and separately apply the same patch to the INNER VM.
      ${stackTraceHardeningCode}
    } catch (e) { /* ignore */ }
  }

  // SECURITY (GHSA-3279): pin pristine intrinsics BEFORE any sandbox code runs, so the membrane
  // traps and the error hardening below never re-read a realm global the sandbox can overwrite.
  // The reported escape replaced Object.getOwnPropertyDescriptor with a hook; the get trap then
  // called it and handed the attacker the RAW target of a membrane proxy (the host Promise from
  // callTool), reaching the host Function constructor. The same gadget aimed at the Object.*
  // mutators below would let an attacker observe safe-error construction or defeat the final
  // freeze, leaving the returned error with a live prototype and constructor chain. Using
  // captured references makes a later monkeypatch a no-op.
  const __ag_getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const __ag_defineProperty = Object.defineProperty;
  const __ag_defineProperties = Object.defineProperties;
  const __ag_setPrototypeOf = Object.setPrototypeOf;
  const __ag_objectCreate = Object.create;
  const __ag_ParentProxy = Proxy;
  const __ag_objectFreeze = Object.freeze;
  const __ag_ReflectGet = Reflect.get;
  const __ag_ReflectSet = Reflect.set;
  const __ag_ReflectDefineProperty = Reflect.defineProperty;
  const __ag_ReflectGetOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;
  const __ag_ReflectOwnKeys = Reflect.ownKeys;
  const __ag_ReflectApply = Reflect.apply;
  const __ag_ReflectConstruct = Reflect.construct;
  const __ag_ReflectHas = Reflect.has;
  const __ag_ReflectDeleteProperty = Reflect.deleteProperty;
  const __ag_ReflectGetPrototypeOf = Reflect.getPrototypeOf;
  const __ag_ReflectIsExtensible = Reflect.isExtensible;
  const __ag_Array = Array;
  const __ag_ArrayIsArray = Array.isArray;
  const __ag_Object = Object;
  const __ag_ObjectPrototype = Object.prototype;
  // The host's Object.prototype: hostConfig is an object literal of the host (see ownerOf)
  const hostObjectPrototype = __ag_ReflectGetPrototypeOf(hostConfig);
  const hostArrayConcat = hostConfig.noItems.concat;
  const hostArraySlice = hostConfig.noItems.slice;
  const __ag_hasOwnProperty = Object.prototype.hasOwnProperty;
  const __ag_FunctionToString = Function.prototype.toString;
  const __ag_FunctionApply = Function.prototype.apply;
  const __ag_ObjectToLocaleString = Object.prototype.toLocaleString;
  const __ag_Promise = Promise;
  const __ag_JSONStringify = JSON.stringify;
  const __ag_StringCharCodeAt = String.prototype.charCodeAt;
  const __ag_String = String;
  const __ag_StringValueOf = String.prototype.valueOf;
  const __ag_NumberValueOf = Number.prototype.valueOf;

  /**
   * Creates a "safe" error object that cannot be used to escape the sandbox.
   *
   * SECURITY: This function creates error objects with a severed prototype chain
   * to prevent attacks that climb the prototype chain to reach the host Function constructor.
   * It also removes the stack trace to prevent information leakage (Vector 1230).
   *
   * Attack vectors blocked:
   * - err.constructor.constructor('return process.env.SECRET')()
   * - err.__proto__.constructor.constructor('malicious code')()
   * - err.stack leaking internal function frames and file paths (Vector 1230)
   */
  // Unique symbol-like marker for identifying safe errors (not a real Symbol to avoid sandbox escape)
  var SAFE_ERROR_MARKER = '__enclave_safe_error_' + Math.random().toString(36).slice(2);

  // Every error createSafeError built. The membrane lets these through as they are; a script
  // can copy the marker property onto an object of its own, but cannot add it to this set.
  const safeErrors = new WeakSet();

  function createSafeError(message, name) {
    if (name === undefined) name = 'Error';

    // Create the real error
    var error = new Error(message);
    // NOTE: Use Object.defineProperty instead of direct assignment because
    // Error.prototype.name is frozen, and in strict mode direct assignment fails.
    __ag_defineProperty(error, 'name', {
      value: name,
      writable: true,
      enumerable: false,
      configurable: true
    });

    // CRITICAL: sever the *actual* prototype chain (native getters / Object.getPrototypeOf).
    // A shadowing __proto__ data property is not sufficient.
    __ag_setPrototypeOf(error, null);

    // Create a null-prototype object to use as a safe "constructor"
    // This object has no prototype chain to climb
    var SafeConstructor = __ag_objectCreate(null);
    __ag_defineProperties(SafeConstructor, {
      // Make constructor point to itself to break the chain
      constructor: {
        value: SafeConstructor,
        writable: false,
        enumerable: false,
        configurable: false
      },
      // Block prototype access
      prototype: {
        value: null,
        writable: false,
        enumerable: false,
        configurable: false
      },
      // Add name for debugging
      name: {
        value: 'SafeError',
        writable: false,
        enumerable: false,
        configurable: false
      }
    });
    __ag_objectFreeze(SafeConstructor);

    // Override the constructor property on the error instance
    // This breaks the prototype chain: err.constructor.constructor no longer reaches Function
    __ag_defineProperty(error, 'constructor', {
      value: SafeConstructor,
      writable: false,
      enumerable: false,
      configurable: false
    });

    // SECURITY: Override __proto__ on the error instance to prevent prototype chain escape
    // Attack vector blocked: err.__proto__.constructor.constructor('malicious code')()
    __ag_defineProperty(error, '__proto__', {
      value: null,
      writable: false,
      enumerable: false,
      configurable: false
    });

    // SECURITY: Remove the stack property to prevent information leakage (Vector 1230)
    // The stack trace can reveal internal implementation details like function names,
    // file paths, and line numbers which can be used for reconnaissance attacks.
    __ag_defineProperty(error, 'stack', {
      value: undefined,
      writable: false,
      enumerable: false,
      configurable: false
    });

    // Add a unique marker to identify this as a safe error from our runtime
    // This is used by suspicious pattern detection to distinguish our errors from user errors
    __ag_defineProperty(error, SAFE_ERROR_MARKER, {
      value: true,
      writable: false,
      enumerable: false,
      configurable: false
    });

    // Freeze the error to prevent modifications
    __ag_objectFreeze(error);

    safeErrors.add(error);
    return error;
  }

  // Helper to check if an error is a safe error from our runtime
  function isSafeError(e) {
    return e && e[SAFE_ERROR_MARKER] === true;
  }

  // Validation configuration. Parsed, not written as a literal: an override is a key of its own
  // whatever the operation is called.
  const validationConfig = JSON.parse(${JSON.stringify(
    JSON.stringify({
      validateOperationNames: validationConfig.validateOperationNames,
      maxOperationsPerSecond: validationConfig.maxOperationsPerSecond,
      blockSuspiciousSequences: validationConfig.blockSuspiciousSequences,
      rapidEnumerationThreshold: validationConfig.rapidEnumerationThreshold,
      rapidEnumerationOverrides: validationConfig.rapidEnumerationOverrides,
    }),
  )});
  ${patternReconstructCode}

  // Suspicious pattern detectors
  const suspiciousPatterns = ${patternDetectorsCode};

  // Operation history for pattern detection
  const operationHistory = [];

  const replayedCalls = ${replayedCallsJson};
  var nextReplayedCall = 0;
  var passedToolCalls = 0;
  var replayShift = 0;
  var replayResumeAtMs = ${replayResumeAtJson};

  // Tool call stats for rate limiting
  let toolCallCount = 0;

  // Calls into host functions passed in globals: counted against their own cap, and their
  // timestamps share the operation rate limit with tool calls. They are not recorded in
  // operationHistory, so the tool-call suspicious-sequence detectors only see tool calls.
  let globalFunctionCallCount = 0;
  const globalFunctionCallTimes = [];

  // Fail-closed: every call into a host function goes through the gate, except the built-in
  // prototype methods of host data (Array.prototype.map, iterators, Date methods, ...), which
  // the get trap binds and records here so data globals keep working as before.
  const ungatedHostFunctions = new WeakSet();

  // Errors that report a failure of the tool itself (the handler threw, or its result could not
  // be delivered), as opposed to a refusal by the enclave. callTool(..., { throwOnError: false })
  // turns only these into { success: false, error } results. Keyed by the safe error thrown.
  const toolFailures = new WeakMap();

  // Blocked properties for secure proxy (from security level)
  const blockedPropertiesSet = new Set(${JSON.stringify(blockedProperties)});

  // Whether to throw errors instead of returning undefined for blocked properties
  const throwOnBlocked = ${throwOnBlocked};
  const hostRegExpMessage = ${JSON.stringify(HOST_REGEXP_MESSAGE)};

  // Whether composite reference handles are allowed (for string concatenation)
  const allowComposites = ${allowComposites};

  // Memory limit in bytes (0 = unlimited)
  const memoryLimit = ${memoryLimit};

  // Reference ID pattern for detecting sidecar references
  const refIdPattern = /^__REF_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}__$/i;

  // Proxy caches to avoid infinite recursion and duplicate wrapping. Host-owned values are
  // cached separately from realm-owned ones because the two use different blocking rules.
  const proxyCache = new WeakMap();
  const hostProxyCache = new WeakMap();

  // SECURITY (function realm): the engine resolves a callable's realm by looking THROUGH Proxy
  // and bound-function layers to the innermost function (GetFunctionRealm). That realm then owns
  // objects the engine creates on the callable's behalf: the resolving functions a thenable job
  // passes to a 'then' (await { then: f }), and the fallback prototype of
  // Reflect.construct(X, args, f). A membrane Proxy whose target chain ends at a HOST function
  // (a custom global, a method of a host promise, a bound host method) therefore made the engine
  // create HOST-realm functions and hand them to sandbox code, which wrapped the membrane proxy
  // in its own Proxy with an apply trap to receive them. A raw host function reaches the host
  // Function constructor, the only one with code generation enabled.
  //
  // So no callable handed to the sandbox may have a host function anywhere in its target chain:
  // - a callable is proxied over a fresh INNER-realm shell (see createSecureProxy); the real
  //   function is only ever reached from the traps, which close over it;
  // - a method read off an object is a forwarder closure, never Function.prototype.bind (a bound
  //   function keeps its target's realm);
  // - a host promise is adopted into a promise of this realm before it is wrapped
  //   (see adoptHostPromise), so its methods are this realm's.
  // The only callables proxied directly are the constructors registered here, which need the
  // construct and 'prototype' behavior of a real target and belong to the inner realm.
  const realmOwnedCallables = new WeakSet();

  // Constructors of this realm that a script uses with new: proxied over a shell that has [[Construct]].
  const shelledConstructors = new WeakSet();

  // The script's Array where 'constructor' of the script's arrays names it (setsArrayConstructor),
  // else null. An array of this realm (Object.keys, a tool result) then names it as well, so there
  // is one Array, whatever made the list.
  var scriptArray = null;

  // Forwarder or guard -> the function it calls, so 'length' and 'name' still describe that function.
  const forwardedMethods = new WeakMap();

  // Every proxy createSecureProxy made. (The proxy caches cannot answer "is this a membrane
  // proxy": they are keyed by the wrapped originals as well.)
  const membraneProxies = new WeakSet();

  // The owners that ownerOf takes from a record:
  // - the objects that Object(5), Object('text') and Object.create(own) make: they are the script's, made
  //   in its realm, and it holds them without the membrane, like the ones new String('text') and a class
  //   make. What Object.create makes of null or of an object behind the membrane is of this realm;
  const scriptValues = new WeakSet();
  const realmValues = new WeakSet();
  // - what the host provided: the values in globals, what comes out of one of them (a property, the
  //   result of a built-in method, what such a method hands to a callback; a script cannot write
  //   there), and the forwarders made for their methods.
  const providedByHost = new WeakSet();

  // The built-in methods of this realm that hand their arguments on to a method of another object, and the
  // ones that hand on their text as well. See memberFunction for how they are called.
  const handsArgumentsOn = new WeakSet([Array.prototype.toLocaleString]);
  const handsTextOn = new WeakSet();
  ['match', 'matchAll', 'replace', 'replaceAll', 'search', 'split'].forEach(function(name) {
    if (typeof String.prototype[name] === 'function') handsTextOn.add(String.prototype[name]);
  });

  // The inner half of the membrane, set as soon as the inner realm exists.
  var __ag_innerMembrane = null;

  /**
   * A function that calls 'method' on 'holder', as 'method.bind(holder)' would, but as a closure
   * of this realm rather than a bound function that keeps the realm of 'method'.
   * With 'guardCallbacks' (a parent-realm method) it guards its callbacks however it is called.
   * 'described' is the function that 'length' and 'name' describe.
   */
  function createMethodForwarder(method, holder, guardCallbacks, described) {
    var before = guardCallbacks ? addingMethods.get(method) : undefined;
    var forwarder = guardCallbacks
      ? (...args) => {
          if (before !== undefined && args.length > before) __ag_realmAccounting.charge(args.length - before);
          return handedOver(method, __ag_ReflectApply(method, holder, guardCallbacksForRealm(args)));
        }
      : (...args) => __ag_ReflectApply(method, holder, args);
    forwardedMethods.set(forwarder, forwardedMethods.has(described) ? forwardedMethods.get(described) : described);
    return forwarder;
  }

  // What a built-in method of this realm or of the host made goes into the script's second memory total (see
  // ../handed-over). One of the inner realm is measured there.
  function handedOver(method, result) {
    if (memoryLimit > 0) __ag_realmAccounting.hand(hostSizeOfBuiltinResult(method, result));
    return result;
  }

  // The methods of this realm's lists that count toward the memory limit when a script calls them.
  // push, unshift and splice change the list: they run here, and what they add is charged (the
  // number is how many arguments are not items). The others make a longer list or a text, and the
  // script gets its own realm's on a copy of the list (see onCopy in ../realm-memory). For a list of
  // the host it is the same, and the host names the method (see growingBuiltinMethod in
  // ../global-function-gate).
  const addingMethods = new WeakMap([
    [Array.prototype.push, 0], [Array.prototype.unshift, 0], [Array.prototype.splice, 2]
  ]);
  const growingMethods = new WeakMap([
    [__ag_ReflectGetPrototypeOf(__ag_ReflectGetPrototypeOf([].values())), ['toArray']],
    [Array.prototype, ${JSON.stringify(GROWING_LIST_METHODS)}]
  ].flatMap(([prototype, names]) =>
    names.filter((name) => typeof prototype[name] === 'function').map((name) => [prototype[name], name])));

  // The methods that go through the items of a list of this realm: the script gets its own realm's, as one of
  // another realm would hand over each item in an object that needs a proxy
  const listIterators = new WeakMap();
  function noteListIterators(list) {
    ['values', 'keys', 'entries'].forEach(function(name) { listIterators.set(list[name], name); });
    listIterators.set(list[Symbol.iterator], 'values');
  }
  noteListIterators(Array.prototype);
  const hostIterators = new WeakMap([hostConfig.noItems].concat(hostConfig.noEntries).flatMap(function(items) {
    return ['values', 'keys', 'entries'].map(function(name) { return [items[name], name]; });
  }));

  // The iterator of a list, a Map, a Set or a list of bytes of the host for the script: 'method' of 'items'. Each
  // item is read off the host's own iterator: a frozen list answers through its proxy for no object it holds
  function hostSteps(method, items) {
    var pairs = hostIterators.get(method) === 'entries';
    return __ag_realmAccounting.steps(hostIterators.get(method), __ag_innerMembrane.wrap(guarded(function() {
      var iterator = __ag_ReflectApply(method, items, []);
      return __ag_innerMembrane.wrap(guarded(function(held) {
        var step = iterator.next();
        if (step.done) return false;
        held[0] = toSandboxValue(pairs ? step.value[0] : step.value);
        if (pairs) held[1] = toSandboxValue(step.value[1]);
        return true;
      }), false);
    }), true));
  }

  const iteratorItems = __ag_ReflectGetPrototypeOf(__ag_ReflectGetPrototypeOf([].values()))[Symbol.iterator];
  const iteratorHelperPrototype = typeof Iterator === 'function' && typeof Iterator.prototype.map === 'function'
    ? __ag_ReflectGetPrototypeOf([].values().map(function() {})) : null;

  // The lists inside a list that 'flat' copied, each with what hands over its items, by the form in which the script holds it
  const listsInside = new WeakMap();

  /**
   * The inner realm's own method in place of 'value', a method that can make far more than 'obj', the
   * value of this realm or of the host it was read off, which the script holds as 'proxy'. Null for
   * every other method. 'hostName' is what the host calls it, and the list it makes is handed over as
   * one of the host then, like every list out of a value of the host ('hostMethod' makes the method of
   * a value of the host that the script calls).
   */
  function innerMethodFor(value, obj, proxy, ofRealm, hostName, hostMethod) {
    var accounting = __ag_realmAccounting;
    if (accounting.onCopy === null) return null;
    if (hostName === 'apply' || (typeof obj === 'function' && value === __ag_FunctionApply)) return accounting.onApply(proxy);
    if (hostName === 'items' ||
        (value === iteratorItems && __ag_ReflectGetPrototypeOf(obj) === iteratorHelperPrototype)) {
      return accounting.onHelper(proxy);
    }
    var name = ofRealm ? growingMethods.get(value) : hostName;
    if (name === undefined) return null;
    if (hostName === 'union' || hostName === 'symmetricDifference') {
      return accounting.onSet(hostName, value.length, proxy, hostMethod(value, obj));
    }
    if (hostName !== undefined && hasSlot(__ag_StringValueOf, obj)) {
      // (Asked for its text when the method is called, like the host method asks)
      return accounting.onText(name, value.length,
        __ag_innerMembrane.wrap(guarded(function() { return __ag_String(obj); }), true));
    }
    var collected = null;
    var fill = guarded(ofRealm ? function(copy, from, one, inside) {
      // (Asked at the call: the script can give a list another 'join' at any time)
      if (name === 'toString' && growingMethods.get(obj.join) !== 'join') return false;
      return copyItems(name, obj, copy, from, one, toScriptValue, inside);
    } :
      name === 'toArray' ? function(copy) {
        // The host makes the list, of one item more than the limit holds at most
        var items = obj.take(accounting.mostSlots + 1).toArray();
        accounting.anotherItem(items.length);
        copy.length = items.length;
        collected = items;
      } : function(copy, from, one, inside) {
        return copyItems(name, obj, copy, from, one, toSandboxValue, inside);
      });
    var handOver = ofRealm ? undefined : guarded(function(made) {
      if (collected !== null) {
        made = collected;
        collected = null;
        return wrapHostBuiltinResult(made);
      }
      return hostMethod(hostArrayConcat, __ag_ReflectApply(hostArraySlice, obj, [0, 0]))(made);
    });
    // The first call checks that stack is left, for the items that follow at the same depth too
    return accounting.onCopy(name, value.length, proxy, __ag_innerMembrane.wrap(fill, true),
      __ag_innerMembrane.wrap(fill, false), handOver && __ag_innerMembrane.wrap(handOver, true));
  }

  /**
   * Puts the items of a list of this realm or of the host (or what an iterator of this realm yields)
   * into 'copy', an array of the script's realm, each as the script may hold it ('asHeld'). For flatMap,
   * whose callback can change the list, it is the first item at or after 'from', for a method that makes
   * a text the items up to the first object, whose text can, and with 'one' the item at 'from' alone.
   * For flat, 'inside' can be a list inside the first one, as the script holds it, which is copied in the
   * place of 'list', its items handed over like that one was. The answer is false if it is not one of those.
   */
  function copyItems(name, list, copy, from, one, asHeld, inside) {
    if (inside !== undefined) {
      var held = listsInside.get(inside);
      if (held === undefined) return false;
      list = held.list;
      asHeld = held.asHeld;
    }
    if (name === 'toArray') {
      var next = list.next;
      for (var count = 0; ; count++) {
        var step = __ag_ReflectApply(next, list, []);
        if (step === null || (typeof step !== 'object' && typeof step !== 'function')) {
          throw createSafeError('Iterator result ' + String(step) + ' is not an object', 'TypeError');
        }
        if (step.done) return;
        __ag_realmAccounting.anotherItem(count + 1);
        copy[count] = asHeld(step.value);
      }
    }
    var length = from === 0 ? list.length : copy.length;
    var end = one ? from + 1 : length;
    var makesText = name === 'join' || name === 'toString' || name === 'toLocaleString';
    for (var i = from; i < end; i++) {
      if (!(i in list)) continue;
      var value = list[i];
      var item = asHeld(value);
      copy[i] = item;
      if (name === 'flat' && item !== value && __ag_ArrayIsArray(value)) listsInside.set(item, { list: value, asHeld: asHeld });
      if (name === 'flatMap' || (makesText && item !== null && (typeof item === 'object' || typeof item === 'function'))) break;
    }
    if (copy.length !== length) copy.length = length;
    return true;
  }

  /** A function of this realm that answers with a fixed text (see hostFunctionText). */
  function createTextAnswer(text) {
    return function toString() { return text; };
  }

  /**
   * Settle a promise of this realm the way a HOST promise settles, so the sandbox never holds
   * the host promise (whose 'then', 'catch' and 'finally' are host functions). A rejection
   * reason is a host value like any other, so it goes through launderThrown.
   * The script goes on right after it (see ScriptJobs.settle in ../script-jobs).
   */
  function adoptHostPromise(hostPromise) {
    return new __ag_Promise(function(resolve, reject) {
      hostPromise.then(function(value) {
        hostScriptJobs.settle(function() { resolve(value); });
      }, function(reason) {
        hostScriptJobs.settle(function() { reject(launderThrown(reason)); });
      });
    });
  }

  /**
   * A promise of the script's realm that settles like one of this realm. Where the script has a queue of
   * its own it waits for it there, and goes on when the host has it run (see ../script-jobs).
   */
  function promiseForScript(promise) {
    var own = newScriptPromise();
    function settleWith(settle) {
      return function(value) {
        hostScriptJobs.settle(function() {
          try {
            settle(toScriptValue(value));
          } catch (thrown) {
            own.reject(launderThrown(thrown));
          }
        });
      };
    }
    promise.then(settleWith(own.resolve), settleWith(own.reject));
    scriptValues.add(own.promise);
    return own.promise;
  }

  // Host bridge calls that have not been started yet (see deferHostCall).
  const pendingHostCalls = [];
  var hostCallsScheduled = false;

  function startPendingHostCalls() {
    hostCallsScheduled = false;
    var calls = pendingHostCalls.splice(0, pendingHostCalls.length);
    for (var i = 0; i < calls.length; i++) {
      var call = calls[i];
      try {
        call.start().then(call.resolve, call.reject);
      } catch (thrown) {
        call.reject(thrown);
      }
    }
  }

  /**
   * A promise of this realm for the result of a call into the host's tool bridge, with the call
   * itself made from a microtask instead of from where the script is.
   *
   * A script can call a tool with the stack nearly full. Started there, the host's async bridge
   * failed halfway and returned a rejected HOST promise, and Node.js, whose own bookkeeping of
   * rejections is JavaScript that needs stack too, kept that rejection listed as unhandled: the
   * host process ended. From a microtask the bridge always starts on an empty stack, and at the
   * script's depth nothing of the host runs and no host promise exists.
   *
   * 'start' returns the host promise; 'onRejected' turns its rejection reason into what the
   * script may see.
   */
  function deferHostCall(start, onRejected) {
    return new __ag_Promise(function(resolve, reject) {
      // Scheduled before it is queued: if this cannot finish because the stack is full, nothing
      // is left in the queue for a later flush to start on the script's behalf.
      if (!hostCallsScheduled) {
        __ag_Promise.resolve().then(startPendingHostCalls);
        hostCallsScheduled = true;
      }
      pendingHostCalls[pendingHostCalls.length] = {
        start: start,
        resolve: resolve,
        reject: function(reason) { reject(onRejected(reason)); }
      };
    });
  }

  // The answers of ownerOf. A value without a known owner stays behind the membrane, and a function
  // among them is called through a guard.
  const OWNER_UNKNOWN = 0;
  const OWNER_SCRIPT = 1;
  const OWNER_REALM = 2;
  const OWNER_HOST = 3;

  /**
   * Whose object or function a value is: by the record, or by a prototype chain that leads to the
   * Object.prototype of the inner realm, of this realm or of the host. Every other value has no
   * known owner.
   */
  function ownerOf(value) {
    if (scriptValues.has(value)) return OWNER_SCRIPT;
    if (realmValues.has(value)) return OWNER_REALM;
    var proto = value;
    for (var i = 0; i < 64; i++) {
      try {
        proto = __ag_ReflectGetPrototypeOf(proto);
      } catch (e) {
        return OWNER_UNKNOWN;
      }
      if (proto === null) return OWNER_UNKNOWN;
      if (proto === innerObjectPrototype) return OWNER_SCRIPT;
      if (proto === __ag_ObjectPrototype) return OWNER_REALM;
      if (proto === hostObjectPrototype) return OWNER_HOST;
    }
    return OWNER_UNKNOWN;
  }

  function isScriptPromise(value) {
    try {
      return __ag_ReflectGetPrototypeOf(value) === innerPromisePrototype;
    } catch (e) {
      return false;
    }
  }

  function belongsToScript(value) {
    return ownerOf(value) === OWNER_SCRIPT;
  }

  /**
   * What a script may catch. A value thrown while the membrane works on a host or parent-realm
   * object (a TypeError raised inside a host built-in, an error from a host getter) is an
   * object of that realm with a live prototype chain: handing it to a catch block is the same
   * leak as handing out the object it came from. Only primitives, safe errors, values already
   * behind the membrane and the script's own objects pass; anything else is reduced to a safe
   * error carrying its name and message.
   */
  function launderThrown(thrown) {
    if (thrown === null || (typeof thrown !== 'object' && typeof thrown !== 'function')) {
      return thrown;
    }
    // What a function of the script threw through code of the host (see guardArgumentForHost)
    if (guardedHostArguments.has(thrown)) {
      thrown = guardedHostArguments.get(thrown);
    }
    if (safeErrors.has(thrown) || membraneProxies.has(thrown) || belongsToScript(thrown)) {
      return thrown;
    }
    var name = 'Error';
    var message = 'Operation failed';
    try {
      var rawName = __ag_ReflectGet(thrown, 'name');
      if (typeof rawName === 'string' && rawName) name = rawName;
    } catch (e) { /* keep the default */ }
    try {
      var rawMessage = __ag_ReflectGet(thrown, 'message');
      if (typeof rawMessage === 'string') message = rawMessage;
    } catch (e) { /* keep the default */ }
    if (name === 'MemoryLimitError') {
      var refusal = memoryRefusalOf(thrown, message);
      if (refusal !== null) return refusal;
    }
    return createSafeError(message, name);
  }

  // The tracker's refusal as the host hands it on: an inert copy that keeps its code and figures
  function memoryRefusalOf(thrown, message) {
    var code;
    var usedBytes;
    var limitBytes;
    try {
      code = __ag_ReflectGet(thrown, 'code');
      usedBytes = __ag_ReflectGet(thrown, 'usedBytes');
      limitBytes = __ag_ReflectGet(thrown, 'limitBytes');
    } catch (e) {
      return null;
    }
    if (code !== 'MEMORY_LIMIT_EXCEEDED') return null;
    var refusal = __ag_objectCreate(null);
    refusal.name = 'MemoryLimitError';
    refusal.message = message;
    refusal.code = code;
    refusal.usedBytes = typeof usedBytes === 'number' ? usedBytes : 0;
    refusal.limitBytes = typeof limitBytes === 'number' ? limitBytes : 0;
    __ag_objectFreeze(refusal);
    safeErrors.add(refusal);
    return refusal;
  }

  /**
   * Wrap a membrane trap so that nothing it throws reaches the script without going through
   * launderThrown.
   */
  function guarded(trap) {
    return function() {
      try {
        return __ag_ReflectApply(trap, this, arguments);
      } catch (thrown) {
        throw launderThrown(thrown);
      }
    };
  }

  /**
   * A value a host built-in hands to script code (an array element, a Map value, the array
   * itself). The script's own values and values already behind the membrane are passed as they
   * are; a raw host object is wrapped as host-owned.
   */
  function toSandboxValue(value) {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
      return value;
    }
    // An argument guard on its way back is the script's own value again.
    if (guardedHostArguments.has(value)) {
      return guardedHostArguments.get(value);
    }
    if (membraneProxies.has(value)) {
      return value;
    }
    var owner = ownerOf(value);
    if (owner === OWNER_SCRIPT) {
      return value;
    }
    // Nothing of the script is in the host but as its guard: whatever else comes out of it is the host's.
    if (owner !== OWNER_REALM) {
      providedByHost.add(value);
    }
    return createSecureProxy(value, 0, true);
  }

  /**
   * Arguments for a built-in method of host data. Such a method runs in the host's realm, and it is
   * not the only code there that sees them: the method may call one of them or a method of one (a
   * callback, has of the other collection in a set operation, toLocaleString of an element), it may
   * keep one in what it returns, and a method of the host may run on that. All of them get a guard of
   * this realm instead of a function or object of the script.
   */
  function guardCallbacksForHost(args) {
    var guardedArgs = [];
    for (var i = 0; i < args.length; i++) {
      guardedArgs[i] = guardArgumentForHost(args[i]);
    }
    return guardedArgs;
  }

  // The guard of an object or function of the script, one for each, and what each guard stands for (so
  // that a guard a built-in hands back, as an element of its result say, is the script's own value again).
  const hostArgumentGuards = new WeakMap();
  const guardedHostArguments = new WeakMap();

  function guardArgumentForHost(value) {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
      return value;
    }
    if (guardedHostArguments.has(value)) {
      return value;
    }
    var guard = hostArgumentGuards.get(value);
    if (!guard) {
      guard = typeof value === 'function' ? guardFunctionForHost(value) : guardObjectForHost(value);
      hostArgumentGuards.set(value, guard);
    }
    return guard;
  }

  /**
   * A function of the script, called by code of the host: with its receiver and its arguments through
   * toSandboxValue. What it returns or throws goes to the host, so that is a guard as well.
   */
  function guardFunctionForHost(fn) {
    var guard = {
      call(...hostArgs) {
        return callForHost(fn, toSandboxValue(this), hostArgs);
      }
    }.call;
    // A built-in that keeps the function instead of calling it (concat, with) hands back the
    // script's function, not this one, where the owner of the function is known.
    if (membraneProxies.has(fn) || belongsToScript(fn)) {
      guardedHostArguments.set(guard, fn);
    }
    return guard;
  }

  function callForHost(fn, receiver, hostArgs, settles) {
    for (var i = 0; i < hostArgs.length; i++) {
      hostArgs[i] = settles && typeof hostArgs[i] === 'function' ? settlerForHost(hostArgs[i]) : toSandboxValue(hostArgs[i]);
    }
    try {
      return guardArgumentForHost(__ag_ReflectApply(fn, receiver, hostArgs));
    } catch (thrown) {
      throw guardArgumentForHost(thrown);
    }
  }

  /** Does something with an object of the script for code of the host, which gets a guard of what it throws. */
  function askForHost(operation, args) {
    try {
      return __ag_ReflectApply(operation, undefined, args);
    } catch (thrown) {
      throw guardArgumentForHost(thrown);
    }
  }

  /**
   * A function that code of the host passed to the 'then' of a value of the script: it awaits the value,
   * or a callback of a host promise returned it. What the script settles it with goes to the host, so it
   * is passed as a guard.
   */
  function settlerForHost(settle) {
    return createSecureProxy(function(value) {
      settle(guardArgumentForHost(value));
    }, 0, false);
  }

  /**
   * An object of the script, for code of the host: an object of this realm that answers every property
   * read from the script's object, a function member as one that is called on that object and an
   * object member as a guard. Its own properties are listed as they are, so a built-in that copies or
   * serializes the object sees the same data. The guard of an array is an array to the host, whose
   * elements are guards too. What the script throws while the host reads, writes, tests, lists or
   * describes the object is a guard as well, and so is a value that is behind the membrane.
   */
  function guardObjectForHost(value) {
    // Over a fresh object of this realm, not over the script's object: a frozen member of the
    // target would have to be reported as it is (proxy invariant), unguarded.
    var isArray = __ag_ArrayIsArray(value);
    var guard = new __ag_ParentProxy(isArray ? [] : __ag_objectCreate(null), {
      get: function(_shell, property) {
        return readForHost(value, property);
      },
      has: function(_shell, property) {
        return askForHost(__ag_ReflectHas, [value, property]);
      },
      // A built-in that lists the object (to copy or to serialize it) sees the script's own
      // properties, each as a data property holding what a read of it gives.
      ownKeys: function() {
        return askForHost(__ag_ReflectOwnKeys, [value]);
      },
      getOwnPropertyDescriptor: function(_shell, property) {
        var descriptor = askForHost(__ag_ReflectGetOwnPropertyDescriptor, [value, property]);
        if (!descriptor) {
          return undefined;
        }
        return {
          value: readForHost(value, property),
          writable: true,
          enumerable: descriptor.enumerable === true,
          configurable: !(isArray && property === 'length')
        };
      },
      // What a built-in stores in the object is a host value like any other.
      set: function(_shell, property, stored) {
        return askForHost(__ag_ReflectSet, [value, property, toSandboxValue(stored), value]);
      },
      defineProperty: function(_shell, property, descriptor) {
        if ('get' in descriptor || 'set' in descriptor) {
          return false;
        }
        var current = askForHost(__ag_ReflectGetOwnPropertyDescriptor, [value, property]);
        if (!staysAsDescribed(descriptor, current, isArray && property === 'length')) {
          return false;
        }
        var defined = __ag_objectCreate(null);
        if ('value' in descriptor) defined.value = toSandboxValue(descriptor.value);
        if ('writable' in descriptor) defined.writable = descriptor.writable;
        if ('enumerable' in descriptor) defined.enumerable = descriptor.enumerable;
        if ('configurable' in descriptor) defined.configurable = descriptor.configurable;
        return askForHost(__ag_ReflectDefineProperty, [value, property, defined]);
      },
      deleteProperty: function() {
        return false;
      },
      // The shell stays extensible: on any other the engine would refuse what the traps answer.
      preventExtensions: function() {
        return false;
      }
    });
    guardedHostArguments.set(guard, value);
    return guard;
  }

  /**
   * Whether a property is still what a guard describes after a definition: writable, and configurable
   * but for the length of an array ('fixed'). A field that a definition leaves out keeps its value on a
   * property that is there, and is false on a new one or on an accessor that becomes data.
   */
  function staysAsDescribed(definition, current, fixed) {
    var keepsKind = current !== undefined && ('value' in current || !('value' in definition));
    var writable = 'writable' in definition ? definition.writable === true : keepsKind;
    var configurable = 'configurable' in definition ? definition.configurable === true : current !== undefined;
    return writable && (configurable || fixed);
  }

  function readForHost(holder, property) {
    var member = askForHost(__ag_ReflectGet, [holder, property, holder]);
    if (typeof member !== 'function' || (__ag_ArrayIsArray(holder) && isArrayIndexKey(property))) {
      return guardArgumentForHost(member);
    }
    var method = {
      call(...hostArgs) {
        return callForHost(member, holder, hostArgs, property === 'then');
      }
    }.call;
    guardedHostArguments.set(method, member);
    return method;
  }

  /** Whether a value is an array for the language. A revoked Proxy, which it cannot tell about, is none. */
  function isList(value) {
    try {
      return __ag_ArrayIsArray(value);
    } catch (e) {
      return false;
    }
  }

  /** Whether a property key is an array index ('0' to '4294967294' in canonical form). */
  function isArrayIndexKey(property) {
    if (typeof property !== 'string') {
      return false;
    }
    var index = +property;
    return index >>> 0 === index && index !== 4294967295 && '' + index === property;
  }

  /**
   * A value of THIS realm on its way into script code. Objects created here (the arrays that
   * Object.keys and Object.entries build, a promise of this realm) are not the script's and not
   * the host's; unwrapped, each is a raw parent-realm object with a live prototype chain.
   * Primitives, the script's own values, safe errors and values already behind the membrane
   * pass as they are.
   */
  function toScriptValue(value) {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
      return value;
    }
    if (membraneProxies.has(value) || safeErrors.has(value) || belongsToScript(value)) {
      return value;
    }
    return createSecureProxy(value, 0, false);
  }

  /**
   * Arguments for a built-in method of a parent-realm object (see createMethodForwarder; for the ones
   * that hand their arguments on, see handsArgumentsOn). Such a method (forEach, map, sort, reduce,
   * then, ...) calls a script callback with the elements and with the collection itself: each callback
   * is replaced by one that receives them through toScriptValue. The callback keeps its receiver, and
   * what it returns goes back unchanged.
   * One guard per function, so a function stored by one call is found by the next (push, includes).
   * A function that is a guard already is passed as it is.
   */
  function guardCallbacksForRealm(args) {
    var guardedArgs = [];
    for (var i = 0; i < args.length; i++) {
      guardedArgs[i] =
        typeof args[i] === 'function' && !guardedScriptFunctions.has(args[i]) ? guardScriptFunction(args[i]) : args[i];
    }
    return guardedArgs;
  }

  function guardCallbackForRealm(callback) {
    return function() {
      var realmArgs = [];
      for (var i = 0; i < arguments.length; i++) {
        realmArgs[i] = toScriptValue(arguments[i]);
      }
      return __ag_ReflectApply(callback, toScriptValue(this), realmArgs);
    };
  }

  // SECURITY (a function of the script on a value of this realm): a script can store a function
  // of its own on a value of THIS realm that it holds behind the membrane (a tool result, the
  // array a built-in made, a promise), as a property, a getter or a setter. Whoever finds the
  // function there calls it: the script through the membrane, but also a built-in of this realm
  // that works on the raw value (a conversion looks up toString, a read runs a getter), and that
  // built-in calls it with the raw value as its receiver. So what is stored on the raw value is
  // never the script's function but a guard of this realm that calls it with what the script may
  // hold (see guardCallbackForRealm), and a read through the membrane gives the script its own
  // function back.
  const scriptFunctionGuards = new WeakMap();
  const guardedScriptFunctions = new WeakMap();

  // A function without a known owner is guarded like one of the script's; a read gives it behind the
  // membrane.
  function guardScriptFunction(fn) {
    var guard = scriptFunctionGuards.get(fn);
    if (!guard) {
      guard = guardCallbackForRealm(fn);
      scriptFunctionGuards.set(fn, guard);
      forwardedMethods.set(guard, fn);
    }
    if (!guardedScriptFunctions.has(guard) && (membraneProxies.has(fn) || belongsToScript(fn))) {
      guardedScriptFunctions.set(guard, fn);
    }
    return guard;
  }

  // The guards of getters, one for each.
  const scriptGetterGuards = new WeakMap();

  /**
   * The guard of a function stored as a getter. A function that the getter answers is answered as its
   * guard too. A read through the membrane gives the script the function itself.
   */
  function guardScriptGetter(fn) {
    var guard = guardScriptFunction(fn);
    var getter = scriptGetterGuards.get(fn);
    if (!getter) {
      getter = function() {
        var answer = __ag_ReflectApply(guard, this, []);
        return needsGuard(answer) ? guardScriptFunction(answer) : answer;
      };
      scriptGetterGuards.set(fn, getter);
    }
    if (guardedScriptFunctions.has(guard)) guardedScriptFunctions.set(getter, fn);
    return getter;
  }

  /**
   * Whether a function is stored on a value of this realm as its guard: every one that is not of this
   * realm, also one that the script holds behind the membrane.
   */
  function needsGuard(value) {
    return typeof value === 'function' && ownerOf(value) !== OWNER_REALM;
  }

  /** Whether a function is a class: a constructor whose source text begins with that word (a method can as well). */
  function isClass(fn) {
    try {
      if (!/^class\\b/.test(__ag_ReflectApply(__ag_FunctionToString, fn, []))) return false;
      __ag_ReflectConstruct(__ag_Object, [], fn);
      return true;
    } catch (e) {
      return false;
    }
  }

  // The form in which a guarded function is pinned on a value of this realm (see descriptorForRealmValue).
  const pinnedForms = new WeakMap();
  const pinnedScriptFunctions = new WeakSet();

  /**
   * What stands on a value of this realm for a guarded function that is neither configurable nor
   * writable: a Proxy of the inner realm on the function the guard stands for, which the script may hold.
   * A call of it runs the guard; everything else (its properties, 'new') is the function's. One per function.
   * A class stands there itself: it is only ever constructed, and its static members expect it as receiver.
   */
  function pinnedForm(guard) {
    var fn = guardedScriptFunctions.get(guard);
    if (pinnedScriptFunctions.has(fn) || isClass(fn)) {
      return fn;
    }
    var form = pinnedForms.get(fn);
    if (!form) {
      form = __ag_innerMembrane.makeProxy(fn, {
        apply: function(_target, receiver, args) {
          return __ag_ReflectApply(guard, receiver, args);
        }
      });
      membraneProxies.add(form);
      pinnedScriptFunctions.add(form);
      pinnedForms.set(fn, form);
    }
    return form;
  }

  /**
   * Whether a value is a raw object or function of this realm: not a primitive, not the script's
   * own, not a safe error and not behind the membrane already.
   */
  function isRawRealmReference(value) {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
      return false;
    }
    return !membraneProxies.has(value) && !safeErrors.has(value) && !belongsToScript(value);
  }

  /**
   * Whether an object is a plain one of this realm, or has no prototype. The built-in methods of any other
   * kind (an array, a promise) make their results with the constructor of the value they are called on,
   * so that one stays the kind's own.
   */
  function isPlainObject(obj) {
    try {
      var proto = __ag_ReflectGetPrototypeOf(obj);
      return proto === null || proto === __ag_ObjectPrototype;
    } catch (e) {
      return false;
    }
  }

  /**
   * The descriptor to apply when a script defines a property on a value of this realm.
   *
   * - A function of the script (the value, the getter or the setter) is stored as its guard.
   * - A data property that ends up neither configurable nor writable is pinned: the language
   *   requires every later read through a Proxy to answer with exactly what is stored. What is
   *   stored then is the membrane's own answer for the value (its proxy), so that freezing or
   *   sealing a value does not turn its nested values into raw objects of this realm. For a function of
   *   the script it is the pinned form of its guard (see pinnedForm), and the function itself as an
   *   item of an array. A definition that names such a function has to be reported with that very
   *   function (proxy invariant), so it is refused.
   */
  function descriptorForRealmValue(obj, property, descriptor, depth) {
    if (descriptor === null || typeof descriptor !== 'object') {
      return descriptor;
    }
    var next = {};
    var fields = ['value', 'get', 'set', 'writable', 'enumerable', 'configurable'];
    for (var f = 0; f < fields.length; f++) {
      if (fields[f] in descriptor) next[fields[f]] = descriptor[fields[f]];
    }
    if (needsGuard(next.value)) next.value = guardScriptFunction(next.value);
    if (needsGuard(next.get)) next.get = guardScriptGetter(next.get);
    if (needsGuard(next.set)) next.set = guardScriptFunction(next.set);

    if ('get' in next || 'set' in next) {
      return next;
    }
    var current = __ag_getOwnPropertyDescriptor(obj, property);
    var currentIsData = !!current && 'value' in current;
    if (current && !currentIsData && !('value' in next) && !('writable' in next)) {
      // Stays an accessor
      return next;
    }
    if (currentIsData && !current.configurable && !current.writable) {
      // Pinned already: nothing can be stored in its place
      return next;
    }
    var configurable = 'configurable' in next ? next.configurable : (current ? current.configurable : false);
    var writable = 'writable' in next ? next.writable : (currentIsData ? current.writable : false);
    if (!configurable && !writable) {
      var pinned = 'value' in next ? next.value : (currentIsData ? current.value : undefined);
      if (guardedScriptFunctions.has(pinned) && !(__ag_ArrayIsArray(obj) && isArrayIndexKey(property))) {
        next.value = pinnedForm(pinned);
        if ('value' in descriptor && descriptor.value !== next.value) {
          throw createSafeError(
            "Defining function '" + String(property) + "' as neither configurable nor writable on this value is not supported",
            'TypeError'
          );
        }
      } else if (isRawRealmReference(pinned)) {
        next.value = createSecureProxy(pinned, depth + 1, false);
      }
    }
    return next;
  }

  /**
   * An object of this realm on its way behind the membrane: a function of the script that a
   * built-in of this realm stored in it by name (Object.fromEntries, Object.groupBy) is replaced
   * by its guard, as the membrane does for a function the script stores there itself. An array
   * holds its items by index, which no built-in calls as a method of the array. Only called for an
   * object that is known to be of this realm.
   */
  function guardScriptFunctionsOf(obj) {
    var keys;
    try {
      keys = __ag_ReflectOwnKeys(obj);
    } catch (e) {
      return;
    }
    for (var k = 0; k < keys.length; k++) {
      var own = __ag_getOwnPropertyDescriptor(obj, keys[k]);
      if (!own || !('value' in own) || !own.writable || !needsGuard(own.value)) continue;
      try {
        obj[keys[k]] = guardScriptFunction(own.value);
      } catch (e) { /* left as it is */ }
    }
  }

  /**
   * The result of a built-in method of host data. An array (map, filter, slice, concat, ...) is
   * copied into an array of this realm, so the script can sort or extend what it derived
   * without that being a write to a host object; its elements stay wrapped. Anything else is
   * wrapped as host-owned.
   */
  function wrapHostBuiltinResult(result) {
    if (result === null || (typeof result !== 'object' && typeof result !== 'function')) {
      return result;
    }
    if (guardedHostArguments.has(result)) {
      result = guardedHostArguments.get(result);
    }
    if (membraneProxies.has(result)) {
      return result;
    }
    if (belongsToScript(result)) {
      return createSecureProxy(result, 0, false);
    }
    if (ownerOf(result) !== OWNER_REALM) {
      providedByHost.add(result);
    }
    if (__ag_ArrayIsArray(result)) {
      var copy = [];
      var length = result.length;
      for (var i = 0; i < length; i++) {
        copy[i] = toSandboxValue(result[i]);
      }
      return createSecureProxy(copy, 0, false);
    }
    return createSecureProxy(result, 0, true);
  }

  /**
   * Refuse a write through the membrane to a HOST-owned value. A custom global is the host's own
   * object, shared by every execution of the enclave: a script that could assign to it would
   * change what later executions and the host itself read, and could plant sandbox objects in it.
   */
  /**
   * What a script gets in place of a built-in method of host data that may not be called on it:
   * one that changes its receiver (push, sort, Map.prototype.set, ... called on host data would
   * write to the host's own object without ever reaching the set trap), or one that runs a
   * regular expression (test, exec and the methods a string calls on one: the host's pattern is
   * not run for the script, whatever the security level; a result that is silently undefined
   * would read as "no match"). Null for every other method.
   */
  // Handed out in place of a host function that compiles source text.
  function refuseCompiling() {
    throw createSafeError(${JSON.stringify(SOURCE_COMPILER_MESSAGE)}, 'TypeError');
  }

  function refusedHostBuiltin(value, propName, depth) {
    var refusedOnHostData = hostIsMutatingBuiltin(value);
    if (refusedOnHostData === 'match') {
      return createSecureProxy(function() {
        throw createSafeError(hostRegExpMessage);
      }, depth + 1, false);
    }
    if (refusedOnHostData) {
      return createSecureProxy(function() {
        return refuseHostWrite("Calling '" + propName + "' on the value");
      }, depth + 1, false);
    }
    return null;
  }

  function refuseHostWrite(action) {
    if (throwOnBlocked) {
      throw createSafeError(
        "Security violation: " + action + " is blocked. " +
        "Values passed in globals are read-only inside the sandbox."
      );
    }
    // Where blocked reads do not throw (PERMISSIVE), a write still does, as in the single VM
    throw createSafeError(${JSON.stringify(HOST_VALUE_READ_ONLY_MESSAGE)}, 'TypeError');
  }

  // What a read of a value the host provided gives is provided by the host too (see providedByHost).
  function noteProvided(kept, value) {
    if (kept.host && value !== null && (typeof value === 'object' || typeof value === 'function') && providedByHost.has(kept.obj)) {
      providedByHost.add(value);
    }
    return value;
  }

  // A built-in method of the host as the script gets it, called on 'holder', a value of the host
  function hostMethodAt(depth, value, holder) {
    var method = createMethodForwarder(value, holder, false, value);
    ungatedHostFunctions.add(method);
    providedByHost.add(method);
    return createSecureProxy(method, depth + 1, true);
  }

  // A function read off obj as the script gets it: a method of a host value is called on obj.
  function memberFunction(kept, value, propName) {
    var obj = kept.obj;
    var depth = kept.depth;
    var host = kept.host;
    var foreign = kept.foreign;
    var proxy = kept.proxy;
    function hostMethod(method, holder) { return hostMethodAt(depth, method, holder); }
    if (scriptArray !== null && value === __ag_Array) {
      return scriptArray;
    }
    // ('values' by its name, of a list of this realm, stays its own: the list that iterator's 'toArray' makes
    // finds an object of the script again)
    if (listIterators.has(value) && __ag_ArrayIsArray(obj) && !(foreign && propName === 'values')) {
      return __ag_realmAccounting.iterate(listIterators.get(value), proxy);
    }
    if (host && hostIterators.has(value)) return hostSteps(value, obj);
    if (host && hostCompilesSource(value)) {
      return createSecureProxy(refuseCompiling, depth + 1, false);
    }
    // A function of the script that sits on a value of this realm or of the host is the script's
    // own: it gets it back as it is, and calls it on the value it holds (see guardScriptFunction).
    var valueOwner = OWNER_UNKNOWN;
    if (host || foreign) {
      if (guardedScriptFunctions.has(value)) {
        return guardedScriptFunctions.get(value);
      }
      if (guardedHostArguments.has(value)) {
        return guardedHostArguments.get(value);
      }
      if (membraneProxies.has(value)) {
        return value;
      }
      valueOwner = ownerOf(value);
      if (valueOwner === OWNER_SCRIPT) {
        return value;
      }
    }
    // The text of a host function is a fixed form, never its source: toString (and
    // toLocaleString, which calls it) read off a host function answer with that form. A
    // forwarder stands for the host method it calls, and its own methods are this realm's.
    if (host && typeof obj === 'function') {
      var ownTextMethod = value === __ag_FunctionToString || value === __ag_ObjectToLocaleString;
      var functionText = hostFunctionText(
        ownTextMethod ? null : value,
        forwardedMethods.has(obj) ? forwardedMethods.get(obj) : obj
      );
      if (typeof functionText === 'string') {
        return createSecureProxy(createTextAnswer(functionText), depth + 1, false);
      }
    }
    // A method that is called on a value of its own kind has a name here (see growingBuiltinMethod)
    var hostBuiltin = host && hostIsBuiltinMethod(value, obj);
    // push, sort, Map.prototype.set, ... called on host data would write to the host's
    // own object without ever reaching the set trap.
    var refusedMethod = host ? refusedHostBuiltin(value, propName, depth) : null;
    if (refusedMethod) {
      return refusedMethod;
    }
    // A function without a known owner is called like one of the script's, through its guard.
    var guardFirst = foreign && valueOwner !== OWNER_REALM;
    var ofRealm = foreign && !guardFirst && typeof obj === 'object';
    var own = innerMethodFor(value, obj, proxy, ofRealm, typeof hostBuiltin === 'string' ? hostBuiltin : undefined, hostMethod);
    if (own !== null) {
      return own;
    }
    // ('apply' calls the function it is read off: counted like every call of it)
    if (hostBuiltin && hostBuiltin !== 'apply') {
      return hostMethod(value, obj);
    }
    var ofText = foreign && handsTextOn.has(value) && hasSlot(__ag_StringValueOf, obj);
    var method = createMethodForwarder(
      guardFirst ? guardScriptFunction(value) : value,
      ofText ? __ag_ReflectApply(__ag_StringValueOf, obj, []) : obj,
      ofRealm && !ofText && !handsArgumentsOn.has(value),
      value
    );
    if (host && (providedByHost.has(obj) || valueOwner === OWNER_HOST)) {
      providedByHost.add(method);
    }
    return createSecureProxy(method, depth + 1, host);
  }

  /**
   * The traps of every membrane proxy, called on what the proxy keeps (see the end of createSecureProxy):
   * one function a trap for all of them, or each proxy would take 2,000 bytes. Nothing a trap throws
   * reaches the script without going through launderThrown.
   */
  const membraneTraps = {
    __proto__: null,
    get: guarded(function(_target, property, receiver) {
      var obj = this.obj;
      var depth = this.depth;
      var host = this.host;
      var shelled = this.shelled;
      var foreign = this.foreign;
      var propName = String(property);

      // Check if property is non-configurable (proxy invariant requires returning actual value)
      var descriptor = __ag_getOwnPropertyDescriptor(obj, property);
      var isNonConfigurable = descriptor && !descriptor.configurable;

      // Proxy invariant: if the target has a non-configurable, non-writable data property,
      // the proxy must return the exact same value (cannot wrap/bind/proxy it).
      // This matters for hardened properties like Error.prepareStackTrace.
      if (descriptor && isNonConfigurable && 'value' in descriptor && descriptor.writable === false) {
        var exactValue = descriptor.value;
        var exactIsReference = exactValue !== null && (typeof exactValue === 'object' || typeof exactValue === 'function');
        // On a host-owned value the exact reference cannot be handed over: it would cross
        // the barrier unwrapped and its prototype chain reaches the host Function
        // constructor. Primitives stay safe to report, so only object/function values are
        // refused. (The proxy of a host value stands on a shell, which would let it be wrapped:
        // the single VM cannot, and a script gets the same answer in both.)
        if (host && exactIsReference) {
          throw createSafeError(
            "Security violation: Access to '" + propName + "' is blocked. " +
            "This property cannot be exposed without breaking the sandbox barrier."
          );
        }
        // A shelled callable is not the Proxy target, so no invariant pins its value: a
        // reference takes the blocking and wrapping path below like any other read.
        if (!shelled || !exactIsReference) {
          // A raw object of this realm that is pinned in a value of this realm (a member of
          // an intrinsic of this realm, which is frozen) can be neither handed over nor
          // wrapped. What a script pins itself is stored wrapped (descriptorForRealmValue).
          if (foreign && isRawRealmReference(exactValue)) {
            throw createSafeError(
              "Security violation: Access to '" + propName + "' is blocked. " +
              "This property cannot be exposed without breaking the sandbox barrier."
            );
          }
          return exactValue;
        }
      }

      // Block dangerous properties. The ONLY [[Get]] invariant that forces a specific return
      // value is for a non-writable + non-configurable DATA property, which is handled above.
      // Anything reaching here is configurable, a non-configurable WRITABLE data property (such
      // as a function own prototype), or a non-configurable accessor; the invariant constrains
      // none of these, so the trap must never hand back the raw value. GHSA-3279: the old
      // "isNonConfigurable and not host -> return Reflect.get(...)" branch leaked the raw
      // writable prototype, exposing a parent-realm Object and defeating the membrane.
      if (blockedPropertiesSet.has(propName)) {
        if (throwOnBlocked) {
          throw createSafeError(
            "Security violation: Access to '" + propName + "' is blocked. " +
            "This property can be used for sandbox escape attacks."
          );
        }
        return undefined;
      }

      // A forwarder stands in for the method it calls: report that method's arity and name.
      if (shelled && (property === 'length' || property === 'name') && forwardedMethods.has(obj)) {
        var described = __ag_getOwnPropertyDescriptor(forwardedMethods.get(obj), property);
        var describedValue = described && 'value' in described ? described.value : undefined;
        return (typeof describedValue === 'number' || typeof describedValue === 'string')
          ? describedValue
          : (property === 'length' ? 0 : '');
      }

      // The stack of an error stays with the code that made it.
      if (host && property === 'stack' && hostHasEngineStack(obj)) {
        return undefined;
      }

      // The receiver is obj, not the proxy: an accessor that checks its receiver's internal
      // slot (Map.prototype.size, a typed array's length, ...) rejects a Proxy.
      var value = noteProvided(this, __ag_ReflectGet(obj, property, obj));

      // A method is handed out as a forwarder that calls it on the object it was read from
      // (this keeps internal-slot access working for Promises, Dates, ...), then proxied to
      // block constructor access. It is a closure rather than value.bind(obj): a bound
      // function keeps the realm of its target (see realmOwnedCallables).
      // Read again it is the same one, as long as the value has the same function there.
      if (typeof value === 'function') {
        if (typeof property === 'symbol') {
          return memberFunction(this, value, propName);
        }
        var methods = this.methods;
        if (methods === undefined) {
          methods = this.methods = { __proto__: null };
        }
        var read = methods[propName];
        if (read === undefined || read.value !== value) {
          read = methods[propName] = { value: value, member: memberFunction(this, value, propName) };
        }
        return read.member;
      }

      // Recursively proxy nested objects to maintain security barrier
      // This prevents attacks like: process.env.__proto__.constructor
      if (value !== null && typeof value === 'object') {
        // (Before the proxy is made: that can be refused, and the promise is the script's then as well)
        if (host) hostReadByScript(obj, property, value);
        return createSecureProxy(value, depth + 1, host);
      }

      return value;
    }),
    set: guarded(function(_target, property, value, receiver) {
      var obj = this.obj;
      var host = this.host;
      var propName = String(property);
      if (blockedPropertiesSet.has(propName)) {
        if (throwOnBlocked) {
          throw createSafeError(
            "Security violation: Setting '" + propName + "' is blocked. " +
            "This property can be used for sandbox escape attacks."
          );
        }
        return false;
      }
      if (host) {
        return refuseHostWrite("Setting '" + propName + "'");
      }
      return __ag_ReflectSet(obj, property, value, receiver);
    }),
    defineProperty: guarded(function(_target, property, descriptor) {
      var obj = this.obj;
      var depth = this.depth;
      var host = this.host;
      var shelled = this.shelled;
      var foreign = this.foreign;
      var ofThisRealm = this.ofThisRealm;
      var propName = String(property);
      if (blockedPropertiesSet.has(propName)) {
        if (throwOnBlocked) {
          throw createSafeError(
            "Security violation: Defining '" + propName + "' is blocked. " +
            "This property can be used for sandbox escape attacks."
          );
        }
        return false;
      }
      if (host) {
        return refuseHostWrite("Defining '" + propName + "'");
      }
      if (foreign && propName === 'constructor' && !isPlainObject(obj)) {
        return false;
      }
      // A shell has no properties: refuse one that would be non-configurable on obj, as a new one is by default.
      var definesFixed = descriptor && (descriptor.configurable === false ||
        (!('configurable' in descriptor) && !__ag_hasOwnProperty.call(obj, property)));
      if (shelled && definesFixed) {
        throw createSafeError(
          "Security violation: Defining non-configurable property '" + propName + "' on a function is blocked."
        );
      }
      // An object without a known owner takes data, and no functions.
      if (foreign && !ofThisRealm) {
        if (needsGuard(descriptor.value) || needsGuard(descriptor.get) || needsGuard(descriptor.set)) {
          throw createSafeError("Defining function '" + propName + "' on this value is not supported", 'TypeError');
        }
        return __ag_ReflectDefineProperty(obj, property, descriptor);
      }
      return __ag_ReflectDefineProperty(
        obj,
        property,
        foreign ? descriptorForRealmValue(obj, property, descriptor, depth) : descriptor
      );
    }),
    deleteProperty: guarded(function(_target, property) {
      var obj = this.obj;
      var host = this.host;
      if (host) {
        return refuseHostWrite("Deleting '" + String(property) + "'");
      }
      return __ag_ReflectDeleteProperty(obj, property);
    }),
    has: guarded(function(_target, property) {
      var obj = this.obj;
      return __ag_ReflectHas(obj, property);
    }),
    getOwnPropertyDescriptor: guarded(function(_target, property) {
      var obj = this.obj;
      var depth = this.depth;
      var host = this.host;
      var shelled = this.shelled;
      var foreign = this.foreign;
      var propName = String(property);
      var descriptor = __ag_ReflectGetOwnPropertyDescriptor(obj, property);
      if (descriptor) {
        noteProvided(this, descriptor.value);
      }
      if (host && property === 'stack' && descriptor && descriptor.configurable && hostHasEngineStack(obj)) {
        return { value: undefined, writable: true, enumerable: descriptor.enumerable, configurable: true };
      }

      // A shelled callable is not the Proxy target, so the engine would reject a
      // non-configurable report (the shell has no such property): describe such a property as
      // configurable. Nothing is lost, because no invariant pins the shell to obj either.
      var reportable = function(actual) {
        if (!shelled || !actual || actual.configurable) return actual;
        var relaxed = {};
        for (var rk in actual) { if (__ag_hasOwnProperty.call(actual, rk)) relaxed[rk] = actual[rk]; }
        relaxed.configurable = true;
        return relaxed;
      };

      // Mirror the get trap's refusal of an object or a function pinned on a HOST-owned value:
      // reported with its exact value it would cross the barrier unwrapped via descriptor.value,
      // and its prototype chain reaches the host Function constructor. Primitives stay safe to
      // report.
      if (host && descriptor && !descriptor.configurable && descriptor.writable === false && 'value' in descriptor) {
        var exactValue = descriptor.value;
        if (exactValue !== null && (typeof exactValue === 'object' || typeof exactValue === 'function')) {
          throw createSafeError(
            "Security violation: Access to property descriptor for '" + propName + "' is blocked. " +
            "This property cannot be exposed without breaking the sandbox barrier."
          );
        }
        return reportable(descriptor);
      }

      // Accessor descriptors expose raw getter/setter functions. A non-configurable accessor
      // must be reported with its exact get/set (proxy invariant) and so cannot be wrapped:
      // deny it if it carries a function whose prototype chain reaches the host constructor.
      if (descriptor && !descriptor.configurable &&
          (typeof descriptor.get === 'function' || typeof descriptor.set === 'function')) {
        throw createSafeError(
          "Security violation: Access to property descriptor for '" + propName + "' is blocked. " +
          "This property cannot be exposed without breaking the sandbox barrier."
        );
      }

      // Must return actual descriptor for other non-configurable properties (proxy invariant).
      // A shelled callable has no such invariant: its property takes the blocking and wrapping
      // path below, described as configurable.
      if (descriptor && !descriptor.configurable) {
        if (!shelled) {
          // On a value of this realm such a description would hand out a raw object of this
          // realm. A writable property may be described with another value (the wrapped one);
          // a pinned one may not, and is refused as the get trap refuses it.
          if (foreign && 'value' in descriptor && isRawRealmReference(descriptor.value)) {
            if (descriptor.writable === false) {
              throw createSafeError(
                "Security violation: Access to property descriptor for '" + propName + "' is blocked. " +
                "This property cannot be exposed without breaking the sandbox barrier."
              );
            }
            var described = {};
            for (var nk in descriptor) { if (__ag_hasOwnProperty.call(descriptor, nk)) described[nk] = descriptor[nk]; }
            described.value = guardedScriptFunctions.has(descriptor.value)
              ? guardedScriptFunctions.get(descriptor.value)
              : createSecureProxy(descriptor.value, depth + 1, false);
            return described;
          }
          if (!host || !('value' in descriptor)) {
            return descriptor;
          }
          // A blocked name must stay listed (proxy invariant): it is described without its value.
          if (blockedPropertiesSet.has(propName)) {
            var hidden = {};
            for (var hk in descriptor) { if (__ag_hasOwnProperty.call(descriptor, hk)) hidden[hk] = descriptor[hk]; }
            hidden.value = undefined;
            return hidden;
          }
          // What is left is a writable property of a host value: its value is wrapped below.
        }
        descriptor = reportable(descriptor);
      }

      // Block configurable dangerous properties
      if (blockedPropertiesSet.has(propName)) {
        if (throwOnBlocked) {
          throw createSafeError(
            "Security violation: Access to property descriptor for '" + propName + "' is blocked. " +
            "This property can be used for sandbox escape attacks."
          );
        }
        return undefined;
      }

      // A configurable accessor's getter/setter may be safely proxied so the descriptor never
      // hands back a raw function that leads to the host Function constructor.
      if (descriptor && (typeof descriptor.get === 'function' || typeof descriptor.set === 'function')) {
        var accessorWrapped = {};
        for (var ak in descriptor) { if (__ag_hasOwnProperty.call(descriptor, ak)) accessorWrapped[ak] = descriptor[ak]; }
        // A getter or setter of the script is described as the script's function, not as the
        // guard that is stored for it (see guardScriptFunction).
        if (typeof descriptor.get === 'function') {
          accessorWrapped.get = guardedScriptFunctions.has(descriptor.get)
            ? guardedScriptFunctions.get(descriptor.get)
            : createSecureProxy(descriptor.get, depth + 1, host);
        }
        if (typeof descriptor.set === 'function') {
          accessorWrapped.set = guardedScriptFunctions.has(descriptor.set)
            ? guardedScriptFunctions.get(descriptor.set)
            : createSecureProxy(descriptor.set, depth + 1, host);
        }
        return accessorWrapped;
      }

      // Wrap object/function values so a descriptor read cannot hand back a raw reference that
      // the get trap would otherwise have proxied. A method of a host value is described as the
      // get trap hands it out (see memberFunction), so one the get trap withholds on host data
      // (one that changes its receiver, or runs a regular expression) is withheld here too.
      if (descriptor && 'value' in descriptor) {
        var value = descriptor.value;
        if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
          var wrapped = {};
          for (var dk in descriptor) { if (__ag_hasOwnProperty.call(descriptor, dk)) wrapped[dk] = descriptor[dk]; }
          if (host && typeof value === 'function') {
            wrapped.value = memberFunction(this, value, propName);
          } else {
            wrapped.value = guardedScriptFunctions.has(value)
              ? guardedScriptFunctions.get(value)
              : createSecureProxy(value, depth + 1, host);
          }
          return wrapped;
        }
      }
      return descriptor;
    }),
    ownKeys: guarded(function(_target) {
      var obj = this.obj;
      var shelled = this.shelled;
      var keys = __ag_ReflectOwnKeys(obj);
      return keys.filter(function(key) {
        var keyStr = String(key);
        // Keep non-blocked properties
        if (!blockedPropertiesSet.has(keyStr)) {
          return true;
        }
        // Must keep non-configurable properties (proxy invariant). A shelled callable is not
        // the Proxy target, so nothing forces its blocked keys to be listed.
        if (shelled) {
          return false;
        }
        var descriptor = __ag_getOwnPropertyDescriptor(obj, key);
        if (descriptor && !descriptor.configurable) {
          return true;
        }
        // Filter out blocked configurable properties
        return false;
      });
    }),
    getPrototypeOf: guarded(function(_target) {
      // Return null to hide prototype chain
      return null;
    }),
    // SECURITY (GHSA-grmc-r8vw-226r): the get trap re-wraps values obtained via property
    // ACCESS, but function-call results cross the same trust boundary and must be wrapped
    // too. Without an apply trap, calling a wrapped function (for example the then method
    // of the secure Promise returned by callTool) falls through to the default call and
    // returns a RAW host object; the sandbox can then walk its prototype chain
    // (Promise.prototype up to Function) to reach the host Function constructor for RCE.
    // Results are re-wrapped at a FRESH depth (0) so a chain of calls such as
    // then().then() cannot inflate depth past the recursion cap and leak an unwrapped value.
    //
    // SECURITY: a call into a HOST function (a custom global, a method read off one, or
    // call/apply/bind on one) goes through the global-function gate instead: abort check,
    // maxGlobalFunctionCalls, the shared operation rate limit, and a sanitized, parent-realm
    // copy of the result. Without it those calls skipped every limit that guards callTool, and
    // their results arrived unsanitized. Only built-in methods of host data are exempt.
    apply: guarded(function(_target, thisArg, args) {
      var obj = this.obj;
      var host = this.host;
      if (!host) {
        return createSecureProxy(
          __ag_ReflectApply(obj, thisArg, args),
          0,
          false
        );
      }
      if (!ungatedHostFunctions.has(obj)) {
        return callHostFunction(obj, args);
      }
      // A built-in method of host data: script callbacks receive wrapped host values, and the
      // result is wrapped (an array is copied into this realm first). It is counted last: a refusal
      // must not leave a promise the script chained without its handler.
      var method = forwardedMethods.get(obj);
      var made = hostChainedByScript(method, __ag_ReflectApply(obj, undefined, guardCallbacksForHost(args)));
      return wrapHostBuiltinResult(handedOver(method, made));
    }),
    // Freezing or sealing a host-owned value would change it for the host and for every later
    // execution. A shell must stay extensible, or the engine would start holding the traps
    // above to the shell's own (empty) shape instead of letting them answer for obj.
    preventExtensions: guarded(function() {
      if (this.host) {
        return refuseHostWrite('Freezing or sealing the value');
      }
      return false;
    }),
    // (Only for a value of the host, see 'kept' in createSecureProxy)
    isExtensible: guarded(function() {
      return __ag_ReflectIsExtensible(this.obj);
    }),
    // The default would change the prototype of the Proxy target: of the shell (pointless), of
    // a host-owned value (a write to the host), or of a value of this realm, whose prototype
    // chain is how the membrane tells it from a value of the script (see 'foreign' below).
    setPrototypeOf: guarded(function() {
      if (this.host) {
        return refuseHostWrite('Changing the prototype of the value');
      }
      return false;
    }),
    // Constructing a HOST function would hand back a raw host instance without passing the
    // gate, so it is refused. Realm-owned values keep NO construct trap (undefined below means
    // the default behavior): every constructor reachable from sandbox code resolves to an
    // inner-VM or parent-VM intrinsic, and BOTH of those realms run with code generation
    // from strings disabled, so a 'new X()' result cannot reach a usable Function
    // constructor. Wrapping construct results would additionally break the proxy invariant
    // for the frozen (non-extensible) Error objects the harness throws (getPrototypeOf must
    // not report null for a non-extensible target), masking legitimate errors.
    construct: guarded(function(_target, args, newTarget) {
      if (this.host) {
        throw createSafeError('Host functions cannot be called with new', 'TypeError');
      }
      // The shell only lends its realm: obj makes the object, which is wrapped like a call result.
      return createSecureProxy(__ag_ReflectConstruct(this.obj, args, newTarget), 0, false);
    })
  };

  /**
   * Create a secure proxy that blocks access to dangerous properties
   * Defense-in-depth against attacks like: callTool['const' + 'ructor']
   *
   * IMPORTANT: Must respect JavaScript proxy invariants:
   * - Non-configurable properties must return their actual value
   * - Non-configurable non-writable properties cannot be hidden
   *
   * The host flag marks a value that originates in the HOST realm (custom globals and
   * everything reachable from what they return). The host realm is the only one with code
   * generation from strings enabled, so a raw reference that escapes from it is remote code
   * execution; such a subtree refuses the reads a realm-owned object is allowed to answer.
   */
  function createSecureProxy(obj, depth, host) {
    if (depth === undefined) depth = 0;
    host = host === true;
    // Recursion backstop. Fail CLOSED: returning the raw target here was the reported escape.
    // A bind chain inflates depth (each read binds a FRESH function, so the identity cache never
    // dedupes it) past the cap, and the raw host function prototype chain reaches the host
    // Function constructor for RCE. Throwing keeps the membrane total; the cap sits far above any
    // legitimately-deep (pre-sanitized) value so real data is never rejected.
    if (depth > ${MEMBRANE_MAX_RECURSION_DEPTH}) {
      throw createSafeError('Security violation: secure-proxy recursion depth exceeded.');
    }

    // Skip primitives and null
    if (obj === null || typeof obj !== 'object' && typeof obj !== 'function') {
      return obj;
    }

    // Idempotent in both modes: a membrane proxy is never wrapped again. See scriptValues for the others.
    if (membraneProxies.has(obj) || scriptValues.has(obj)) {
      return obj;
    }

    // An argument guard (see guardObjectForHost) that a built-in of host data kept in what it
    // returned stands for a value of the script: that value is what the script gets back.
    if (guardedHostArguments.has(obj)) {
      return guardedHostArguments.get(obj);
    }

    // A guard of a function of the script (see guardScriptFunction) stands for that function.
    if (guardedScriptFunctions.has(obj)) {
      return guardedScriptFunctions.get(obj);
    }

    // Check cache
    var cache = host ? hostProxyCache : proxyCache;
    if (cache.has(obj)) {
      return cache.get(obj);
    }

    // A promise of the script's realm is held without the membrane, like the ones its async functions make. (To
    // wait for one behind it is to read its 'then', and where that is refused nobody has the promise any more)
    if (!host && isScriptPromise(obj)) {
      return obj;
    }

    // However the script came by it: read, answered by a method, or an item of what it goes through
    if (host && typeof obj === 'function' && hostCompilesSource(obj)) {
      return createSecureProxy(refuseCompiling, depth + 1, false);
    }

    // A callable is proxied over an inner-realm shell, never over itself (see
    // realmOwnedCallables): the Proxy target decides the realm the engine attributes to the
    // proxy. The shell is an arrow function, so it has no non-configurable own property and no
    // [[Construct]]; the traps below answer for the real function, obj, which they close over.
    // Every trap therefore reads obj and ignores its target argument.
    var shelled = typeof obj === 'function' && !realmOwnedCallables.has(obj);
    var constructible = shelled && shelledConstructors.has(obj);
    var proxyTarget = !shelled ? obj : (constructible ? newConstructorShell() : newCallableShell());
    // An object of the host is proxied over an object of the inner realm as well, which takes on what
    // the language wants a target to have (see shellTraps in INNER_REALM_GUARD_SOURCE).
    var onShell = host && typeof obj === 'object';
    if (onShell) proxyTarget = __ag_innerMembrane.shell(isList(obj) ? 'array' : 'object');

    // Whether obj is neither the host's nor the script's own: a value of THIS realm (an array a
    // built-in made, a tool result, a promise of this realm, a forwarder), or one whose owner is
    // not known. Decided once, here.
    var owner = host ? OWNER_HOST : ownerOf(obj);
    var foreign = !host && owner !== OWNER_SCRIPT;
    var ofThisRealm = owner === OWNER_REALM;
    if (ofThisRealm && typeof obj === 'object' && !__ag_ArrayIsArray(obj)) {
      guardScriptFunctionsOf(obj);
    }

    // (While the realm is set up there is no accounting yet, and no script)
    if (__ag_realmAccounting !== undefined) {
      try {
        __ag_realmAccounting.hand(${PRICES.proxy});
      } catch (refusal) {
        // (Made safe here: whoever takes this to the script would need a proxy for it, and be refused again)
        throw launderThrown(refusal);
      }
    }

    // What the traps are called on. One that is undefined here behaves as if there were none.
    var kept = {
      __proto__: membraneTraps,
      obj: obj,
      depth: depth,
      host: host,
      shelled: shelled,
      foreign: foreign,
      ofThisRealm: ofThisRealm,
      proxy: undefined,
      // The functions a script read off it, by their name
      methods: undefined,
      preventExtensions: host || shelled ? membraneTraps.preventExtensions : undefined,
      isExtensible: onShell ? membraneTraps.isExtensible : undefined,
      setPrototypeOf: host || shelled || foreign ? membraneTraps.setPrototypeOf : undefined,
      construct: host || constructible ? membraneTraps.construct : undefined
    };

    // The handler the engine calls is an inner-realm object (see INNER_REALM_GUARD_SOURCE);
    // 'kept' above is what its traps call.
    var proxy = __ag_innerMembrane.makeProxy(proxyTarget, kept, onShell);
    kept.proxy = proxy;
    membraneProxies.add(proxy);

    cache.set(obj, proxy);
    // Idempotency: re-wrapping an already-secure proxy must return it unchanged, so an apply
    // result that is itself already a secure proxy is not double-wrapped (which would nest
    // proxies and inflate depth toward the recursion cap).
    cache.set(proxy, proxy);
    return proxy;
  }

  /**
   * Operation rate limit, shared by tool calls and calls into host functions.
   * Sliding one-second window; entries older than two seconds are dropped.
   */
  function rateLimitExceeded(now) {
    // Kept for as long as the longest look-back of a sequence detector (30 seconds for the
    // built-in ones, twice that here), not only for the rate window below: a detector that
    // asks for the last ten seconds has to find them.
    while (nextReplayedCall >= replayedCalls.length && operationHistory.length > 0 && now - operationHistory[0].timestamp > 60000) {
      operationHistory.shift();
    }
    while (globalFunctionCallTimes.length > 0 && now - globalFunctionCallTimes[0] > 2000) {
      globalFunctionCallTimes.shift();
    }
    var recent = 0;
    for (var r = 0; r < operationHistory.length; r++) {
      if (now - operationHistory[r].timestamp < 1000) recent++;
    }
    for (var g = 0; g < globalFunctionCallTimes.length; g++) {
      if (now - globalFunctionCallTimes[g] < 1000) recent++;
    }
    return recent >= validationConfig.maxOperationsPerSecond;
  }

  /** What a detector is shown of the calls so far: while a replay lasts, the history itself keeps older ones too. */
  function recentOperations(now) {
    if (nextReplayedCall >= replayedCalls.length) return operationHistory;
    var first = 0;
    while (first < operationHistory.length && now - operationHistory[first].timestamp > 60000) first++;
    return first === 0 ? operationHistory : operationHistory.slice(first);
  }

  var rateLimitMessage = 'Operation rate limit exceeded (' + validationConfig.maxOperationsPerSecond + ' operations/second)';

  function refuseToolCall(code, toolName, message, pattern) {
    if (hostRefusedCall) hostRefusedCall(code, typeof toolName === 'string' ? toolName : undefined, pattern);
    return createSafeError(message);
  }

  /**
   * Parse the host invoker's JSON envelope into a parent-realm value, or throw its error.
   */
  function decodeGlobalFunctionResult(envelopeJson) {
    if (typeof envelopeJson !== 'string') {
      throw createSafeError('Global function bridge returned an invalid response');
    }
    var envelope;
    try {
      envelope = JSON.parse(envelopeJson);
    } catch (e) {
      throw createSafeError('Global function bridge returned invalid JSON');
    }
    if (!envelope || typeof envelope !== 'object' || envelope.v !== 1) {
      throw createSafeError('Global function bridge returned an invalid response');
    }
    if (envelope.ok === true) {
      return __ag_hasOwnProperty.call(envelope, 'value') ? envelope.value : undefined;
    }
    var failure = envelope.error;
    var message = (failure && typeof failure.message === 'string') ? failure.message : 'Global function call failed';
    var name = (failure && typeof failure.name === 'string') ? failure.name : 'Error';
    throw createSafeError(message, name);
  }

  /**
   * The global-function gate: every call from the sandbox into a host function passed in
   * globals (including functions nested in objects) comes through here.
   */
  function callHostFunction(target, args) {
    if (hostAbortCheck()) {
      throw createSafeError('Execution aborted');
    }
    if (typeof hostInvokeGlobal !== 'function') {
      throw createSafeError('Global function bridge is not available');
    }
    // The host runs the functions that are known to be its own, on copies of the arguments.
    if (!providedByHost.has(target) && ownerOf(target) !== OWNER_HOST) {
      throw createSafeError(${JSON.stringify(NOT_PROVIDED_MESSAGE)}, 'TypeError');
    }

    globalFunctionCallCount++;
    if (globalFunctionCallCount > ${maxGlobalFunctionCalls}) {
      throw createSafeError(${JSON.stringify(globalFunctionLimitMessage(maxGlobalFunctionCalls))});
    }

    var now = Date.now();
    resumeLive(now);
    if (rateLimitExceeded(now)) throw createSafeError(rateLimitMessage);
    globalFunctionCallTimes.push(now);

    // The script's 'this' is never passed: a method read off a host object is a forwarder that
    // already calls it on that object, and a bare host function has no receiver to honor. The
    // host sanitizes the arguments into plain host data before the function sees them.
    var outcome = hostInvokeGlobal(target, undefined, args);
    __ag_deadlineChecks.callbackReturned();
    if (typeof outcome === 'string') {
      return createSecureProxy(decodeGlobalFunctionResult(outcome));
    }

    // A host function that returned a thenable: settle to a sanitized parent-realm value. The
    // host promise is adopted first, so the promise the script receives is one of this realm.
    return createSecureProxy(adoptHostPromise(outcome).then(decodeGlobalFunctionResult).then(function(value) {
      return createSecureProxy(value);
    }));
  }

  /**
   * Validate an operation before forwarding to host
   */
  function validateOperation(operationName, args, replayed) {
    // Rate limiting check with sliding window cleanup
    if (!replayed && rateLimitExceeded(Date.now())) throw refuseToolCall('RATE_LIMIT_EXCEEDED', operationName, rateLimitMessage);

    // Operation name format validation
    if (typeof operationName !== 'string' || !operationName) {
      throw createSafeError('Operation name must be a non-empty string', 'TypeError');
    }

    // Operation name pattern validation (whitelist). Each test starts at the beginning of the
    // name: a global or sticky pattern would otherwise go on from where its last match ended,
    // and decide the same name differently on the next call.
    if (validationConfig.validateOperationNames && typeof allowedOperationPattern !== 'undefined') {
      allowedOperationPattern.lastIndex = 0;
      if (!allowedOperationPattern.test(operationName)) {
        throw refuseToolCall('OPERATION_NOT_ALLOWED', operationName, 'Operation "' + operationName + '" does not match allowed pattern');
      }
    }

    // Operation name pattern validation (blacklist)
    if (typeof blockedOperationPatterns !== 'undefined') {
      for (var i = 0; i < blockedOperationPatterns.length; i++) {
        blockedOperationPatterns[i].lastIndex = 0;
        if (blockedOperationPatterns[i].test(operationName)) {
          throw refuseToolCall('OPERATION_BLOCKED', operationName, 'Operation "' + operationName + '" matches blocked pattern');
        }
      }
    }

    // Suspicious sequence detection. A detector that throws refuses the call, and the refusal
    // names it.
    if (validationConfig.blockSuspiciousSequences && !replayed) {
      var shownHistory = recentOperations(Date.now());
      for (var j = 0; j < suspiciousPatterns.length; j++) {
        var pattern = suspiciousPatterns[j];
        var detected;
        try {
          detected = !!pattern.detect(operationName, args, shownHistory);
        } catch (e) {
          throw refuseToolCall('SUSPICIOUS_SEQUENCE', operationName, 'Suspicious pattern detector failed: ' + pattern.description + ' [' + pattern.id + ']', pattern.id);
        }
        if (detected) {
          throw refuseToolCall('SUSPICIOUS_SEQUENCE', operationName, 'Suspicious pattern detected: ' + pattern.description + ' [' + pattern.id + ']', pattern.id);
        }
      }
    }
  }

  function resumeLive(now) {
    if (nextReplayedCall < replayedCalls.length || replayResumeAtMs === null) return;
    replayShift = now - replayResumeAtMs;
    replayResumeAtMs = null;
  }

  function matchReplayedCall(toolName) {
    resumeLive(Date.now());
    var listed = replayedCalls[nextReplayedCall];
    return listed && listed.callIndex === passedToolCalls && listed.toolName === toolName ? listed : null;
  }

  /**
   * Record a call that passed every check. A refused call gets no entry and leaves the replay where it is; the
   * first live call that passes ends the replay.
   */
  function recordPassedCall(toolName, args, replayed) {
    passedToolCalls++;
    if (replayed) {
      operationHistory.push(replayedEntry(replayed, args));
      return;
    }
    replayResumeAtMs = null;
    nextReplayedCall = replayedCalls.length;
    // (Only the detectors look at names and arguments: the rate needs no more than the times)
    var looksBack = validationConfig.blockSuspiciousSequences;
    operationHistory.push({ operationName: looksBack ? toolName : '', timestamp: Date.now(), argKeys: looksBack ? Object.keys(args) : [] });
  }

  function replayedEntry(listed, args) {
    nextReplayedCall++;
    replayShift = Date.now() - listed.elapsedMs;
    return {
      operationName: listed.toolName,
      argKeys: Object.keys(args),
      get timestamp() { return listed.elapsedMs + replayShift; }
    };
  }

  /**
   * Read a script's callTool options. Only { throwOnError: false } changes behavior.
   */
  function readThrowOnError(options) {
    if (options === undefined || options === null) return true;
    if (typeof options !== 'object') {
      throw createSafeError('callTool options must be an object', 'TypeError');
    }
    return options.throwOnError !== false;
  }

  /**
   * Remember that a safe error reports a failure of the tool itself (see toolFailures).
   */
  function markToolFailure(error, toolName, name, message, code) {
    var info = { name: name, message: message, toolName: toolName };
    if (typeof code === 'string') info.code = code;
    toolFailures.set(error, info);
    return error;
  }

  /**
   * Whether a tool bridge payload is larger than the limit in UTF-8 bytes, as the host counts it.
   * A code unit is 1 to 3 bytes (a surrogate pair is 4), so only lengths in between are counted.
   */
  function exceedsPayloadLimit(str, maxBytes) {
    if (str.length > maxBytes) return true;
    if (str.length * 3 <= maxBytes) return false;
    var bytes = 0;
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) bytes += 1;
      else if (c < 0x800) bytes += 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
        var d = str.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) {
          bytes += 4;
          i++;
        } else {
          bytes += 3;
        }
      } else bytes += 3;
      if (bytes > maxBytes) return true;
    }
    return false;
  }

  /** The deadline check of the script's realm */
  function checkDeadline() {
    __ag_deadlineChecks.builtIn();
  }

  /** Whether a value has the internal slot that a built-in's valueOf reads. */
  function hasSlot(valueOf, value) {
    try {
      __ag_ReflectApply(valueOf, value, []);
      return true;
    } catch (e) {
      return false;
    }
  }

  // The length of a text as JSON.stringify writes it, quotes and escapes included
  function quotedLength(text) {
    var length = 2;
    for (var i = 0; i < text.length; i++) {
      var code = __ag_ReflectApply(__ag_StringCharCodeAt, text, [i]);
      if (code === 34 || code === 92 || code === 8 || code === 9 || code === 10 || code === 12 || code === 13) length += 2;
      else if (code < 32) length += 6;
      else if (code < 0xd800 || code > 0xdfff) length += 1;
      else {
        var next = code <= 0xdbff && i + 1 < text.length ? __ag_ReflectApply(__ag_StringCharCodeAt, text, [i + 1]) : 0;
        if (next >= 0xdc00 && next <= 0xdfff) {
          length += 2;
          i++;
        } else length += 6;
      }
    }
    return length;
  }

  /**
   * The JSON text of a value, given up as soon as it would be longer than limit bytes. A value
   * referenced many times is written as many times, so the text can be far longer than the value
   * is large. What each member adds is counted as JSON.stringify writes it, and the count is a
   * lower bound of its UTF-8 bytes (a code unit is at least one byte, an escape only adds), so a
   * value whose text is within the limit is never given up. The members JSON.stringify visits are
   * counted as well, also those it leaves out (a function, undefined): at most as many as the limit
   * has bytes.
   */
  var TOO_LARGE = {};
  // More members to visit than the limit has bytes: a tool request is refused, a console object is written as text
  var TOO_MANY = {};
  var textWithin = ${TEXT_WITHIN_SOURCE}(__ag_ArrayIsArray, __ag_String, WeakSet, __ag_objectCreate, TOO_LARGE, checkDeadline);
  var utf8Length = ${UTF8_LENGTH_SOURCE}(__ag_StringCharCodeAt);
  function stringifyWithin(value, limit) {
    var bytes = 0;
    var visits = 0;
    var root = true;
    return __ag_JSONStringify(value, function(key, member) {
      if (++visits > limit) throw TOO_MANY;
      if (visits % ${MEMBERS_PER_TICK} === 0) checkDeadline();
      // A String or Number object is written as what it converts to; converted here, the way
      // JSON.stringify converts it and once, so the count is of what is written. (An array is neither)
      if (member !== null && typeof member === 'object' && !__ag_ArrayIsArray(member)) {
        if (hasSlot(__ag_StringValueOf, member)) member = __ag_String(member);
        else if (hasSlot(__ag_NumberValueOf, member)) member = +member;
      }
      var added;
      var kind = typeof member;
      if (kind === 'string') added = member.length + 2;
      else if (kind === 'number') added = member - member === 0 ? ('' + member).length : 4;
      else if (kind === 'boolean') added = member ? 4 : 5;
      else if (kind === 'object' || kind === 'bigint') added = member === null ? 4 : 2;
      else added = 0;
      var keyed = false;
      if (!root) {
        // An element of an array is written, as null if nothing else; a member of an object
        // that is written has its key in front of it.
        if (__ag_ArrayIsArray(this)) added = added || 4;
        else if (added > 0) {
          added += key.length + 3;
          keyed = true;
        }
      }
      // Escapes only add: counted where the text may still fit, so the work stays in proportion to the limit
      if (bytes + added <= limit) {
        if (kind === 'string') added += quotedLength(member) - member.length - 2;
        if (keyed) added += quotedLength(key) - key.length - 2;
      }
      root = false;
      bytes += added;
      if (bytes > limit) throw TOO_LARGE;
      return member;
    });
  }

  /**
   * Inner VM's callTool function
   * Proxies through parent VM with validation
   *
   * options.throwOnError === false: a failing tool resolves to { success: false, error } and a
   * working one to { success: true, data }. Refusals by the enclave (abort, tool-call cap, rate
   * limit, operation-name and suspicious-sequence checks, invalid arguments) still throw.
   */
  function innerCallTool(toolName, args, options) {
    // (The call can take long, as long texts are measured, written and read)
    __ag_deadlineChecks.builtIn(true);
    // Check if aborted
    if (hostAbortCheck()) {
      throw createSafeError('Execution aborted');
    }

    // Count the call before anything is done with it, and check the limit: one that is refused below counts as well
    toolCallCount++;
    if (toolCallCount > ${maxToolCalls}) {
      throw refuseToolCall('MAX_TOOL_CALLS_EXCEEDED', toolName, 'Maximum tool call limit exceeded (${maxToolCalls}). This limit prevents runaway script execution.');
    }

    var throwOnError = readThrowOnError(options);

    // Validate args
    if (typeof args !== 'object' || args === null || Array.isArray(args)) {
      throw createSafeError('Tool arguments must be an object', 'TypeError');
    }

    // Double sanitization (defense in depth). The text is written within the payload limit (see
    // stringifyWithin), so what is done before the request is measured is in proportion to the
    // limit; in direct mode as well, where the request is held to the same limit below.
    var sanitizedArgs;
    try {
      sanitizedArgs = JSON.parse(stringifyWithin(args, toolBridgeMaxPayloadBytes));
    } catch (e) {
      // (Throws again where the time is over)
      checkDeadline();
      if (e === TOO_LARGE || e === TOO_MANY) {
        throw createSafeError('Tool request exceeds maximum size (' + toolBridgeMaxPayloadBytes + ' bytes)');
      }
      throw createSafeError('Tool arguments must be JSON-serializable');
    }

    // Enhanced validation
    var replayed = matchReplayedCall(toolName);
    validateOperation(toolName, sanitizedArgs, replayed !== null);

    // Update host stats
    hostStats.toolCallCount = toolCallCount;

    var requestJson;
    try {
      requestJson = JSON.stringify({ v: 1, tool: toolName, args: sanitizedArgs });
    } catch (e) {
      throw createSafeError('Tool request must be JSON-serializable');
    }

    // Counted in UTF-8 bytes, as the host counts it, so both sides agree on the limit (direct mode too).
    if (requestJson && exceedsPayloadLimit(requestJson, toolBridgeMaxPayloadBytes)) {
      throw createSafeError('Tool request exceeds maximum size (' + toolBridgeMaxPayloadBytes + ' bytes)');
    }

    recordPassedCall(toolName, sanitizedArgs, replayed);

    // Forward to host and wrap the Promise + result in secure proxies
    // This prevents access to Promise.constructor and result object constructors
    var promise;
    if (toolBridgeMode === 'string') {
      // The limits and checks above ran at the call; the host bridge itself is started from a
      // microtask (see deferHostCall). Everything chained from here on, including the promise the
      // script receives, is a promise of this realm.
      promise = deferHostCall(function() {
        return hostCallTool(requestJson);
      }, launderThrown).then(function(responseJson) {
        if (typeof responseJson !== 'string') {
          throw createSafeError('Tool bridge returned non-string response');
        }

        // The host refuses an oversized response as a tool failure; this check only backs it up,
        // and reports the same way so { throwOnError: false } resolves it to a result.
        if (exceedsPayloadLimit(responseJson, toolBridgeMaxPayloadBytes)) {
          var tooLarge = 'Tool response exceeds maximum size (' + toolBridgeMaxPayloadBytes + ' bytes)';
          throw markToolFailure(
            createSafeError(tooLarge, 'RangeError'),
            toolName,
            'RangeError',
            tooLarge,
            'TOOL_BRIDGE_RESPONSE_TOO_LARGE'
          );
        }

        var response;
        try {
          response = JSON.parse(responseJson);
        } catch (e) {
          throw createSafeError('Tool bridge returned invalid JSON');
        }

        if (!response || typeof response !== 'object' || Array.isArray(response)) {
          throw createSafeError('Tool bridge returned invalid response');
        }

        if (response.v !== 1) {
          throw createSafeError('Tool bridge protocol version mismatch');
        }

        if (response.ok === true) {
          if (__ag_hasOwnProperty.call(response, 'value')) {
            return response.value;
          }
          return undefined;
        }

        if (response.ok === false) {
          var err = response.error;
          var msg = (err && typeof err.message === 'string') ? err.message : 'Tool call failed';
          var name = (err && typeof err.name === 'string') ? err.name : 'Error';
          var failure = createSafeError(msg, name);
          if (err && err.toolError === true) {
            markToolFailure(failure, toolName, name, msg, err.code);
          }
          throw failure;
        }

        throw createSafeError('Tool bridge returned invalid response');
      });
    } else {
      // The rejection is mapped here rather than by launderThrown alone, which would drop the
      // code the host uses to mark a failure of the tool itself.
      promise = deferHostCall(function() {
        return hostCallTool(toolName, sanitizedArgs);
      }, function(error) {
        var code;
        var message;
        try {
          code = error && error.code;
          message = error && error.message;
        } catch (e) { /* treated as an unmarked failure */ }
        // A failure of the tool, or a result the host refused, keeps its code.
        if (
          code === 'TOOL_CALL_FAILED' ||
          code === 'TOOL_RESULT_NOT_STORED' ||
          code === 'TOOL_RESULT_TOO_LARGE' ||
          code === 'TOOL_RESULT_TOO_COMPLEX' ||
          code === 'TOOL_BRIDGE_RESPONSE_TOO_LARGE'
        ) {
          var text = typeof message === 'string' ? message : 'Tool call failed';
          return markToolFailure(createSafeError(text), toolName, 'Error', text, code);
        }
        return launderThrown(error);
      });
    }

    // In direct mode the result is the host's own object, not a copy parsed in this realm.
    var hostOwnedResult = toolBridgeMode !== 'string';

    if (!throwOnError) {
      promise = promise.then(function(result) {
        return { success: true, data: createSecureProxy(result, 0, hostOwnedResult) };
      }, function(error) {
        var info = toolFailures.get(error);
        if (info) {
          return { success: false, error: info };
        }
        throw error;
      });
    }

    // Create a secure promise that wraps both the promise object and its result
    // Note: We can't just wrap the promise because Promise.then/catch/finally must work
    // Instead, we chain the promise to wrap the result
    // The object that reports success or failure is made here, whoever owns the data in it.
    return promiseForScript(promise.then(function(result) {
      return createSecureProxy(result, 0, hostOwnedResult && throwOnError);
    }, function(error) {
      throw launderThrown(error);
    }));
  }

  /**
   * The count of the iterations of one for...of loop (see REALM_FOR_OF_SOURCE)
   */
  function startForOf() {
    var iterations = 0;
    return __ag_innerMembrane.wrap(function() {
      if (hostAbortCheck()) {
        throw createSafeError('Execution aborted');
      }
      iterations++;
      hostStats.iterationCount++;
      if (iterations > ${maxIterations}) {
        throw createSafeError('Maximum iteration limit exceeded (${maxIterations}). This limit prevents infinite loops.');
      }
    }, false);
  }

  /**
   * Safe for loop wrapper for inner VM
   */
  function innerFor(init, test, update, body) {
    var iterations = 0;
    init();
    while (test()) {
      if (hostAbortCheck()) {
        throw createSafeError('Execution aborted');
      }
      iterations++;
      hostStats.iterationCount++;
      if (iterations > ${maxIterations}) {
        throw createSafeError('Maximum iteration limit exceeded (${maxIterations}). This limit prevents infinite loops.');
      }
      body();
      update();
    }
  }

  /**
   * Safe while loop wrapper for inner VM
   */
  function innerWhile(test, body) {
    var iterations = 0;
    while (test()) {
      if (hostAbortCheck()) {
        throw createSafeError('Execution aborted');
      }
      iterations++;
      hostStats.iterationCount++;
      if (iterations > ${maxIterations}) {
        throw createSafeError('Maximum iteration limit exceeded (${maxIterations}). This limit prevents infinite loops.');
      }
      body();
    }
  }

  /**
   * Safe do-while loop wrapper for inner VM
   */
  function innerDoWhile(test, body) {
    var iterations = 0;
    do {
      if (hostAbortCheck()) {
        throw createSafeError('Execution aborted');
      }
      iterations++;
      hostStats.iterationCount++;
      if (iterations > ${maxIterations}) {
        throw createSafeError('Maximum iteration limit exceeded (${maxIterations}). This limit prevents infinite loops.');
      }
      body();
    } while (test());
  }

  /**
   * Safe addition/concatenation for inner VM
   * Supports numeric addition, string concatenation, and reference ID handling.
   * Also tracks memory allocation when memoryLimit is set.
   */
  function innerConcat(left, right) {
    // Fast path: both are numbers - do numeric addition (JavaScript + semantics)
    if (typeof left === 'number' && typeof right === 'number') {
      return left + right;
    }

    // Fast path: both are strings
    if (typeof left === 'string' && typeof right === 'string') {
      var leftLen = left.length;
      var rightLen = right.length;

      var leftIsRef = refIdPattern.test(left);
      var rightIsRef = refIdPattern.test(right);

      if (!leftIsRef && !rightIsRef) {
        // Track memory if enabled
        if (memoryLimit > 0) {
          hostMemoryTrack(rightLen * 2); // UTF-16 encoding
        }
        return left + right;
      }

      // References detected - check if composites are allowed
      if (!allowComposites) {
        throw createSafeError(
          'Cannot concatenate reference IDs. Pass references directly to callTool arguments. ' +
          'Composite handles are disabled in the current security configuration.'
        );
      }

      return {
        __type: 'composite',
        __operation: 'concat',
        __parts: [left, right],
        __estimatedSize: 0
      };
    }

    // For mixed types (one string, one non-string), check for references first
    // then use native + for proper ToPrimitive handling
    if (typeof left === 'string' || typeof right === 'string') {
      // Check if the string operand(s) are references BEFORE coercion
      var leftIsRef = typeof left === 'string' && refIdPattern.test(left);
      var rightIsRef = typeof right === 'string' && refIdPattern.test(right);

      if (leftIsRef || rightIsRef) {
        // Reference detected - check if composites are allowed
        if (!allowComposites) {
          throw createSafeError(
            'Cannot concatenate reference IDs. Pass references directly to callTool arguments. ' +
            'Composite handles are disabled in the current security configuration.'
          );
        }

        // Convert both to strings for composite
        var leftStr = String(left);
        var rightStr = String(right);
        return {
          __type: 'composite',
          __operation: 'concat',
          __parts: [leftStr, rightStr],
          __estimatedSize: 0
        };
      }
    }

    // For all other cases (objects, booleans, null, undefined, or strings without refs),
    // use JavaScript's default + behavior which correctly handles ToPrimitive
    var result = left + right;

    // Track if result is a string
    if (typeof result === 'string' && memoryLimit > 0) {
      hostMemoryTrack(result.length * 2);
    }

    return result;
  }

  /**
   * Safe template literal for inner VM
   * Detects reference IDs and handles them according to allowComposites config
   */
  function innerTemplate(quasis) {
    var values = Array.prototype.slice.call(arguments, 1);
    var parts = [];
    var hasReferences = false;

    for (var i = 0; i < quasis.length; i++) {
      parts.push(quasis[i]);
      if (i < values.length) {
        var valueStr = String(values[i]);
        parts.push(valueStr);
        if (refIdPattern.test(valueStr)) {
          hasReferences = true;
        }
      }
    }

    // If no references, just concatenate normally
    if (!hasReferences) {
      return parts.join('');
    }

    // References detected - check if composites are allowed
    if (!allowComposites) {
      throw createSafeError(
        'Cannot concatenate reference IDs in template literals. Pass references directly to callTool arguments. ' +
        'Composite handles are disabled in the current security configuration.'
      );
    }

    // Create a composite handle for lazy resolution at callTool boundary
    return {
      __type: 'composite',
      __operation: 'concat',
      __parts: parts,
      __estimatedSize: 0
    };
  }

  /**
   * Safe parallel execution for inner VM
   */
  async function innerParallel(items, fn) {
    if (!Array.isArray(items)) {
      throw createSafeError('parallel() requires an array', 'TypeError');
    }
    if (typeof fn !== 'function') {
      throw createSafeError('parallel() requires a callback function as second argument', 'TypeError');
    }
    // SECURITY: items may be an attacker Proxy that only passes Array.isArray. Read the length
    // ONCE and build the promise list by index rather than items.map(fn), so a .map trap can
    // neither be handed our callback nor use a stateful length to slip past the 100-item cap.
    var len = items.length;
    if (typeof len !== 'number' || !isFinite(len) || len < 0) len = 0;
    len = Math.floor(len);
    if (len > 100) {
      throw createSafeError('parallel() is limited to 100 items');
    }
    // The callbacks run, and their results are awaited, INSIDE the inner realm (see
    // INNER_REALM_PARALLEL_SOURCE). Promise.all of this realm would hand its own resolving
    // functions to whatever 'then' a callback's result has, and would resolve to an array of
    // this realm: both are raw parent-realm objects in the script's hands.
    return innerParallelRuntime(items, len, fn);
  }

  function parallelForScript(items, fn) {
    // Thrown, not a rejected promise: that would not end the built-in this is called from (see ../realm-checked-built-ins)
    if (hostAbortCheck()) throw createSafeError('Execution aborted');
    return promiseForScript(innerParallel(items, fn));
  }

  /**
   * Rate-limited console for inner VM
   */
  var consoleStats = { totalBytes: 0, callCount: 0 };
  // A limit of 0 is a limit: nothing may be written (it is not "unset").
  var maxConsoleBytes = typeof hostConfig.maxConsoleOutputBytes === 'number' ? hostConfig.maxConsoleOutputBytes : 65536;
  var maxConsoleCalls = typeof hostConfig.maxConsoleCalls === 'number' ? hostConfig.maxConsoleCalls : 100;

  function createSafeConsoleMethod(level) {
    return function() {
      // One console call can follow another with no check in between: rows.forEach(console.log)
      innerContext[${JSON.stringify(REALM_TICK_FN)}]();
      consoleStats.callCount++;
      if (consoleStats.callCount > maxConsoleCalls) {
        throw createSafeError('Console call limit exceeded (max: ' + maxConsoleCalls + '). This limit prevents I/O flood attacks.');
      }
      // The line is measured as it is built: an object is written within the room the limit leaves
      var output = '';
      var outputBytes = 0;
      for (var i = 0; i < arguments.length; i++) {
        var a = arguments[i];
        var text;
        if (a === undefined) text = 'undefined';
        else if (a === null) text = 'null';
        else if (typeof a === 'object') {
          var room = maxConsoleBytes - consoleStats.totalBytes - outputBytes - (i > 0 ? 1 : 0);
          try {
            if (room <= 0) throw TOO_LARGE;
            try {
              text = stringifyWithin(a, room);
              if (text === undefined) text = '';
            } catch (e) {
              if (e === TOO_LARGE) throw e;
              // (Throws again where the time is over)
              checkDeadline();
              // An object JSON cannot write within the room is written as text, within the room too
              text = textWithin(a, room);
            }
          } catch (e) {
            // An object past the room ends the line; the check below then refuses it
            if (e === TOO_LARGE) {
              consoleStats.totalBytes = maxConsoleBytes + 1;
              break;
            }
            throw e;
          }
        } else text = String(a);
        output += (i > 0 ? ' ' : '') + text;
        outputBytes += (i > 0 ? 1 : 0) + utf8Length(text, maxConsoleBytes);
        if (consoleStats.totalBytes + outputBytes > maxConsoleBytes) break;
      }
      consoleStats.totalBytes += outputBytes;
      if (consoleStats.totalBytes > maxConsoleBytes) {
        throw createSafeError('Console output size limit exceeded (max: ' + maxConsoleBytes + ' bytes). This limit prevents I/O flood attacks.');
      }
      __ag_deadlineChecks.consoleCallStarts();
      try {
        // false: the host refused to start its console with the stack nearly full
        if (hostConsoleWrite(level, output) === false) {
          throw createSafeError('Maximum call stack size exceeded', 'RangeError');
        }
      } finally {
        // (Also when the console of the host throws: it has had the thread all the same)
        __ag_deadlineChecks.callbackReturned();
      }
    };
  }

  var innerConsole = {
    log: createSafeConsoleMethod('log'),
    error: createSafeConsoleMethod('error'),
    warn: createSafeConsoleMethod('warn'),
    info: createSafeConsoleMethod('info')
  };

  // With a consoleHandler, the script's console is built inside the inner realm and writes
  // (level, line) strings to the host sink instead of the host console.
  // installHandlerConsole is evaluated before the realm's JSON.stringify is replaced (see below)
  var installHandlerConsole;
  function createHandlerConsole() {
    var installConsole = installHandlerConsole;
    var writeToSink = createSecureProxy(function(level, line) {
      __ag_deadlineChecks.consoleCallStarts();
      hostConsoleSink(level, line);
      __ag_deadlineChecks.callbackReturned();
    });
    return installConsole(writeToSink, maxConsoleCalls, maxConsoleBytes);
  }

  // ============================================================
  // Create Inner VM
  // ============================================================

  // Create completely isolated context
  // codeGeneration.strings=false disables new Function() and eval() from strings
  // This prevents sandbox escape via constructor chain: [][c][c]('malicious code')
  //
  // The sandbox object has NO prototype. The inner realm resolves a bare identifier on this
  // object first, prototype chain included, so with a plain {} the names constructor, toString,
  // valueOf, hasOwnProperty, __lookupGetter__, ... were THIS realm's Object.prototype members:
  // raw parent-realm functions in the script's hands, with no membrane in between.
  var innerContext = vm.createContext(__ag_objectCreate(null), {
    codeGeneration: { strings: false, wasm: false },
    microtaskMode: hostScriptJobs.contextOptions.microtaskMode
  });
  hostScriptJobs.open(innerContext);

  // The inner realm captures no stack traces, at every security level (see ../realm-stack): the
  // first thing that runs there, while its Error is the intrinsic one.
  new vm.Script(${JSON.stringify(STACK_CAPTURE_OFF_SOURCE)}, { filename: 'inner-stack.js' }).runInContext(innerContext);

  // The function that removes globals from the inner realm at the end of setup (see
  // INNER_REALM_SCRUB_SOURCE). Compiled before anything else runs there.
  var __ag_scrubInnerRealm = new vm.Script(${JSON.stringify(INNER_REALM_SCRUB_SOURCE)}, {
    filename: 'inner-scrub.js'
  }).runInContext(innerContext);

  // createSafeReflect of the inner realm (see ../realm-safe-reflect), on its pristine Reflect.
  var __ag_createSafeReflect = new vm.Script(${JSON.stringify(REALM_SAFE_REFLECT_SOURCE)}, {
    filename: 'inner-reflect.js'
  }).runInContext(innerContext);

  // Puts the Proxy a script may have in the place of the realm's (see ../realm-proxy), on its pristine intrinsics.
  var __ag_installProxyGuard = new vm.Script(${JSON.stringify(REALM_PROXY_GUARD_SOURCE)}, {
    filename: 'inner-proxy-guard.js'
  }).runInContext(innerContext);

  // Puts the deadline check into the built-ins (see ../realm-checked-built-ins), later on
  var realmChecks = hostPrepareRealmChecks(innerContext);

  // The inner half of the membrane (see INNER_REALM_GUARD_SOURCE): makes the proxies, and wraps
  // every function of this realm or of the host that inner-realm code is handed directly.
  __ag_innerMembrane = new vm.Script(${JSON.stringify(INNER_REALM_GUARD_SOURCE)}, {
    filename: 'inner-membrane.js'
  }).runInContext(innerContext);

  // Symbol.for refuses the host's own namespace (see INNER_REALM_SYMBOL_REGISTRY_SOURCE).
  new vm.Script(${JSON.stringify(INNER_REALM_SYMBOL_REGISTRY_SOURCE)}, {
    filename: 'inner-symbol-registry.js'
  }).runInContext(innerContext);

  // parallel(): calls the script's callback for every item and awaits the results in the inner
  // realm (see innerParallel).
  var innerParallelRuntime = new vm.Script(${JSON.stringify(INNER_REALM_PARALLEL_SOURCE)}, {
    filename: 'inner-parallel.js'
  }).runInContext(innerContext);

  // Realm allowlist (realmGlobals: 'allowlist'): the global names the inner realm may hold, as a
  // prototype-less lookup table, or null when only the security level's dangerous globals go.
  var __ag_realmAllowed = ${
    hasRealmAllowlist
      ? `(function(names) {
    var allowed = __ag_objectCreate(null);
    for (var i = 0; i < names.length; i++) allowed[names[i]] = true;
    // Custom globals are part of the script's API whoever computed the list.
    if (hostConfig.globals) {
      for (var customKey in hostConfig.globals) {
        if (__ag_hasOwnProperty.call(hostConfig.globals, customKey)) allowed[customKey] = true;
      }
    }
    return allowed;
  })(${JSON.stringify(realmAllowedNames)})`
      : 'null'
  };

  // Inner-realm pieces the membrane needs (see realmOwnedCallables): a factory for the functions
  // that callable proxies use as their target, evaluated in the inner realm so that they belong
  // to it, and that realm's Object.prototype, which identifies the script's own objects.
  var newCallableShell = new vm.Script(
    '(function() { "use strict"; return function() { return () => {}; }; })()',
    { filename: 'inner-callable-shell.js' }
  ).runInContext(innerContext);
  // The same for a constructor: a bound function has [[Construct]] and no 'prototype' of its own.
  var newConstructorShell = new vm.Script(
    '(function() { "use strict"; var bind = Function.prototype.bind; var apply = Reflect.apply; ' +
      'return function() { return apply(bind, function() {}, []); }; })()',
    { filename: 'inner-constructor-shell.js' }
  ).runInContext(innerContext);
  // A promise of that realm, with what settles it (see promiseForScript)
  var newScriptPromise = new vm.Script(
    '(function() { "use strict"; var RealmPromise = Promise; return function() { ' +
      'var own = { __proto__: null, promise: undefined, resolve: undefined, reject: undefined }; ' +
      'own.promise = new RealmPromise(function(resolve, reject) { own.resolve = resolve; own.reject = reject; }); ' +
      'return own; }; })()',
    { filename: 'inner-promise.js' }
  ).runInContext(innerContext);
  var innerObjectPrototype = new vm.Script('Object.prototype', {
    filename: 'inner-object-prototype.js'
  }).runInContext(innerContext);
  var innerPromisePrototype = new vm.Script('Promise.prototype', {
    filename: 'inner-promise-prototype.js'
  }).runInContext(innerContext);

  // The script's cooperative deadline (see ../deadline-guard): the inner realm's __safe_tick, which the
  // transformed script calls at every function entry and loop iteration, and the built-ins as well.
  // vm's timeout ends what passes no check, where the script cannot call the application (see ../script-jobs).
  // What that script evaluates to also ends the checks: called when the script has settled, end()
  // makes whatever the script left behind stop at its next function entry or loop iteration.
  var __ag_deadlineChecks = new vm.Script(${JSON.stringify(realmTickSource(innerTimeout))}, {
    filename: 'inner-deadline.js'
  }).runInContext(innerContext);

  // After the deadline check took the realm's own Date.now: the script's Date and Math.random read the host's
  if (hostClock || hostRandom) {
    var hostReading = function(read, failure) {
      return read && __ag_innerMembrane.wrap(function() {
        var value = read();
        if (typeof value !== 'number') throw createSafeError(hostAbortCheck() ? 'Execution aborted' : failure);
        return value;
      }, false);
    };
    new vm.Script(${JSON.stringify(REALM_CLOCK_SOURCE)}, { filename: 'inner-clock.js' }).runInContext(innerContext)(
      hostReading(hostClock, ${JSON.stringify(CLOCK_FAILED)}),
      hostReading(hostRandom, ${JSON.stringify(RANDOM_FAILED)})
    );
  }

  // STRICT/SECURE: record code-generation attempts (Function/eval) even if user code catches them.
  if (${securityLevel === 'STRICT' || securityLevel === 'SECURE'}) {
    try {
      // The reporter the script's realm sees is a function OF that realm that calls this one.
      // Placing __ag_reportViolation itself on the inner global would put a raw parent-realm
      // function there (its prototype chain is this realm's).
      Object.defineProperty(innerContext, '__ag_reportViolation__', {
        value: new vm.Script(
          '(function (report) { "use strict"; return Object.freeze((kind) => { report(typeof kind === "string" ? kind : ""); }); })',
          { filename: 'inner-report-violation.js' }
        ).runInContext(innerContext)(__ag_innerMembrane.wrap(__ag_reportViolation, false)),
        writable: false,
        configurable: false,
        enumerable: false
      });
      var codeGenPatchScript = new vm.Script(${codeGenViolationDetectorCodeJson});
      codeGenPatchScript.runInContext(innerContext);
    } catch (e) { /* ignore */ }
  }

  // Apply stack trace hardening to INNER VM realm (prevents error.stack leakage to user code).
  if (sanitizeStackTraces) {
    try {
      var stackPatchScript = new vm.Script(${stackTraceHardeningCodeJson});
      stackPatchScript.runInContext(innerContext);
    } catch (e) { /* ignore */ }
  }

  // CRITICAL: Inject memory-safe prototype methods BEFORE sanitization
  // This must happen FIRST because sanitization may remove globals needed for patching.
  // The patch needs the intrinsic Object.getPrototypeOf to access the VM's actual
  // String.prototype and Array.prototype (not the global realm's).
  // Security: Prevents ATK-JSON-03 (Parser Bomb) and similar attacks
  // These checks happen BEFORE allocation, not after
  //
  // SECURITY FIX (Vector 320): Track CUMULATIVE memory usage across all allocations
  // Previously only checked if single allocation exceeded limit, allowing attackers
  // to create many smaller allocations that together exceed the limit.
  // We use __host_memory_track__ to track cumulative memory in the host's MemoryTracker.
  (function() {
    var memoryLimit = hostConfig.memoryLimit || 0;
    if (memoryLimit > 0) {
      // First, inject the host memory tracking callback into innerContext
      // This allows the patched methods to track cumulative memory
      // The patched methods call this from inner-realm code, so it is a function of that realm
      // around the host's (see INNER_REALM_GUARD_SOURCE): called raw, a stack overflow at its
      // entry was a HOST RangeError in the script's catch block.
      Object.defineProperty(innerContext, '__host_memory_track__', {
        value: __ag_innerMembrane.wrap(hostMemoryTrack, false),
        writable: false,
        configurable: true,
        enumerable: false
      });

      // Run the patching code in innerContext
      // Math, String and RangeError are parameters: the patched methods run for as long as the
      // script does and must use the realm's own intrinsics, captured here, not whatever those
      // global names are bound to (or no longer bound to) by then.
      var patchCode = '(function(Math, String, RangeError) {' +
        // Strict mode: an unbound call (const f = [].fill; f(0)) must fail on its undefined "this".
        // In sloppy mode "this" was coerced to the realm's global object, and fill RETURNED it.
        '"use strict";' +
        // The functions of Math, not the object: a script can assign to its members, and a
        // replaced Math.max would decide what a fill is charged.
        'Math = { max: Math.max, min: Math.min, round: Math.round };' +
        'var memoryLimit = ' + memoryLimit + ';' +
        'var trackMemory = __host_memory_track__;' +
        // A size is only usable when it is a positive number. NaN (a missing or non-numeric count,
        // a receiver without a numeric length) must never reach the tracker: added to its running
        // total it turns the total into NaN, and no limit check fires after that.
        'function saneSize(n) { return (typeof n === "number" && n > 0) ? n : 0; }' +
        // Charge what was really allocated when it is more than the estimate (a receiver or an
        // argument that reports one size and then produces another).
        'function chargeActual(result, estimated, label) {' +
        '  var actual = (typeof result === "string") ? result.length * 2 : 0;' +
        '  if (actual > estimated) {' +
        '    if (actual > memoryLimit) {' +
        '      throw new RangeError(label + " would exceed memory limit");' +
        '    }' +
        '    trackMemory(actual - estimated);' +
        '  }' +
        '  return result;' +
        '}' +
        // Get the ACTUAL prototype used by literals in this realm
        'var stringProto = Object.getPrototypeOf("");' +
        'var arrayProto = Object.getPrototypeOf([]);' +
        // Patch string repeat
        'var originalRepeat = stringProto.repeat;' +
        'stringProto.repeat = function(count) {' +
        '  var estimatedSize = saneSize(this.length * saneSize(+count) * 2);' +
        '  if (estimatedSize > memoryLimit) {' +
        '    throw new RangeError("String.repeat would exceed memory limit: " +' +
        '      Math.round(estimatedSize / 1024 / 1024) + "MB > " +' +
        '      Math.round(memoryLimit / 1024 / 1024) + "MB");' +
        '  }' +
        '  trackMemory(estimatedSize);' +
        '  return chargeActual(originalRepeat.call(this, count), estimatedSize, "String.repeat");' +
        '};' +
        // Patch array join
        'var originalJoin = arrayProto.join;' +
        'arrayProto.join = function(separator) {' +
        '  var sep = separator === undefined ? "," : String(separator);' +
        '  var estimatedSize = 0;' +
        '  for (var i = 0; i < this.length; i++) {' +
        '    var item = this[i];' +
        '    estimatedSize += (item === null || item === undefined) ? 0 : String(item).length;' +
        '    if (i > 0) estimatedSize += sep.length;' +
        '  }' +
        '  estimatedSize = saneSize(estimatedSize * 2);' +
        '  if (estimatedSize > memoryLimit) {' +
        '    throw new RangeError("Array.join would exceed memory limit: " +' +
        '      Math.round(estimatedSize / 1024 / 1024) + "MB > " +' +
        '      Math.round(memoryLimit / 1024 / 1024) + "MB");' +
        '  }' +
        '  trackMemory(estimatedSize);' +
        '  return chargeActual(originalJoin.call(this, separator), estimatedSize, "Array.join");' +
        '};' +
        // Patch string padStart/padEnd
        'var originalPadStart = stringProto.padStart;' +
        'var originalPadEnd = stringProto.padEnd;' +
        'stringProto.padStart = function(targetLength, padString) {' +
        '  var estimatedSize = saneSize(Math.max(saneSize(this.length), saneSize(+targetLength)) * 2);' +
        '  if (estimatedSize > memoryLimit) {' +
        '    throw new RangeError("String.padStart would exceed memory limit");' +
        '  }' +
        '  trackMemory(estimatedSize);' +
        '  return chargeActual(originalPadStart.call(this, targetLength, padString), estimatedSize, "String.padStart");' +
        '};' +
        'stringProto.padEnd = function(targetLength, padString) {' +
        '  var estimatedSize = saneSize(Math.max(saneSize(this.length), saneSize(+targetLength)) * 2);' +
        '  if (estimatedSize > memoryLimit) {' +
        '    throw new RangeError("String.padEnd would exceed memory limit");' +
        '  }' +
        '  trackMemory(estimatedSize);' +
        '  return chargeActual(originalPadEnd.call(this, targetLength, padString), estimatedSize, "String.padEnd");' +
        '};' +
        // Array.prototype.fill is accounted for with the other array operations (see
        // ../realm-memory), where its range is worked out by the built-in's own rules.
        '})(Math, String, RangeError);';
      var patchScript = new vm.Script(patchCode);
      patchScript.runInContext(innerContext);
    }
  })();

  // The handler console formats with the built-in JSON.stringify, on its own output limit, as in the single VM
  if (hostConsoleSink) {
    installHandlerConsole = new vm.Script(${JSON.stringify(CONSOLE_FACTORY_SOURCE)}, {
      filename: 'inner-console.js'
    }).runInContext(innerContext);
  }

  // JSON.stringify writes its text within the memory budget (see ../realm-json)
  if (hostIsBoxedPrimitive !== null) {
    Object.defineProperty(innerContext, '__host_is_boxed__', {
      value: __ag_innerMembrane.wrap(hostIsBoxedPrimitive, false),
      writable: false,
      configurable: true,
      enumerable: false
    });
  }
  new vm.Script(${JSON.stringify(realmJsonSource(memoryLimit))}, {
    filename: 'inner-json.js'
  }).runInContext(innerContext);
  try { delete innerContext['__host_is_boxed__']; } catch (e) { /* ignore */ }

  // Before the accounting, which works with what these leave in the realm
  var definedBefore = __ag_ReflectOwnKeys(innerContext);
  realmChecks.intoLists(__ag_deadlineChecks.builtIn);
  // The constructors that got a stand-in by that. They have become properties of this object, but are none that the
  // runtime gives the script (see generateSanitizeContextCode)
  var replacedBuiltIns = __ag_objectCreate(null);
  __ag_ReflectOwnKeys(innerContext).forEach(function(name) {
    if (definedBefore.indexOf(name) < 0) replacedBuiltIns[name] = innerContext[name];
  });

  // Arrays that grow are accounted for like strings that grow (see ../realm-memory), and the
  // helpers the transformed code calls around an array literal with spreads are defined. Always:
  // without a memory limit the helpers count nothing.
  // The accounting goes to the host, which charges what it still holds back once the script is over
  var __ag_realmAccounting = new vm.Script(${JSON.stringify(realmArrayAccountingSource(memoryLimit, setsArrayConstructor))}, {
    filename: 'inner-array-accounting.js'
  }).runInContext(innerContext);
  realmChecks.afterAccounting();
  if (hostReceiveRealmAccounting !== null) hostReceiveRealmAccounting(__ag_realmAccounting, __ag_deadlineChecks.payNoted);
  __ag_deadlineChecks.payTo(__ag_realmAccounting.hand);

  noteListIterators(new vm.Script('[]').runInContext(innerContext));

  var innerForOf = new vm.Script(${JSON.stringify(REALM_FOR_OF_SOURCE)}, {
    filename: 'inner-for-of.js'
  }).runInContext(innerContext)(__ag_innerMembrane.wrap(startForOf, false), __ag_realmAccounting.oneByOne);

  var innerCollections = new vm.Script(${JSON.stringify(realmSafeGlobalsSource(memoryLimit))}, {
    filename: 'inner-safe-globals.js'
  }).runInContext(innerContext);

  // ============================================================
  // PHASE 2 HARDENING: CVE-2023-29017 Stack Overflow Escape Defense
  // ============================================================
  //
  // CRITICAL: Hardening MUST run BEFORE prototypes are frozen!
  // Otherwise Object.defineProperty calls will silently fail on frozen prototypes.
  //
  // Defense-in-depth against prototype chain escape via stack overflow errors:
  // 1. __proto__ shadowing to block prototype chain traversal
  // 2. Legacy method blocking (__lookupGetter__, etc.)
  // 3. Error constructor wrapping to secure V8-generated errors
  // 4. Then freeze all prototypes to lock in hardening

  // HARDENING 1: Shadow __proto__ on PARENT VM error prototypes with null
  // This prevents e["__proto__"]["__proto__"] traversal attacks by making
  // __proto__ return null instead of the actual prototype chain.
  // MUST run before freeze!
  (function() {
    var errorProtos = [
      Error.prototype,
      TypeError.prototype,
      RangeError.prototype,
      SyntaxError.prototype,
      ReferenceError.prototype,
      URIError.prototype,
      EvalError.prototype
    ];
    for (var i = 0; i < errorProtos.length; i++) {
      // Shadow __proto__ with a null-returning getter
      // This blocks: error["__proto__"]["__proto__"]["__proto__"] attacks
      Object.defineProperty(errorProtos[i], '__proto__', {
        get: function() { return null; },
        set: function() { /* silently ignore */ },
        configurable: false,
        enumerable: false
      });
    }
  })();

  // HARDENING 2: Shadow __proto__ in INNER VM error prototypes
  // MUST run before freeze!
  (function() {
    var shadowProtoCode =
      '(function() {' +
      '  var errorProtos = [' +
      '    Error.prototype,' +
      '    TypeError.prototype,' +
      '    RangeError.prototype,' +
      '    SyntaxError.prototype,' +
      '    ReferenceError.prototype,' +
      '    URIError.prototype,' +
      '    EvalError.prototype' +
      '  ];' +
      '  for (var i = 0; i < errorProtos.length; i++) {' +
      '    Object.defineProperty(errorProtos[i], "__proto__", {' +
      '      get: function() { return null; },' +
      '      set: function() {},' +
      '      configurable: false,' +
      '      enumerable: false' +
      '    });' +
      '  }' +
      '})();';
    var shadowScript = new vm.Script(shadowProtoCode);
    shadowScript.runInContext(innerContext);
  })();

  // HARDENING 3: Block legacy prototype manipulation methods in PARENT VM
  // These deprecated methods (__lookupGetter__, __lookupSetter__, __defineGetter__, __defineSetter__)
  // can be used to bypass frozen prototype protections.
  // MUST run before freeze!
  (function() {
    var legacyMethods = ['__lookupGetter__', '__lookupSetter__', '__defineGetter__', '__defineSetter__'];
    for (var i = 0; i < legacyMethods.length; i++) {
      Object.defineProperty(Object.prototype, legacyMethods[i], {
        value: function() { return undefined; },
        writable: false,
        configurable: false,
        enumerable: false
      });
    }
  })();

  // The deadline check in the built-ins (see ../realm-checked-built-ins): before the freeze as well
  realmChecks.intoBuiltIns(__ag_deadlineChecks.builtIn, innerCollections, __ag_realmAccounting);

  // HARDENING 4: Block legacy prototype methods in INNER VM
  // MUST run before freeze!
  (function() {
    var blockLegacyCode =
      '(function() {' +
      '  var methods = ["__lookupGetter__", "__lookupSetter__", "__defineGetter__", "__defineSetter__"];' +
      '  for (var i = 0; i < methods.length; i++) {' +
      '    Object.defineProperty(Object.prototype, methods[i], {' +
      '      value: function() { return undefined; },' +
      '      writable: false,' +
      '      configurable: false,' +
      '      enumerable: false' +
      '    });' +
      '  }' +
      '})();';
    var blockScript = new vm.Script(blockLegacyCode);
    blockScript.runInContext(innerContext);
  })();

  // ============================================================
  // PROTOTYPE FREEZING: Lock in hardening by freezing all prototypes
  // ============================================================
  //
  // We freeze prototypes in TWO places:
  // 1. PARENT VM prototypes - because SafeObject.prototype = Object.prototype uses parent's prototype
  //    and user code accessing Object.prototype gets SafeObject.prototype
  // 2. INNER VM prototypes - for string/array literals which use intrinsic prototypes
  //
  // This provides defense-in-depth against prototype pollution attacks.

  // Freeze PARENT VM prototypes (used by SafeObject and other safe globals)
  Object.freeze(Object.prototype);
  Object.freeze(Array.prototype);
  Object.freeze(Function.prototype);
  Object.freeze(String.prototype);
  Object.freeze(Number.prototype);
  Object.freeze(Boolean.prototype);
  Object.freeze(Date.prototype);
  Object.freeze(Error.prototype);
  Object.freeze(TypeError.prototype);
  Object.freeze(RangeError.prototype);
  Object.freeze(SyntaxError.prototype);
  Object.freeze(ReferenceError.prototype);
  Object.freeze(URIError.prototype);
  Object.freeze(EvalError.prototype);
  Object.freeze(Promise.prototype);
  // The membrane keeps its state in Set, WeakSet and WeakMap instances and calls their methods
  // through these prototypes on every trap.
  Object.freeze(Set.prototype);
  Object.freeze(Map.prototype);
  Object.freeze(WeakSet.prototype);
  Object.freeze(WeakMap.prototype);

  // Freeze INNER VM prototypes (used by literals like '', [], etc.), the same list as the single VM
  var freezeInnerPrototypes = new vm.Script(${JSON.stringify(REALM_PROTOTYPE_FREEZER_SOURCE)}, {
    filename: 'inner-freeze-prototypes.js'
  }).runInContext(innerContext);
  freezeInnerPrototypes();

  // HARDENING 5: Wrap error constructors to freeze instances
  // V8-generated errors (like stack overflow RangeError) are created internally,
  // not via the constructor. But wrapping provides defense-in-depth for any
  // errors that ARE created via constructors.
  // NOTE: This can run after freeze because it replaces global constructors, not prototype properties
  (function() {
    var wrapErrorCode =
      '(function() {' +
      '  var origError = Error;' +
      '  var origTypeError = TypeError;' +
      '  var origRangeError = RangeError;' +
      '  var origSyntaxError = SyntaxError;' +
      '  var origReferenceError = ReferenceError;' +
      '  var origEvalError = EvalError;' +
      '  var origURIError = URIError;' +
      '  function wrapErrorCtor(OrigCtor, name) {' +
      '    var WrappedCtor = function(msg) {' +
      '      var err;' +
      '      if (new.target) {' +
      '        err = new OrigCtor(msg);' +
      '      } else {' +
      '        err = OrigCtor(msg);' +
      '      }' +
      '      try { Object.freeze(err); } catch (e) {}' +
      '      return err;' +
      '    };' +
      '    WrappedCtor.prototype = OrigCtor.prototype;' +
      '    try { Object.setPrototypeOf(WrappedCtor, OrigCtor); } catch (e) {}' +
      '    try { Object.freeze(WrappedCtor); } catch (e) {}' +
      '    return WrappedCtor;' +
      '  }' +
      '  try { Error = wrapErrorCtor(origError, "Error"); } catch (e) {}' +
      '  try { TypeError = wrapErrorCtor(origTypeError, "TypeError"); } catch (e) {}' +
      '  try { RangeError = wrapErrorCtor(origRangeError, "RangeError"); } catch (e) {}' +
      '  try { SyntaxError = wrapErrorCtor(origSyntaxError, "SyntaxError"); } catch (e) {}' +
      '  try { ReferenceError = wrapErrorCtor(origReferenceError, "ReferenceError"); } catch (e) {}' +
      '  try { EvalError = wrapErrorCtor(origEvalError, "EvalError"); } catch (e) {}' +
      '  try { URIError = wrapErrorCtor(origURIError, "URIError"); } catch (e) {}' +
      '})();';
    try {
      var wrapScript = new vm.Script(wrapErrorCode);
      wrapScript.runInContext(innerContext);
    } catch (e) { /* ignore */ }
  })();

  // NOTE: HARDENING 6 and 7 (Object.getPrototypeOf / Reflect.getPrototypeOf wrappers)
  // were removed as they break legitimate internal functionality like __safe_template.
  // The existing defenses (prototype freezing, __proto__ shadowing, error constructor
  // wrapping, codeGeneration.strings=false) provide sufficient protection against
  // the CVE-2023-29017 attack pattern.

  // Inject safe runtime functions (non-writable, non-configurable)
  // Wrap with secure proxy to block dangerous property access
  var safeRuntime = {
    __safe_callTool: createSecureProxy(innerCallTool),
    __safe_forOf: innerForOf,
    __safe_for: createSecureProxy(innerFor),
    __safe_while: createSecureProxy(innerWhile),
    __safe_doWhile: createSecureProxy(innerDoWhile),
    __safe_parallel: createSecureProxy(parallelForScript),
    __safe_console: hostConsoleSink ? createHandlerConsole() : createSecureProxy(innerConsole),
    callTool: createSecureProxy(innerCallTool),
    parallel: createSecureProxy(parallelForScript),
    // Loop transformation runtime support
    __maxIterations: ${maxIterations}
  };

  // SECURITY FIX (Vector 640): Use enumerable: false to prevent valueOf context-hijack
  // Attack uses arrow functions in valueOf hooks where "this" refers to global scope.
  // Object.values(this) would enumerate all enumerable properties including internal
  // functions, leaking their source code. Non-enumerable prevents this information leak.
  for (var key in safeRuntime) {
    if (safeRuntime.hasOwnProperty(key)) {
      Object.defineProperty(innerContext, key, {
        value: safeRuntime[key],
        writable: false,
        configurable: false,
        enumerable: false
      });
    }
  }

  // Define __safe_concat and __safe_template in the INNER realm to avoid cross-realm stacks.
  // (See innerRealmSafeConcatAndTemplateCode for rationale.)
  try {
    var innerRuntimeScript = new vm.Script(${innerRealmSafeConcatAndTemplateCodeJson}, { filename: 'inner-runtime.js' });
    innerRuntimeScript.runInContext(innerContext);
  } catch (e) { /* ignore */ }

  // Tool namespaces (mail.list(args)): built INSIDE the inner realm by a factory evaluated there
  // (before Object/JSON are replaced by the safe globals below), so each namespace is a frozen,
  // null-prototype inner-realm object whose methods call the gated callTool. A namespace call is
  // therefore an ordinary tool call: counted, rate-limited, pattern-checked and sanitized.
  var toolNamespaceNames = ${JSON.stringify(toolNamespaces.map((ns) => ns.name))};
  if (toolNamespaceNames.length > 0) {
    var installToolNamespaces = new vm.Script(${JSON.stringify(TOOL_NAMESPACE_FACTORY_SOURCE)}, {
      filename: 'inner-tool-namespaces.js'
    }).runInContext(innerContext);
    var builtToolNamespaces = installToolNamespaces(safeRuntime.__safe_callTool, ${JSON.stringify(
      JSON.stringify(toolNamespaces),
    )});
    for (var tn = 0; tn < toolNamespaceNames.length; tn++) {
      var toolNamespaceName = toolNamespaceNames[tn];
      var toolNamespace = builtToolNamespaces[toolNamespaceName];
      __ag_defineProperty(innerContext, toolNamespaceName, {
        value: toolNamespace,
        writable: false,
        configurable: false,
        enumerable: false
      });
      // (A function of the runtime keeps its name: the script reads the namespace under its plain one)
      if (__ag_getOwnPropertyDescriptor(innerContext, '__safe_' + toolNamespaceName)) continue;
      __ag_defineProperty(innerContext, '__safe_' + toolNamespaceName, {
        value: toolNamespace,
        writable: false,
        configurable: false,
        enumerable: false
      });
    }
  }

  // Runtime half of "AgentScript has no regular expressions": with a realm allowlist that does
  // not name RegExp, nothing in the inner realm can run one (see INNER_REALM_REGEX_BACKSTOP_SOURCE).
  // After inner-runtime.js, whose one trusted pattern has kept its own matcher. Not optional:
  // a failure here aborts the execution.
  if (__ag_realmAllowed && __ag_realmAllowed.RegExp !== true) {
    new vm.Script(${JSON.stringify(INNER_REALM_REGEX_BACKSTOP_SOURCE)}, {
      filename: 'inner-regex-backstop.js'
    }).runInContext(innerContext);
  }

  // Defense-in-depth: Remove host callback from inner sandbox after all scripts have captured it
  try { delete innerContext['__host_memory_track__']; } catch (e) { /* ignore */ }

  // Every script of the runtime in the inner realm has taken the Proxy it uses. From here on the name
  // stands for the one a script may have, where the level leaves it one (see ../realm-proxy). Not
  // optional: a failure aborts the execution.
  __ag_installProxyGuard();

  // Create a safe Object that blocks dangerous STATIC methods
  // Prevents ATK-DATA-02 (Serialization Hijack via defineProperty)
  // Note: __defineGetter__ etc. are on Object.prototype (instance methods), not static
  var DANGEROUS_OBJECT_STATIC_METHODS = [
    'defineProperty',
    'defineProperties',
    'setPrototypeOf',
    'getOwnPropertyDescriptor',
    'getOwnPropertyDescriptors'
  ];

  // The objects that stand for a text, as the script holds them
  const textObjects = new WeakSet();

  var SafeObject = function(value) {
    if (value === null || value === undefined) return {};
    // The object of a primitive is one of the inner realm, whose methods count what they make
    var object = innerIntrinsics.Object(value);
    if (typeof value !== 'object' && typeof value !== 'function') scriptValues.add(object);
    if (typeof value === 'string') textObjects.add(object);
    return createSecureProxy(object, 0, false);
  };

  // Copy safe static methods
  var safeObjectMethods = [
    'keys', 'values', 'entries', 'fromEntries', 'assign', 'is', 'hasOwn',
    'freeze', 'isFrozen', 'seal', 'isSealed', 'preventExtensions', 'isExtensible',
    'getOwnPropertyNames', 'getOwnPropertySymbols', 'getPrototypeOf'
  ];
  for (var i = 0; i < safeObjectMethods.length; i++) {
    var m = safeObjectMethods[i];
    if (m in Object) SafeObject[m] = Object[m];
  }

  // The lists of a text have an item for each character, counted like the ones Array.from makes of it.
  // What is made goes into the second memory total, like what the same methods make in the inner realm.
  ['keys', 'values', 'entries', 'getOwnPropertyNames'].forEach(function(name) {
    var list = Object[name];
    var names = name === 'keys' || name === 'getOwnPropertyNames';
    SafeObject[name] = { [name](value) {
      var pairs = name === 'entries' ? __ag_realmAccounting.checkEntries(value) : undefined;
      if (pairs === undefined && (typeof value === 'string' || textObjects.has(value) ||
          (value !== null && typeof value === 'object' && hostIsBoxedPrimitive !== null && hostIsBoxedPrimitive(value)))) {
        // (The names of a text include its length)
        __ag_realmAccounting.makes(value.length + (name === 'getOwnPropertyNames' ? 1 : 0), 'Object.' + name);
      }
      var made = pairs === undefined ? list(value) : pairs;
      if (names) return __ag_realmAccounting.nameList(made);
      __ag_realmAccounting.hand(${PRICES.list} + made.length * (name === 'entries' ? ${PRICES.pair} : 8));
      return made;
    } }[name];
  });
  // Where the script runs without a watchdog, what goes through an iterator makes the deadline check at each step
  const checkedSteps = innerContext[${JSON.stringify(REALM_STEPS_FN)}];
  SafeObject.fromEntries = { fromEntries(items) {
    var made = Object.fromEntries(checkedSteps === undefined ? items : checkedSteps(items));
    if (!(memoryLimit > 0)) return made;
    var bytes = ${PRICES.object};
    __ag_ReflectOwnKeys(made).forEach(function(key) {
      // (A long name can be the text of a BigInt)
      bytes += ${PRICES.newMember} + (typeof key === 'string' && key.length > 100 ? key.length * 2 : 0);
    });
    __ag_realmAccounting.hand(bytes);
    return made;
  } }.fromEntries;

  // Safe Object.create without property descriptors
  SafeObject.create = function(proto, props) {
    if (props !== undefined) {
      throw createSafeError('Object.create with property descriptors is not allowed (security restriction)');
    }
    // See scriptValues: what the script holds without the membrane is its own. (A proto that is no
    // object is refused below.)
    var own = proto !== null && (typeof proto === 'object' || typeof proto === 'function') && !membraneProxies.has(proto);
    var created = own ? innerIntrinsics.objectCreate(proto) : Object.create(proto);
    (own ? scriptValues : realmValues).add(created);
    return created;
  };

  SafeObject.prototype = Object.prototype;
  if (checkedSteps !== undefined) {
    // And so does each of these when it is called. The ones of the inner realm have the check (see ../realm-checked-built-ins)
    safeObjectMethods.concat('create').forEach(function(name) {
      const method = SafeObject[name];
      if (typeof method !== 'function') return;
      SafeObject[name] = { [name]() {
        __ag_deadlineChecks.builtIn();
        return __ag_ReflectApply(method, undefined, arguments);
      } }[name];
      Object.defineProperty(SafeObject[name], 'length', { value: method.length, configurable: true });
    });
  }

  // Block dangerous methods with helpful errors
  for (var i = 0; i < DANGEROUS_OBJECT_STATIC_METHODS.length; i++) {
    (function(method) {
      SafeObject[method] = function() {
        throw createSafeError('Object.' + method + ' is not allowed (security restriction: prevents property manipulation attacks)');
      };
    })(DANGEROUS_OBJECT_STATIC_METHODS[i]);
  }

  // Get INNER context's intrinsic constructors
  // CRITICAL: We must use the inner context's Array/String/etc constructors
  // so that objects created with new Array() use the patched prototypes.
  // Using parent VM constructors would bypass our memory-safe prototype patches.
  var innerIntrinsics = (function() {
    var getIntrinsicsCode =
      '({ ' +
      '  Array: Array, ' +
      '  Object: Object, ' +
      '  objectAssign: Object.assign, ' +
      '  objectCreate: Object.create, ' +
      '  String: String, ' +
      '  Number: Number, ' +
      '  Boolean: Boolean, ' +
      '  Date: Date, ' +
      '  RegExp: RegExp, ' +
      '  Error: Error, ' +
      '  TypeError: TypeError, ' +
      '  RangeError: RangeError, ' +
      '  Promise: Promise, ' +
      '  Math: Math, ' +
      '  JSON: JSON, ' +
      '  isNaN: isNaN, ' +
      '  isFinite: isFinite, ' +
      '  parseInt: parseInt, ' +
      '  parseFloat: parseFloat, ' +
      '  encodeURI: encodeURI, ' +
      '  decodeURI: decodeURI, ' +
      '  encodeURIComponent: encodeURIComponent, ' +
      '  decodeURIComponent: decodeURIComponent ' +
      '})';
    var script = new vm.Script(getIntrinsicsCode);
    return script.runInContext(innerContext);
  })();
  // The one that counts the text of a BigInt: the inner realm gets it under this name only once a script reads a member
  // of a pattern by name, which is too late for the proxies below.
  if (__ag_realmAccounting.patterns !== undefined) innerIntrinsics.RegExp = __ag_realmAccounting.patterns;

  // Object.assign is the inner realm's: where memory is accounted for, that one keeps an array
  // within what the limit holds (see ../realm-memory); this realm's own would write to an
  // array of the script unseen.
  if (typeof innerIntrinsics.objectAssign === 'function') {
    SafeObject.assign = innerIntrinsics.objectAssign;
  }

  // The constructors the script uses with new and instanceof. They are proxied directly (see
  // realmOwnedCallables): each belongs to the inner realm, which cannot generate code from strings.
  [
    innerIntrinsics.Array, innerIntrinsics.String, innerIntrinsics.Number, innerIntrinsics.Boolean,
    innerIntrinsics.Date, innerIntrinsics.RegExp, innerIntrinsics.Error, innerIntrinsics.TypeError,
    innerIntrinsics.RangeError, innerIntrinsics.Promise
  ].forEach(function(constructor) {
    realmOwnedCallables.add(constructor);
  });
  // SafeObject is a function of this realm: its proxy stands on a constructor shell of the inner realm.
  shelledConstructors.add(SafeObject);

  // Add safe standard globals wrapped with secure proxy
  // Use inner context intrinsics for constructors to ensure patched prototypes are used
  var safeGlobals = {
    Math: createSecureProxy(innerIntrinsics.Math),
    JSON: createSecureProxy(innerIntrinsics.JSON),
    Array: createSecureProxy(innerIntrinsics.Array),
    Object: createSecureProxy(SafeObject),
    String: createSecureProxy(innerIntrinsics.String),
    Number: createSecureProxy(innerIntrinsics.Number),
    Date: createSecureProxy(innerIntrinsics.Date),
    Boolean: createSecureProxy(innerIntrinsics.Boolean),
    RegExp: createSecureProxy(innerIntrinsics.RegExp),
    Error: createSecureProxy(innerIntrinsics.Error),
    TypeError: createSecureProxy(innerIntrinsics.TypeError),
    RangeError: createSecureProxy(innerIntrinsics.RangeError),
    Promise: createSecureProxy(innerIntrinsics.Promise),
    undefined: undefined,
    NaN: NaN,
    Infinity: Infinity,
    // The inner realm's own functions, not this realm's: a function of this realm placed on the
    // inner global would be a raw parent-realm reference in the script's hands.
    isNaN: innerIntrinsics.isNaN,
    isFinite: innerIntrinsics.isFinite,
    parseInt: innerIntrinsics.parseInt,
    parseFloat: innerIntrinsics.parseFloat,
    encodeURI: innerIntrinsics.encodeURI,
    decodeURI: innerIntrinsics.decodeURI,
    encodeURIComponent: innerIntrinsics.encodeURIComponent,
    decodeURIComponent: innerIntrinsics.decodeURIComponent
  };
  if (${setsArrayConstructor && memoryLimit > 0}) scriptArray = safeGlobals.Array;

  // SECURITY FIX (Vector 640): Use enumerable: false for defense-in-depth
  // While standard globals (Math, JSON, etc.) are less sensitive than internal functions,
  // making them non-enumerable prevents Object.values(this) from revealing sandbox structure.
  // Skip globals that the user is providing their own version of
  for (var gKey in safeGlobals) {
    if (safeGlobals.hasOwnProperty(gKey)) {
      // If user provides this global, skip so their version takes precedence
      if (hostConfig.globals && __ag_hasOwnProperty.call(hostConfig.globals, gKey)) {
        continue;
      }
      // With a realm allowlist, a standard global the script may not name is not defined at all
      // (Promise, RegExp and Boolean under the AgentScript lists).
      if (__ag_realmAllowed && __ag_realmAllowed[gKey] !== true) {
        continue;
      }
      Object.defineProperty(innerContext, gKey, {
        value: safeGlobals[gKey],
        writable: false,
        configurable: false,
        enumerable: false
      });
    }
  }

  // Add user-provided globals if any (also wrapped with secure proxy and non-writable)
  // SECURITY: Use enumerable: false to prevent Object.assign({}, this) from copying globals
  // This blocks Vector 380 (Bridge-Serialized State Reflection) attack
  // Custom globals are HOST-realm values, so they are wrapped in host mode: the whole
  // subtree reachable through them (including whatever their calls return) refuses to hand
  // back a raw reference, even for descriptor shapes where a realm-owned object may.
  if (hostConfig.globals) {
    for (var uKey in hostConfig.globals) {
      // (Not as a method of the object: custom globals may have no prototype, as the ones a
      // worker receives do, or an own property of that name.)
      if (__ag_hasOwnProperty.call(hostConfig.globals, uKey)) {
        var providedGlobal = hostConfig.globals[uKey];
        if (providedGlobal !== null && (typeof providedGlobal === 'object' || typeof providedGlobal === 'function')) {
          providedByHost.add(providedGlobal);
        }
        var wrappedGlobal = createSecureProxy(providedGlobal, 0, true);
        Object.defineProperty(innerContext, uKey, {
          value: wrappedGlobal,
          writable: false,
          configurable: false,
          enumerable: false
        });
        // Also with the prefix of the runtime, unless a function of the runtime has that name
        if (__ag_getOwnPropertyDescriptor(innerContext, '__safe_' + uKey)) continue;
        Object.defineProperty(innerContext, '__safe_' + uKey, {
          value: wrappedGlobal,
          writable: false,
          configurable: false,
          enumerable: false
        });
      }
    }
  }

  // ============================================================
  // Execute User Code
  // ============================================================

  // HARDENING 4: Runtime prototype verification before user code execution
  // Verifies that critical prototypes are still frozen. If any have been
  // unfrozen (which shouldn't be possible but defense-in-depth), abort.
  (function() {
    var criticalPrototypes = [
      { name: 'Object.prototype', proto: Object.prototype },
      { name: 'Array.prototype', proto: Array.prototype },
      { name: 'Function.prototype', proto: Function.prototype },
      { name: 'Error.prototype', proto: Error.prototype },
      { name: 'RangeError.prototype', proto: RangeError.prototype }
    ];
    for (var i = 0; i < criticalPrototypes.length; i++) {
      var item = criticalPrototypes[i];
      if (!Object.isFrozen(item.proto)) {
        throw new Error('SECURITY VIOLATION: ' + item.name + ' is not frozen. Aborting execution.');
      }
    }
  })();

  // HARDENING 5: Runtime verification in INNER VM
  (function() {
    var verifyCode =
      '(function() {' +
      '  var protos = [Object.prototype, Array.prototype, Error.prototype, RangeError.prototype];' +
      '  for (var i = 0; i < protos.length; i++) {' +
      '    if (!Object.isFrozen(protos[i])) {' +
      '      throw new Error("SECURITY VIOLATION: Inner VM prototype not frozen");' +
      '    }' +
      '  }' +
      '})();';
    try {
      var verifyScript = new vm.Script(verifyCode);
      verifyScript.runInContext(innerContext);
    } catch (e) {
      if (e.message && e.message.indexOf('SECURITY VIOLATION') >= 0) {
        throw e;
      }
      /* ignore other errors */
    }
  })();

  // Defense-in-depth: Neutralize dangerous static methods on the intrinsic Object constructor
  // in the inner VM. SafeObject only replaces the global Object variable; the REAL intrinsic
  // Object is still reachable via {}.constructor and retains getOwnPropertyDescriptors etc.
  // NOTE: Only applied to inner VM - parent VM needs these for createSecureProxy/createSafeError.
  (function() {
    var neutralizeCode =
      '(function() {' +
      '  var RealObject = Object.getPrototypeOf({}).constructor;' +
      '  var dangerous = ["getOwnPropertyDescriptors","getOwnPropertyDescriptor","defineProperty","defineProperties","setPrototypeOf"];' +
      '  for (var i = 0; i < dangerous.length; i++) { try { delete RealObject[dangerous[i]]; } catch(e) {} }' +
      '})();';
    try { var s = new vm.Script(neutralizeCode); s.runInContext(innerContext); } catch(e) { /* defense-in-depth */ }
  })();

  // The script's Reflect, as in the single VM; not where the allowlist removes it, nor over a custom global
  ${
    reducedReflectMethods === undefined
      ? ''
      : `if ((!__ag_realmAllowed || __ag_realmAllowed.Reflect === true) && !__ag_hasOwnProperty.call(innerContext, 'Reflect')) {
    __ag_defineProperty(innerContext, 'Reflect', {
      value: __ag_createSafeReflect(${JSON.stringify(reducedReflectMethods)}, __ag_realmAccounting),
      writable: false,
      configurable: false,
      enumerable: false
    });
  }`
  }

  // Remove dangerous globals from the inner realm. This is the LAST setup step: the trusted
  // scripts above have captured the intrinsics they need (Proxy, Reflect, ...), and script code
  // has not run yet.
  ${sanitizeContextCode}

  // IMPORTANT: For stack overflow errors (RangeError: Maximum call stack size exceeded),
  // Node/V8 may ignore Error.prepareStackTrace when it was installed by a different Script
  // than the one that triggered the overflow. To make stack sanitization reliable,
  // we also prepend the hardening code into the same Script that executes user code.
  var __ag_stackHardenPrefix = sanitizeStackTraces ? (${stackTraceHardeningCodeJson} + '\\n') : '';
  var wrappedCode =
    // Strict mode for everything the script contains. A function called without a receiver then
    // has no \`this\` (in sloppy mode it is the realm's global object, for __ag_main and for every
    // arrow function inside it), an assignment to an undeclared name is an error instead of a new
    // global, a write that cannot happen throws instead of being silently dropped, and a function
    // of the script has no \`caller\` or \`arguments.callee\` to walk the stack with.
    ${JSON.stringify(START_OF_MAIN)} + 'async function() { "use strict"; ' +
    __ag_stackHardenPrefix +
    userCode +
    ' return typeof __ag_main === "function" ? await __ag_main() : undefined; })';

  var script = new vm.Script(wrappedCode, { filename: 'inner-agentscript.js' });

  // SECURITY HARDENING: Disable vm module before running user code
  // This prevents access to vm module even if user code escapes to parent context
  // We null out the vm object's methods since we can't delete globals in strict mode
  try {
    vm.createContext = null;
    vm.Script = null;
  } catch (e) { /* ignore if properties are non-writable */ }

  // PARENT LOCKDOWN: from here on nothing in this realm needs to change, so every intrinsic
  // constructor, prototype and namespace object is frozen (see REALM_LOCKDOWN_SOURCE). The
  // trusted code of this realm runs for as long as the script does and looks most of its
  // built-ins up at call time; none of them can be replaced any more.
  __ag_lockdownParentRealm();

  // The last thing before the script: what the set-up keeps in collections of this realm is not the script's
  __ag_realmAccounting.countCollections();

  // Note: codeGeneration is set in createContext(), not runInContext()
  var result;
  try {
    result = await hostScriptJobs.start(function(timeout) {
      return script.runInContext(innerContext, { timeout: timeout, breakOnSigint: true });
    }, __ag_deadlineChecks);
  } finally {
    // The execution is over, whichever way: nothing the script left behind runs on from here
    // (The getters of the result do while the host reads it, see ../script-jobs)
    try { __ag_deadlineChecks.end(); } catch (e) { /* the realm is gone */ }
  }

  return result;
});
`.trim();
}
