/**
 * VM Adapter - Node.js vm module implementation
 *
 * Uses Node.js built-in vm module for sandboxed code execution.
 * Provides isolated execution context with controlled globals.
 *
 * @packageDocumentation
 */

import * as vm from 'vm';
import { types as utilTypes } from 'util';
import { compileSandboxScript, ReusableSandboxScript } from '../sandbox-script';
import { createScriptJobs, START_OF_MAIN } from '../script-jobs';
import { REALM_REGEX_BACKSTOP_SOURCE } from '../realm-regex-backstop';
import type { SandboxAdapter, ExecutionContext, ExecutionResult, SecurityLevel } from '../types';
import { createSafeRuntime } from '../safe-runtime';
import {
  createSecureProxy,
  unwrapSecureProxy,
  buildBlockedPropertiesFromConfig,
  getBlockedPropertiesForLevel,
} from '../secure-proxy';
import { createSafeError } from '../safe-error';
import { CLOCK_FAILED, RANDOM_FAILED, REALM_CLOCK_SOURCE } from '../realm-clock';
import {
  MemoryTracker,
  MemoryLimitError,
  chargeAfterRead,
  chargeAtEnd,
  connectRealmAccounting,
  describeFailure,
  memoryLimitFailure,
  type RealmAccounting,
} from '../memory-tracker';
import { createHostToolBridge, encodeToolBridgeFailure, toolCallLimitMessage } from '../tool-bridge';
import { checkSerializedSize, sanitizeValue } from '../value-sanitizer';
import { sanitizeStackTrace } from '../stack-trace';
import { createGlobalFunctionGate, type SandboxRealmBridge } from '../global-function-gate';
import { REALM_TICK_FN, realmTickSource, type RealmDeadlineChecks } from '../deadline-guard';
import { guardSandboxRejections } from '../sandbox-rejections';
import { createRealmAirlock, type RealmMembrane } from '../realm-airlock';
import { numericLiteral } from '../enclave-options';
import { STACK_CAPTURE_OFF_SOURCE } from '../realm-stack';
import { handedOverLimit } from '../handed-over';
import { REALM_ACCOUNTING_SOURCE } from '../realm-memory';
import { REALM_FOR_OF_SOURCE } from '../realm-for-of';
import { realmJsonSource } from '../realm-json';
import { JsonTooLargeError, MEMBERS_PER_TICK, stringifyWithin, textWithin, utf8LengthWithin } from '../bounded-json';
import { realmSafeGlobalsSource } from '../realm-safe-globals';
import { REALM_SAFE_REFLECT_SOURCE, realmReflectBlockedMethods } from '../realm-safe-reflect';
import { prepareRealmChecks } from '../realm-checked-built-ins';
import { REALM_PROTOTYPE_FREEZER_SOURCE } from '../realm-prototypes';
import { ReadOfResult, THROWN_WITHOUT_MESSAGE } from '../thrown-value';
import {
  INNER_REALM_GUARD_SOURCE,
  INNER_REALM_SYMBOL_REGISTRY_SOURCE,
  innerRealmRuntimeSource,
} from '../double-vm/parent-vm-bootstrap';
import { TOOL_NAMESPACE_FACTORY_SOURCE, buildToolNamespaceBindings } from '../tool-namespaces';
import { CONSOLE_FACTORY_SOURCE, createConsoleSink, type ConsoleHandler, type ConsoleLimits } from '../console-handler';
import {
  SANDBOX_CONSOLE_FACTORY_SOURCE,
  createHostConsoleWriter,
  thrownByHostConsole,
  type InstallSandboxConsole,
} from '../sandbox-console';
import { refuseWhenOver } from '../execution-deadline';

/**
 * Patch code executed inside the sandbox realm to prevent leaking host stack traces via `error.stack`.
 *
 * Note: This is intentionally conservative: it avoids emitting any file names/paths/line numbers
 * and also locks `Error.prepareStackTrace` to prevent CallSite-based exfiltration.
 */
const STACK_TRACE_HARDENING_CODE = `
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

  __ag_lockStackGetter(Error && Error.prototype);
  __ag_lockPrepareStackTrace(Error);
  __ag_lockPrepareStackTrace(EvalError);
  __ag_lockPrepareStackTrace(RangeError);
  __ag_lockPrepareStackTrace(ReferenceError);
  __ag_lockPrepareStackTrace(SyntaxError);
  __ag_lockPrepareStackTrace(TypeError);
  __ag_lockPrepareStackTrace(URIError);
  try {
    if (typeof AggregateError !== 'undefined') __ag_lockPrepareStackTrace(AggregateError);
  } catch (e) {}
})();
`.trim();

const STACK_TRACE_HARDENING_SCRIPT = new ReusableSandboxScript(STACK_TRACE_HARDENING_CODE);

/** Run first in the sandbox realm, at every security level: it captures no stack traces (see ../realm-stack). */
const STACK_CAPTURE_OFF_SCRIPT = new ReusableSandboxScript(STACK_CAPTURE_OFF_SOURCE, { filename: 'realm-stack.js' });

/**
 * Detect and report code-generation attempts (Function/eval) even if user code catches the thrown error.
 *
 * In STRICT/SECURE mode we treat these as policy violations and fail the execution after it returns.
 */
const CODE_GENERATION_VIOLATION_DETECTOR_CODE = `
(function() {
  var __ag_report = (typeof __ag_reportViolation__ === 'function') ? __ag_reportViolation__ : null;
  function __ag_reportOnce(kind) {
    try {
      if (__ag_report) __ag_report(kind);
    } catch (e) {}
  }

  // Capture intrinsics BEFORE any sanitization mutates globals like Reflect.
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

      // Ensure constructor-chain escapes (x.constructor.constructor) hit the proxy.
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

const CODE_GENERATION_VIOLATION_DETECTOR_SCRIPT = new ReusableSandboxScript(CODE_GENERATION_VIOLATION_DETECTOR_CODE);

/**
 * Neutralize dangerous static methods on the intrinsic Object constructor.
 * SafeObject only replaces the global Object variable; the REAL intrinsic Object
 * is still reachable via {}.constructor and retains getOwnPropertyDescriptors etc.
 */
const INTRINSIC_OBJECT_NEUTRALIZATION_CODE = `
(function() {
  var RealObject = Object.getPrototypeOf({}).constructor;
  var dangerous = [
    'getOwnPropertyDescriptors',
    'getOwnPropertyDescriptor',
    'defineProperty',
    'defineProperties',
    'setPrototypeOf'
  ];
  for (var i = 0; i < dangerous.length; i++) {
    try { delete RealObject[dangerous[i]]; } catch (e) {}
  }
})();
`;
const INTRINSIC_OBJECT_NEUTRALIZATION_SCRIPT = new ReusableSandboxScript(INTRINSIC_OBJECT_NEUTRALIZATION_CODE);

/**
 * Closes the prototype of the realm's plain objects: it takes no new property. Not only a
 * script's objects inherit from it. So do the objects the host's own machinery makes in the
 * realm, and what those are read as must not depend on a property a script added. The members
 * it has stay as they are, so an object can still override one of them for itself (the double VM
 * freezes this prototype, and the other built-in ones, outright; so does this adapter where no
 * AgentScript validator checks the script, see PROTOTYPE_FREEZER_SCRIPT).
 *
 * It throws where the prototype is still open afterwards: the realm is then not set up.
 */
const CLOSE_OBJECT_PROTOTYPE_SCRIPT = new ReusableSandboxScript(
  `(function () {
    'use strict';
    var root = Object.getPrototypeOf({});
    Object.preventExtensions(root);
    if (Object.isExtensible(root)) throw new TypeError('The prototype of plain objects could not be closed');
  })()`,
  { filename: 'close-object-prototype.js' },
);

/** Evaluated in a pristine sandbox realm, returns the function that freezes the prototypes the double VM freezes. */
const PROTOTYPE_FREEZER_SCRIPT = new ReusableSandboxScript(REALM_PROTOTYPE_FREEZER_SOURCE, {
  filename: 'freeze-prototypes.js',
});

/**
 * Evaluated in a pristine sandbox realm, returns a function that gives the realm's global object a
 * null prototype. It captures the realm's own Object.setPrototypeOf up front: by the time the
 * function is called, that method has been removed from the realm's Object.
 */
const DETACH_GLOBAL_PROTOTYPE_SCRIPT = new ReusableSandboxScript(
  `(function (global) {
    'use strict';
    var setPrototypeOf = Object.setPrototypeOf;
    return function () { setPrototypeOf(global, null); };
  })(this)`,
  { filename: 'detach-global-prototype.js' },
);

/**
 * Sandbox-realm helpers for the host-function gate: the realm's own `JSON.parse` (so a sanitized
 * host result is re-created as sandbox-realm data) and a way to settle a sandbox-realm promise
 * from a host promise (so no host promise reaches the script).
 */
const SANDBOX_REALM_BRIDGE_SCRIPT = new ReusableSandboxScript(`
(function (own) {
  'use strict';
  var parse = JSON.parse;
  var SandboxPromise = Promise;
  return Object.freeze({
    parseJson: function (json) { return parse(json); },
    newPromise: function () {
      var made = {};
      made.promise = new SandboxPromise(function (resolve, reject) {
        made.resolve = resolve;
        // A rejection reason is a host value like any other: 'own' replaces a host error
        made.reject = function (reason) { reject(own(reason)); };
      });
      return made;
    }
  });
})
`);

/** What SANDBOX_REALM_BRIDGE_SCRIPT makes: a promise of the realm, with what settles it */
interface RealmBridgeParts {
  parseJson(json: string): unknown;
  newPromise(): { promise: unknown; resolve(value: unknown): void; reject(reason: unknown): void };
}

/** The sandbox realm's half of the membrane (see INNER_REALM_GUARD_SOURCE). */
const REALM_GUARD_SCRIPT = new ReusableSandboxScript(INNER_REALM_GUARD_SOURCE, { filename: 'realm-membrane.js' });

/** The memory accounting of the realm (see ../realm-memory). */
const REALM_ACCOUNTING_SCRIPT = new ReusableSandboxScript(REALM_ACCOUNTING_SOURCE, { filename: 'array-accounting.js' });

const REALM_CLOCK_SCRIPT = new ReusableSandboxScript(REALM_CLOCK_SOURCE, { filename: 'realm-clock.js' });

/** `Symbol.for` refuses the host's own namespace (see INNER_REALM_SYMBOL_REGISTRY_SOURCE). */
const REALM_SYMBOL_REGISTRY_SCRIPT = new ReusableSandboxScript(INNER_REALM_SYMBOL_REGISTRY_SOURCE, {
  filename: 'realm-symbol-registry.js',
});

/**
 * Evaluated in a pristine sandbox realm, returns factories for the runtime pieces that have to be
 * functions OF that realm. A host function placed on the sandbox global is a raw host function in
 * the script's hands: its prototype chain is the host's, whatever the function does.
 *
 * - `createForOf(startLoop)`: the `__safe_forOf` generator. `startLoop()` is the host's
 *   per-loop counter; it returns a function that counts one iteration and throws at the limit.
 * - `accountWith(accounting)`: what `__safe_forOf` reads its source through from then on (see
 *   `oneByOne` in ../realm-memory).
 * - `createLoops(startLoop)`: `__safe_for`, `__safe_while` and `__safe_doWhile`, counted the same way.
 * - `createParallel(refuseWhenOver)`: `__safe_parallel`.
 * - `createReporter(report)`: the policy-violation reporter of STRICT and SECURE.
 * - `createSafeObject()`: the `Object` global, without the methods that redefine properties.
 *
 * The host functions these close over are never visible to the script, and each of them is
 * wrapped by the realm's half of the membrane before it is passed in (see REALM_GUARD_SCRIPT).
 */
const REALM_RUNTIME_FACTORY_SCRIPT = new ReusableSandboxScript(
  `(function () {
    'use strict';
    var freeze = Object.freeze;
    var RealObject = Object;
    var objectCreate = Object.create;
    var defineProperty = Object.defineProperty;
    var objectToString = Object.prototype.toString;
    var apply = Reflect.apply;
    var RealmError = Error;
    var RealmTypeError = TypeError;
    var RealmString = String;
    var RealmPromise = Promise;
    var promiseAll = Promise.all;
    var isArray = Array.isArray;
    var mathMin = Math.min;
    var mathMax = Math.max;
    var oneByOne = function (iterable) { return iterable; };
    var caught = null;
    var createForOf = ${REALM_FOR_OF_SOURCE};

    function securityError(message) {
      var error = new RealmError(message);
      defineProperty(error, 'name', { value: 'SecurityError', writable: true, configurable: true });
      return error;
    }

    return freeze({
      createForOf: function (startLoop) {
        return createForOf(startLoop, function (iterable) { return oneByOne(iterable); });
      },
      accountWith: function (accounting) {
        oneByOne = accounting.oneByOne;
        caught = accounting.caught;
      },
      createLoops: function (startLoop) {
        return freeze({
          __safe_for: freeze(function __safe_for(init, test, update, body) {
            var countIteration = startLoop();
            init();
            while (test()) {
              countIteration();
              body();
              update();
            }
          }),
          __safe_while: freeze(function __safe_while(test, body) {
            var countIteration = startLoop();
            while (test()) {
              countIteration();
              body();
            }
          }),
          __safe_doWhile: freeze(function __safe_doWhile(body, test) {
            var countIteration = startLoop();
            do {
              countIteration();
              body();
            } while (test());
          })
        });
      },
      createParallel: function (refuseWhenOver) {
        var MAX_ITEMS = 100;
        var MAX_CONCURRENCY = 20;
        function messageOf(error) {
          if (error && typeof error === 'object') {
            return typeof error.message === 'string' ? error.message : apply(objectToString, error, []);
          }
          return RealmString(error);
        }
        return freeze(function __safe_parallel(fns, options) {
          // Thrown, not a rejected promise: that would not end the built-in this is called from (see ../realm-checked-built-ins)
          refuseWhenOver();
          return runParallel(fns, options);
        });
        async function runParallel(fns, options) {
          if (!isArray(fns)) throw new RealmTypeError('__safe_parallel requires an array of functions');
          var count = fns.length;
          if (count === 0) return [];
          if (count > MAX_ITEMS) {
            throw new RealmError(
              'Cannot execute more than ' + MAX_ITEMS + ' operations in parallel. Split into smaller batches.'
            );
          }
          var tasks = [];
          for (var i = 0; i < count; i++) {
            if (typeof fns[i] !== 'function') throw new RealmTypeError('Item at index ' + i + ' is not a function');
            tasks[i] = fns[i];
          }
          var requested = options === null || options === undefined ? undefined : options.maxConcurrency;
          if (typeof requested !== 'number' || requested !== requested) requested = 10;
          var concurrency = mathMin(mathMax(1, requested), MAX_CONCURRENCY);
          var results = [];
          results.length = count;
          var failures = [];
          var next = 0;
          async function runNext() {
            while (next < count) {
              refuseWhenOver();
              var index = next++;
              try {
                results[index] = await tasks[index]();
              } catch (error) {
                failures[failures.length] = '[' + index + ']: ' + messageOf(error);
              }
            }
          }
          var workers = [];
          for (var w = 0; w < mathMin(concurrency, count); w++) workers[w] = runNext();
          await apply(promiseAll, RealmPromise, [workers]);
          if (failures.length > 0) {
            var text = failures[0];
            for (var f = 1; f < failures.length; f++) text += '\\n' + failures[f];
            var failure = new RealmError(failures.length + ' of ' + count + ' parallel operations failed:\\n' + text);
            // (It ends in the promise of this function)
            if (caught !== null) caught(failure);
            throw failure;
          }
          return results;
        }
      },
      createReporter: function (report) {
        return freeze(function (kind) {
          report(typeof kind === 'string' ? kind : '');
        });
      },
      createSafeObject: function () {
        var SafeObject = function (value) {
          if (value === null || value === undefined) return {};
          return RealObject(value);
        };
        var safe = [
          'keys', 'values', 'entries', 'fromEntries', 'assign', 'is', 'hasOwn', 'freeze', 'isFrozen', 'seal',
          'isSealed', 'preventExtensions', 'isExtensible', 'getOwnPropertyNames', 'getOwnPropertySymbols',
          'getPrototypeOf'
        ];
        for (var i = 0; i < safe.length; i++) {
          if (safe[i] in RealObject) SafeObject[safe[i]] = RealObject[safe[i]];
        }
        // (The one that is counted where a memory limit applies, as those above)
        var create = RealObject.create;
        SafeObject.create = function (proto, properties) {
          if (properties !== undefined) {
            throw securityError('Object.create with property descriptors is not allowed (security restriction)');
          }
          return create(proto);
        };
        SafeObject.prototype = RealObject.prototype;
        var dangerous = [
          'defineProperty', 'defineProperties', 'setPrototypeOf', 'getOwnPropertyDescriptor',
          'getOwnPropertyDescriptors'
        ];
        for (var d = 0; d < dangerous.length; d++) {
          (function (method) {
            SafeObject[method] = function () {
              throw securityError(
                'Object.' + method + ' is not allowed (security restriction: prevents property manipulation attacks)'
              );
            };
          })(dangerous[d]);
        }
        return SafeObject;
      }
    });
  })()`,
  { filename: 'realm-runtime.js' },
);

/** `createSafeReflect` of the sandbox realm (see ../realm-safe-reflect). */
const REALM_SAFE_REFLECT_SCRIPT = new ReusableSandboxScript(REALM_SAFE_REFLECT_SOURCE, {
  filename: 'realm-reflect.js',
});

/** What {@link REALM_RUNTIME_FACTORY_SCRIPT} evaluates to. */
interface RealmRuntimeFactories {
  createForOf(startLoop: () => () => void): unknown;
  accountWith(accounting: RealmAccounting): void;
  createLoops(startLoop: () => () => void): Record<string, unknown>;
  createParallel(refuseWhenOver: () => void): unknown;
  createReporter(report: (kind: string) => void): unknown;
  createSafeObject(): unknown;
}

/** Builds `toolNamespaces` objects inside the sandbox realm (see ../tool-namespaces). */
const TOOL_NAMESPACE_FACTORY_SCRIPT = new ReusableSandboxScript(TOOL_NAMESPACE_FACTORY_SOURCE, {
  filename: 'tool-namespaces.js',
});

/** Builds the script's console inside the sandbox realm (see ../sandbox-console). */
const SANDBOX_CONSOLE_FACTORY_SCRIPT = new ReusableSandboxScript(SANDBOX_CONSOLE_FACTORY_SOURCE, {
  filename: 'console.js',
});

const CONSOLE_FACTORY_SCRIPT = new ReusableSandboxScript(CONSOLE_FACTORY_SOURCE, { filename: 'handler-console.js' });

/** The script's console when a consoleHandler is set, built inside the sandbox realm (see ../console-handler). */
function createHandlerConsole(
  sandbox: vm.Context,
  realmMembrane: RealmMembrane,
  handler: ConsoleHandler,
  limits: ConsoleLimits,
  checks: RealmDeadlineChecks,
): object {
  const install = CONSOLE_FACTORY_SCRIPT.runInContext(sandbox) as (
    write: ReturnType<typeof createConsoleSink>,
    maxCalls: number,
    maxBytes: number,
  ) => object;
  const sink = createConsoleSink(handler, limits);
  // The console of the realm calls the host's sink through a function of the realm
  return install(
    realmMembrane.wrap((level: unknown, message: unknown) => {
      checks.consoleCallStarts();
      sink(level, message);
      checks.callbackReturned();
    }, true),
    limits.maxConsoleCalls,
    limits.maxConsoleOutputBytes,
  );
}

/**
 * Console statistics for tracking I/O flood attacks
 * @internal
 */
interface ConsoleStats {
  totalBytes: number;
  callCount: number;
}

/** An object as the console writes it: its JSON text, or where JSON cannot write it, its text as String writes it, both within `room`. */
function formatObject(value: object, room: number, tick: () => void): string {
  try {
    return stringifyWithin(value, room, tick) ?? '';
  } catch (error) {
    if (error instanceof JsonTooLargeError) throw error;
    // (Throws again where the time is over)
    tick();
    return textWithin(value, room, tick);
  }
}

/**
 * Create a rate-limited console wrapper
 * Security: Prevents I/O flood attacks via excessive console.log output
 *
 * @param config Configuration with maxConsoleOutputBytes and maxConsoleCalls
 * @param stats Mutable stats object to track output across all console methods
 * @param checks The deadline checks of the execution, told of each line: see RealmDeadlineChecks
 * @returns Safe console object with rate limiting
 */
function createSafeConsole(
  config: { maxConsoleOutputBytes: number; maxConsoleCalls: number },
  stats: ConsoleStats,
  checks: RealmDeadlineChecks,
): { log: typeof console.log; error: typeof console.error; warn: typeof console.warn; info: typeof console.info } {
  const wrap =
    (method: (...args: unknown[]) => void) =>
    (...args: unknown[]) => {
      // Check call count limit BEFORE doing any work
      stats.callCount++;
      if (stats.callCount > config.maxConsoleCalls) {
        throw createSafeError(
          `Console call limit exceeded (max: ${config.maxConsoleCalls}). ` + `This limit prevents I/O flood attacks.`,
          'SecurityError',
        );
      }

      // The line is measured as it is built: an object is written within the room the limit leaves
      let output = '';
      let outputBytes = 0;
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        const separator = i === 0 ? '' : ' ';
        let text: string;
        if (arg === undefined) text = 'undefined';
        else if (arg === null) text = 'null';
        else if (typeof arg === 'object') {
          const room = config.maxConsoleOutputBytes - stats.totalBytes - outputBytes - separator.length;
          try {
            if (room <= 0) throw new JsonTooLargeError(0);
            text = formatObject(arg, room, checks.builtIn);
          } catch (error) {
            // An object past the room ends the line; the check below then refuses it
            if (error instanceof JsonTooLargeError) {
              stats.totalBytes = config.maxConsoleOutputBytes + 1;
              break;
            }
            throw error;
          }
        } else text = String(arg);
        output += separator + text;
        outputBytes += separator.length + utf8LengthWithin(text, config.maxConsoleOutputBytes);
        if (stats.totalBytes + outputBytes > config.maxConsoleOutputBytes) break;
      }

      // Check output size limit
      stats.totalBytes += outputBytes;
      if (stats.totalBytes > config.maxConsoleOutputBytes) {
        throw createSafeError(
          `Console output size limit exceeded (max: ${config.maxConsoleOutputBytes} bytes). ` +
            `This limit prevents I/O flood attacks.`,
          'SecurityError',
        );
      }

      // Safe to call the real console method with pre-stringified output only
      checks.consoleCallStarts();
      try {
        method(output);
      } catch (thrown) {
        throw thrownByHostConsole(thrown);
      } finally {
        // (Also when the console of the host throws: it has had the thread all the same)
        checks.callbackReturned();
      }
    };

  return {
    log: wrap(console.log.bind(console)),
    error: wrap(console.error.bind(console)),
    warn: wrap(console.warn.bind(console)),
    info: wrap(console.info.bind(console)),
  };
}

/**
 * Node.js 24 dangerous globals that should be removed per security level
 * These globals can be used for various escape/attack vectors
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
 * Remove the dangerous globals of a security level from the sandbox realm.
 *
 * The intrinsics live on the realm's global object, not on the sandbox object passed to
 * `vm.createContext`: `'Function' in context` is false and `delete context.Function` does nothing, so
 * removing them through the sandbox object left every one of them in place. They are deleted by a
 * script evaluated INSIDE the realm. A name that cannot be deleted there is shadowed with an
 * `undefined`, read-only property on the sandbox object, which the realm's global lookup consults
 * first.
 *
 * `Proxy` is removed at every level, unlike in the double VM. This adapter's membrane proxies host
 * functions directly, and the engine attributes a Proxy to the realm of its innermost target: a
 * script that wrapped any sandbox function in a Proxy of its own and awaited `{ then: thatProxy }`
 * would be handed resolving functions of the HOST realm (see ATK-REALM). Without `Proxy` a script
 * has no way to observe what the engine passes to a callable it did not write.
 *
 * Call this LAST, after every trusted setup script has captured the intrinsics it needs.
 *
 * @param context The VM context to sanitize
 * @param securityLevel The security level to determine which globals to remove
 */
function removeDangerousGlobals(context: vm.Context, securityLevel: SecurityLevel): void {
  const names = [...new Set([...NODEJS_24_DANGEROUS_GLOBALS[securityLevel], 'Proxy'])];
  let notDeleted = names;
  try {
    // Returns the names still present, comma-separated (a string, so no realm object crosses; and not by `join`, which
    // is counted as the script's by now. With the V8 flag `--expose-gc` one name is always left).
    const remaining = compileSandboxScript(
      `(function (g, names) {
        var left = '';
        for (var i = 0; i < names.length; i++) {
          try { delete g[names[i]]; } catch (e) {}
          if (names[i] in g) left += (left && ',') + names[i];
        }
        return left;
      })(this, ${JSON.stringify(names)})`,
      { filename: 'sanitize.js' },
    ).runInContext(context) as unknown;
    notDeleted = typeof remaining === 'string' && remaining ? remaining.split(',') : [];
  } catch {
    // Fall back to shadowing every name below.
  }

  for (const name of notDeleted) {
    try {
      Object.defineProperty(context, name, {
        value: undefined,
        writable: false,
        configurable: false,
        enumerable: false,
      });
    } catch {
      // Already defined by the runtime under this name (for example the safe Reflect).
    }
  }
}

/**
 * VM-based sandbox adapter
 *
 * Uses Node.js vm module to execute AgentScript code in an isolated context.
 * Injects safe runtime wrappers and controls available globals.
 */
export class VmAdapter implements SandboxAdapter {
  private context?: vm.Context;
  private readonly securityLevel: SecurityLevel;

  constructor(securityLevel: SecurityLevel = 'STANDARD') {
    this.securityLevel = securityLevel;
  }

  /**
   * Execute code in the VM sandbox
   *
   * @param code Transformed AgentScript code to execute
   * @param executionContext Execution context with config and handlers
   * @returns Execution result
   */
  async execute<T = unknown>(code: string, executionContext: ExecutionContext): Promise<ExecutionResult<T>> {
    const { stats, config } = executionContext;
    const startTime = Date.now();

    // A promise rejection the script leaves unhandled must not end the host process
    guardSandboxRejections();

    // Create memory tracker if memory limit is configured
    // This tracks string/array allocations and enforces the limit
    const memoryTracker =
      config.memoryLimit && config.memoryLimit > 0
        ? new MemoryTracker({
            memoryLimit: config.memoryLimit,
            trackStrings: true,
            trackArrays: true,
            trackObjects: false, // Object tracking has higher overhead, skip for now
          })
        : undefined;

    // Start tracking before execution
    memoryTracker?.start();
    if (memoryTracker) executionContext.askMemory = () => memoryTracker.askHandedOver();

    // Set once the realm has its deadline check (see ../deadline-guard)
    let deadlineChecks: RealmDeadlineChecks | undefined;
    // The realm's accounting: charged once the script is over (see chargeAtEnd)
    let realmAccounting: unknown;
    const jobs = createScriptJobs(config.timeout, executionContext);

    try {
      // Create sandbox context with safe globals only
      // IMPORTANT: Use empty object to get NEW isolated prototypes
      // codeGeneration.strings=false disables new Function() and eval() from strings
      // This prevents sandbox escape via constructor chain: [][c][c]('malicious code')
      // The sandbox object has NO prototype. The realm resolves a bare identifier through this
      // object's prototype chain before its own global, so with a plain `{}` (whose prototype is
      // the HOST's Object.prototype) the bare names `constructor`, `toString`, `valueOf`, ... were
      // raw host functions inside the sandbox: `constructor` was the host's Object.
      const baseSandbox = vm.createContext(Object.create(null) as Record<string, unknown>, {
        codeGeneration: { strings: false, wasm: false },
        ...jobs.contextOptions,
      });
      jobs.open(baseSandbox);

      // Before anything else runs in the realm: no stack traces for the errors made there.
      STACK_CAPTURE_OFF_SCRIPT.runInContext(baseSandbox);

      // Capture sandbox-realm helpers before any sanitization touches the realm's globals:
      // - the realm bridge re-creates host-function results as sandbox-realm values;
      // - the tool-namespace factory builds `toolNamespaces` objects inside the realm;
      // - the console factory builds the script's console inside the realm.
      // The realm's half of the membrane comes first: every host function that realm code is
      // handed below is wrapped by it, and so is every value of the host a script can hold.
      const realmMembrane = REALM_GUARD_SCRIPT.runInContext(baseSandbox) as RealmMembrane;
      const airlock = createRealmAirlock(realmMembrane);
      REALM_SYMBOL_REGISTRY_SCRIPT.runInContext(baseSandbox);
      const { parseJson, newPromise } = (
        SANDBOX_REALM_BRIDGE_SCRIPT.runInContext(baseSandbox) as (own: RealmMembrane['own']) => RealmBridgeParts
      )(realmMembrane.own);
      const realmBridge: SandboxRealmBridge = {
        parseJson,
        adoptPromise(hostPromise) {
          const { promise, resolve, reject } = newPromise();
          void hostPromise.then(
            (value) => jobs.settle(() => resolve(value)),
            (reason: unknown) => jobs.settle(() => reject(reason)),
          );
          return promise;
        },
      };
      const detachGlobalPrototype = DETACH_GLOBAL_PROTOTYPE_SCRIPT.runInContext(baseSandbox) as () => void;
      const realmChecks = prepareRealmChecks(baseSandbox, jobs.hasAllChecks);
      const realmRuntime = REALM_RUNTIME_FACTORY_SCRIPT.runInContext(baseSandbox) as RealmRuntimeFactories;
      const createSafeReflect = REALM_SAFE_REFLECT_SCRIPT.runInContext(baseSandbox) as (
        blocked: string,
        accounting: RealmAccounting,
      ) => unknown;
      const freezePrototypes = executionContext.freezeBuiltinPrototypes
        ? (PROTOTYPE_FREEZER_SCRIPT.runInContext(baseSandbox) as () => void)
        : undefined;

      // What sanitizeValue and the call gate use to get from a value a script holds to the host
      // object behind it: through the airlock, then through the secure proxy.
      const unwrapHostValue = <V>(value: V): V => unwrapSecureProxy(airlock.toHost(value));

      // The host's per-loop iteration counter. Realm code calls both functions, so both are
      // functions of the realm around the host's (called raw, a stack overflow at the entry of
      // one was a HOST RangeError in the script's catch block).
      const startLoop = realmMembrane.wrap(() => {
        let iterations = 0;
        return realmMembrane.wrap(() => {
          refuseWhenOver(executionContext);
          iterations++;
          stats.iterationCount++;
          if (iterations > config.maxIterations) {
            throw createSafeError(
              `Maximum iteration limit exceeded (${config.maxIterations}). This limit prevents infinite loops.`,
            );
          }
        }, false);
      }, false);

      // for...of with the iteration limit, as a generator of the sandbox realm. (The safe
      // runtime's __safe_forOf is a host generator function, which the membrane cannot wrap.)
      const realmHelpers: Record<string, unknown> = {
        __safe_forOf: realmRuntime.createForOf(startLoop),
        ...realmRuntime.createLoops(startLoop),
        __safe_parallel: realmRuntime.createParallel(realmMembrane.wrap(() => refuseWhenOver(executionContext), false)),
      };
      for (const [name, value] of Object.entries(realmHelpers)) {
        Object.defineProperty(baseSandbox, name, {
          value,
          writable: false,
          configurable: false,
          enumerable: true,
        });
      }
      // The script's cooperative deadline (see ../deadline-guard): vm's timeout below only covers
      // the script up to its first await, and is not set where the script can call the application.
      // What it evaluates to also ends the checks: called when the execution is over (see `finally`
      // below), `end` makes whatever the script left behind stop at its next function entry or loop
      // iteration instead of going on until the deadline.
      const checks = (deadlineChecks = compileSandboxScript(realmTickSource(config.timeout), {
        filename: 'deadline.js',
      }).runInContext(baseSandbox) as RealmDeadlineChecks);
      if (executionContext.clock || executionContext.random) {
        const hostReading = (read: (() => number | undefined) | undefined, failure: string) =>
          read &&
          realmMembrane.wrap(() => {
            const value = read();
            if (value === undefined) {
              refuseWhenOver(executionContext);
              throw createSafeError(failure);
            }
            return value;
          }, false);
        (REALM_CLOCK_SCRIPT.runInContext(baseSandbox) as (clock: unknown, random: unknown) => void)(
          hostReading(executionContext.clock, CLOCK_FAILED),
          hostReading(executionContext.random, RANDOM_FAILED),
        );
      }
      const installToolNamespaces = executionContext.toolNamespaces?.length
        ? (TOOL_NAMESPACE_FACTORY_SCRIPT.runInContext(baseSandbox) as unknown)
        : undefined;
      const handlerConsole = executionContext.consoleHandler
        ? createHandlerConsole(baseSandbox, realmMembrane, executionContext.consoleHandler, config, checks)
        : undefined;
      const installConsole = handlerConsole
        ? undefined
        : (SANDBOX_CONSOLE_FACTORY_SCRIPT.runInContext(baseSandbox) as InstallSandboxConsole);

      // Every call into a host function passed in `globals` goes through this gate
      // (abort check, maxGlobalFunctionCalls, result sanitization, safe errors).
      const globalFunctionGate = createGlobalFunctionGate(
        executionContext,
        realmBridge,
        unwrapHostValue,
        checks.callbackReturned,
      );

      // The host side of the runtime: only the direct-mode tool call function and the value
      // globals. The sandbox realm has intrinsics of its own; it is given none of the host's.
      const safeRuntime = createSafeRuntime(executionContext, {
        sidecar: executionContext.sidecar,
        referenceConfig: executionContext.referenceConfig,
        secureProxyConfig: executionContext.secureProxyConfig,
        memoryTracker, // Pass tracker for allocation monitoring
        globalFunctionGate,
        exposeToSandbox: airlock.toRealm,
        ownedBySandbox: airlock.isRealmValue,
        heldBySandbox: airlock.isAirlockProxy,
        hostObjects: false,
        checkDeadline: checks.builtIn,
        settleForScript: jobs.settle,
      });

      // CRITICAL: Inject memory-safe prototype methods BEFORE sanitizeVmContext
      // This must happen FIRST because sanitizeVmContext replaces the intrinsic Object
      // with SafeObject. The patch needs the intrinsic Object.getPrototypeOf to access
      // the VM's actual String.prototype and Array.prototype (not the global realm's).
      // Security: Prevents ATK-JSON-03 (Parser Bomb) and similar attacks
      // that use repeat()/join() to allocate massive strings before we can track them
      // The check happens BEFORE allocation, not after
      //
      // SECURITY FIX (Vector 320): Track CUMULATIVE memory usage across all allocations
      // Previously only checked if single allocation exceeded limit, allowing attackers
      // to create many smaller allocations that together exceed the limit.
      if (memoryTracker && config.memoryLimit && config.memoryLimit > 0) {
        // Inject memory tracking callback into the sandbox
        // This allows the patched methods to track cumulative memory in the host
        Object.defineProperty(baseSandbox, '__host_memory_track__', {
          // A function of the realm around the host's: the patched methods call it from realm code
          // (`handedOver`: the second total is over its limit, see ../handed-over)
          value: realmMembrane.wrap((bytes: number, handedOver?: boolean) => {
            try {
              if (handedOver === true) memoryTracker.refuseHandedOver();
              memoryTracker.track(bytes);
            } catch (err: unknown) {
              // SECURITY: never throw a host Error into the sandbox realm (its prototype chain
              // reaches the host Function constructor): the error is replaced here.
              const code = (err as { code?: unknown } | null)?.code;
              throw createSafeError(
                err instanceof Error ? err.message : 'Memory tracking failed',
                err instanceof Error ? err.name : 'Error',
                typeof code === 'string' ? code : undefined,
              );
            }
          }, false),
          writable: false,
          configurable: true,
          enumerable: false,
        });

        const patchScript = compileSandboxScript(`
          (function() {
            // Strict mode: an unbound call (const f = [].fill; f(0)) must fail on its undefined
            // "this". In sloppy mode "this" was coerced to the realm's global object, and fill
            // RETURNED it.
            'use strict';
            // The functions of Math, not the object: a script can assign to its members, and a
            // replaced Math.max would decide what a fill is charged.
            var Math = (function (M) { return { max: M.max, min: M.min, round: M.round }; })(globalThis.Math);
            var memoryLimit = ${numericLiteral('memoryLimit', config.memoryLimit)};
            var trackMemory = __host_memory_track__;

            // A size is only usable when it is a positive number. NaN (a missing or non-numeric
            // count, a receiver without a numeric length) must never reach the tracker: added to
            // its running total it turns the total into NaN, and no limit check fires after that.
            function saneSize(n) { return (typeof n === 'number' && n > 0) ? n : 0; }

            // Charge what was really allocated when it is more than the estimate (a receiver or an
            // argument that reports one size and then produces another).
            function chargeActual(result, estimated, label) {
              var actual = (typeof result === 'string') ? result.length * 2 : 0;
              if (actual > estimated) {
                if (actual > memoryLimit) {
                  throw new RangeError(label + ' would exceed memory limit');
                }
                trackMemory(actual - estimated);
              }
              return result;
            }

            // Get the ACTUAL prototype used by string literals in this realm
            // Using Object.getPrototypeOf('') gets the intrinsic String.prototype
            var stringProto = Object.getPrototypeOf('');
            var arrayProto = Object.getPrototypeOf([]);

            // Patch string repeat - primary attack vector for string bombs
            var originalRepeat = stringProto.repeat;
            stringProto.repeat = function(count) {
              // Pre-check: estimate size BEFORE allocation (2 bytes per char, UTF-16)
              var estimatedSize = saneSize(this.length * saneSize(+count) * 2);
              if (estimatedSize > memoryLimit) {
                throw new RangeErrorOf('String.repeat would exceed memory limit: ' +
                  round(estimatedSize / 1024 / 1024) + 'MB > ' +
                  round(memoryLimit / 1024 / 1024) + 'MB');
              }
              // Track cumulative memory BEFORE allocation (throws if limit exceeded)
              trackMemory(estimatedSize);
              return chargeActual(originalRepeat.call(this, count), estimatedSize, 'String.repeat');
            };

            // Patch array join - can create huge strings from large arrays
            var originalJoin = arrayProto.join;
            // (Taken here: a value of the host can have the name of a built-in later)
            var StringOf = String;
            var RangeErrorOf = RangeError;
            var round = Math.round;
            arrayProto.join = function(separator) {
              // Estimate: separator between each element + element string lengths
              var sep = separator === undefined ? ',' : StringOf(separator);
              var estimatedSize = 0;
              for (var i = 0; i < this.length; i++) {
                var item = this[i];
                estimatedSize += (item === null || item === undefined) ? 0 : StringOf(item).length;
                if (i > 0) estimatedSize += sep.length;
              }
              estimatedSize = saneSize(estimatedSize * 2); // UTF-16
              if (estimatedSize > memoryLimit) {
                throw new RangeErrorOf('Array.join would exceed memory limit: ' +
                  round(estimatedSize / 1024 / 1024) + 'MB > ' +
                  round(memoryLimit / 1024 / 1024) + 'MB');
              }
              trackMemory(estimatedSize);
              return chargeActual(originalJoin.call(this, separator), estimatedSize, 'Array.join');
            };

            // Patch string padStart/padEnd - can pad to huge sizes
            var originalPadStart = stringProto.padStart;
            var originalPadEnd = stringProto.padEnd;

            stringProto.padStart = function(targetLength, padString) {
              var estimatedSize = saneSize(Math.max(saneSize(this.length), saneSize(+targetLength)) * 2);
              if (estimatedSize > memoryLimit) {
                throw new RangeErrorOf('String.padStart would exceed memory limit');
              }
              trackMemory(estimatedSize);
              return chargeActual(originalPadStart.call(this, targetLength, padString), estimatedSize, 'String.padStart');
            };

            stringProto.padEnd = function(targetLength, padString) {
              var estimatedSize = saneSize(Math.max(saneSize(this.length), saneSize(+targetLength)) * 2);
              if (estimatedSize > memoryLimit) {
                throw new RangeErrorOf('String.padEnd would exceed memory limit');
              }
              trackMemory(estimatedSize);
              return chargeActual(originalPadEnd.call(this, targetLength, padString), estimatedSize, 'String.padEnd');
            };

            // Array.prototype.fill is accounted for with the other array operations (see
            // ../realm-memory), where its range is worked out by the built-in's own rules.
          })();
        `);
        patchScript.runInContext(baseSandbox);
      }

      // The tool bridge writes its requests and reads the answers with the realm's own JSON, as the double VM does
      const bridgeJson = compileSandboxScript('({ stringify: JSON.stringify, parse: JSON.parse })', {
        filename: 'json-native.js',
      }).runInContext(baseSandbox) as { stringify: unknown; parse: unknown };

      // JSON.stringify writes its text within the memory budget (see ../realm-json); it reads boxed primitives from their slots
      Object.defineProperty(baseSandbox, '__host_is_boxed__', {
        value: realmMembrane.wrap((value: unknown): boolean => utilTypes.isBoxedPrimitive(value), false),
        writable: false,
        configurable: true,
        enumerable: false,
      });
      compileSandboxScript(
        realmJsonSource(memoryTracker && config.memoryLimit && config.memoryLimit > 0 ? config.memoryLimit : 0),
        { filename: 'json.js' },
      ).runInContext(baseSandbox);
      delete (baseSandbox as Record<string, unknown>)['__host_is_boxed__'];

      // Arrays that grow are accounted for like strings that grow (see ../realm-memory), and the
      // helpers the transformed code calls around an array literal with spreads are defined.
      // Always: without a memory limit the helpers count nothing.
      const accountedLimit = memoryTracker && config.memoryLimit && config.memoryLimit > 0 ? config.memoryLimit : 0;
      realmChecks.intoLists(checks.builtIn);
      const account = REALM_ACCOUNTING_SCRIPT.runInContext(baseSandbox) as (
        memoryLimit: number,
        handedMost: number,
        setConstructor: boolean,
      ) => unknown;
      realmAccounting = account(
        accountedLimit,
        handedOverLimit(accountedLimit),
        executionContext.setsArrayConstructor === true,
      );
      realmChecks.afterAccounting();
      connectRealmAccounting(memoryTracker, realmAccounting, checks.payNoted);
      airlock.chargeTo(realmAccounting as RealmAccounting);
      checks.payTo((realmAccounting as RealmAccounting).hand);
      realmRuntime.accountWith(realmAccounting as RealmAccounting);

      const collections = compileSandboxScript(
        realmSafeGlobalsSource(memoryTracker && config.memoryLimit && config.memoryLimit > 0 ? config.memoryLimit : 0),
        { filename: 'safe-globals.js' },
      ).runInContext(baseSandbox);

      // __safe_concat and __safe_template, defined inside the realm by the same code as in the
      // double VM (they read __host_memory_track__, which is why it is still there).
      const shouldHardenStacks = config.sanitizeStackTraces ?? true;
      const blockedProperties = executionContext.secureProxyConfig
        ? buildBlockedPropertiesFromConfig(executionContext.secureProxyConfig)
        : getBlockedPropertiesForLevel(this.securityLevel);
      compileSandboxScript(
        innerRealmRuntimeSource({
          stackTraceHardeningCode: shouldHardenStacks ? STACK_TRACE_HARDENING_CODE : '',
          allowComposites: executionContext.referenceConfig?.allowComposites === true,
          memoryLimit: memoryTracker && config.memoryLimit && config.memoryLimit > 0 ? config.memoryLimit : 0,
          blockedProperties: [...blockedProperties],
        }),
        { filename: 'realm-concat.js' },
      ).runInContext(baseSandbox);

      // Defense-in-depth: Remove host callback from sandbox global after capture
      try {
        delete (baseSandbox as any)['__host_memory_track__'];
      } catch {
        /* ignore */
      }

      // SECURITY HARDENING: prevent leaking host stack traces via error.stack inside the sandbox.
      // Must run BEFORE the safe Object replaces the realm's (it blocks defineProperty).
      if (shouldHardenStacks) {
        try {
          STACK_TRACE_HARDENING_SCRIPT.runInContext(baseSandbox);
        } catch {
          // Ignore if the environment forbids patching (defense-in-depth only)
        }
      }

      // STRICT/SECURE: record code-generation attempts (Function/eval) even if caught.
      // This prevents reconnaissance loops that probe blocked primitives and then "return success".
      const isStrictOrSecure = this.securityLevel === 'STRICT' || this.securityLevel === 'SECURE';
      const policyViolation: { type?: string } = {};
      if (isStrictOrSecure) {
        Object.defineProperty(baseSandbox, '__ag_reportViolation__', {
          // A function of the sandbox realm that calls the host's recorder
          value: realmRuntime.createReporter(
            realmMembrane.wrap((type: string) => {
              if (!policyViolation.type) policyViolation.type = String(type);
            }, false),
          ),
          writable: false,
          configurable: false,
          enumerable: false,
        });
        try {
          CODE_GENERATION_VIOLATION_DETECTOR_SCRIPT.runInContext(baseSandbox);
        } catch {
          // Best-effort only; codeGeneration.strings=false still blocks execution.
        }
      }

      // TOOL BRIDGE (string mode): define __safe_callTool inside the VM realm and
      // communicate with the host tool handler via JSON string envelopes.
      if (config.toolBridge?.mode === 'string') {
        const maxPayloadBytes = config.toolBridge?.maxPayloadBytes ?? 5 * 1024 * 1024;
        // The call is counted, and checked against maxToolCalls, where the script makes it. The
        // bridge itself is started from a microtask (see callBridge below): by then every call
        // of the same tick has been counted, so the bridge neither counts nor compares again.
        const hostToolBridge = createHostToolBridge(executionContext, { updateStats: false, limitChecked: true });
        const limitMessage = toolCallLimitMessage(config.maxToolCalls);
        // Calls that were within the limit when they were made and are not started yet. A start
        // uses one up: the host starts no more calls than it admitted, whatever asks for it.
        let admitted = 0;

        // Both are functions of the realm around the host's (see REALM_GUARD_SCRIPT).
        Object.defineProperty(baseSandbox, '__host_callToolBridge__', {
          value: {
            count: realmMembrane.wrap((): boolean => {
              refuseWhenOver(executionContext);
              stats.toolCallCount++;
              if (stats.toolCallCount > config.maxToolCalls) {
                executionContext.onRefusedCall?.({ code: 'MAX_TOOL_CALLS_EXCEEDED' });
                return false;
              }
              admitted++;
              return true;
            }, false),
            check: checks.builtIn,
            stringify: bridgeJson.stringify,
            parse: bridgeJson.parse,
            start: realmMembrane.wrap(
              (requestJson: string, resolve: (responseJson: string) => void, reject: (error: unknown) => void) => {
                if (admitted <= 0) {
                  resolve(
                    encodeToolBridgeFailure('ToolLimitError', limitMessage, 'MAX_TOOL_CALLS_EXCEEDED', maxPayloadBytes),
                  );
                  return;
                }
                admitted--;
                // (From a job of the host, not from here, a job of the script: see ../script-jobs)
                void Promise.resolve(requestJson)
                  .then(hostToolBridge)
                  .then(
                    (responseJson) => jobs.settle(() => resolve(responseJson)),
                    (reason: unknown) => {
                      const error = createSafeError(reason instanceof Error ? reason.message : 'Tool bridge failed');
                      jobs.settle(() => reject(error));
                    },
                  );
              },
              false,
            ),
          },
          writable: false,
          configurable: true, // allow deletion after capture
          enumerable: false,
        });

        const bridgeInitScript = compileSandboxScript(`
          (function() {
            var bridge = __host_callToolBridge__;
            var countCall = bridge && bridge.count;
            var startCall = bridge && bridge.start;
            var stringify = bridge && bridge.stringify;
            var parse = bridge && bridge.parse;
            var hasOwn = Object.prototype.hasOwnProperty;
            var RealmPromise = Promise;
            var promiseThen = Promise.prototype.then;
            var settled = Promise.resolve();
            var reflectApply = Reflect.apply;
            var defineProperty = Object.defineProperty;
            var isArray = Array.isArray;
            var ErrorOf = Error;
            var StringOf = String;
            var stringValueOf = String.prototype.valueOf;
            var numberValueOf = Number.prototype.valueOf;
            var charCodeAt = String.prototype.charCodeAt;
            var maxBytes = ${numericLiteral('toolBridge.maxPayloadBytes', maxPayloadBytes)};
            var limitMessage = ${JSON.stringify(limitMessage)};

            // Tool calls whose host bridge has not been started yet.
            var pending = [];
            var scheduled = false;
            function startPending() {
              scheduled = false;
              var calls = pending;
              pending = [];
              for (var i = 0; i < calls.length; i++) {
                try {
                  startCall(calls[i].request, calls[i].resolve, calls[i].reject);
                } catch (e) {
                  calls[i].reject(e);
                }
              }
            }

            // A promise of this realm for the bridge's response, with the host bridge started from
            // a microtask instead of from where the script is. A script can call a tool with the
            // stack nearly full; started there, the host's async bridge failed halfway and left a
            // rejected HOST promise that Node.js kept listed as unhandled, which ends the process.
            function callBridge(requestJson) {
              return new RealmPromise(function (resolve, reject) {
                // Scheduled before it is queued: if this cannot finish because the stack is full,
                // nothing is left in the queue for a later flush to start on the script's behalf.
                if (!scheduled) {
                  reflectApply(promiseThen, settled, [startPending]);
                  scheduled = true;
                }
                pending[pending.length] = { request: requestJson, resolve: resolve, reject: reject };
              });
            }

            // Remove global handle after capture (defense-in-depth)
            try { delete globalThis.__host_callToolBridge__; } catch (e) { /* ignore */ }

            // Whether a payload is larger than the limit in UTF-8 bytes, as the host counts it. A code
            // unit is 1 to 3 bytes (a surrogate pair is 4), so only lengths in between are counted.
            function exceedsPayloadLimit(str) {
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

            function makeError(message, name) {
              var err = new ErrorOf(message);
              // Defined, not assigned: Error.prototype may be frozen
              if (name) defineProperty(err, 'name', { value: name, writable: true, enumerable: true, configurable: true });
              return err;
            }

            // Whether a value has the internal slot that a built-in's valueOf reads.
            function hasSlot(valueOf, value) {
              try {
                reflectApply(valueOf, value, []);
                return true;
              } catch (e) {
                return false;
              }
            }

            // The length of a text as JSON.stringify writes it, quotes and escapes included
            function quotedLength(text) {
              var length = 2;
              for (var i = 0; i < text.length; i++) {
                var code = reflectApply(charCodeAt, text, [i]);
                if (code === 34 || code === 92 || code === 8 || code === 9 || code === 10 || code === 12 || code === 13) length += 2;
                else if (code < 32) length += 6;
                else if (code < 0xd800 || code > 0xdfff) length += 1;
                else {
                  var next = code <= 0xdbff && i + 1 < text.length ? reflectApply(charCodeAt, text, [i + 1]) : 0;
                  if (next >= 0xdc00 && next <= 0xdfff) {
                    length += 2;
                    i++;
                  } else length += 6;
                }
              }
              return length;
            }

            // The JSON text of a value, given up as soon as it would be longer than limit bytes.
            // A value referenced many times is written as many times, so the text can be far longer
            // than the value is large. What each member adds is counted as JSON.stringify writes it,
            // and the count is a lower bound of its UTF-8 bytes (a code unit is at least one byte,
            // an escape only adds), so a value whose text is within the limit is never given up.
            // The members JSON.stringify visits are counted as well, also those it leaves out (a
            // function, undefined): at most as many as the limit has bytes.
            var TOO_LARGE = {};
            function stringifyWithin(value, limit) {
              var bytes = 0;
              var visits = 0;
              var root = true;
              return stringify(value, function (key, member) {
                if (++visits > limit) throw TOO_LARGE;
                if (visits % ${MEMBERS_PER_TICK} === 0) tick();
                // A String or Number object is written as what it converts to; converted here, the
                // way JSON.stringify converts it and once, so the count is of what is written.
                // (An array is neither)
                if (member !== null && typeof member === 'object' && !isArray(member)) {
                  if (hasSlot(stringValueOf, member)) member = StringOf(member);
                  else if (hasSlot(numberValueOf, member)) member = +member;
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
                  // An element of an array is written, as null if nothing else; a member of an
                  // object that is written has its key in front of it.
                  if (isArray(this)) added = added || 4;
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

            var tick = globalThis[${JSON.stringify(REALM_TICK_FN)}];
            // Before a call that can take long, as long texts are measured, written and read (see RealmDeadlineChecks.builtIn)
            var check = bridge && bridge.check;
            return function __safe_callTool(toolName, args, options) {
              // Thrown, not a rejected promise: that would not end the built-in this is called from (see ../realm-checked-built-ins)
              check(true);
              return callTool(toolName, args, options);
            };
            async function callTool(toolName, args, options) {
              if (typeof startCall !== 'function' || typeof countCall !== 'function') {
                throw makeError('Tool bridge is not available', 'Error');
              }

              // Counted here, where the call is made and before anything is done with it: a call
              // that is refused below counts as well, the first maxToolCalls calls are the only ones
              // that can run, also when several are made before any of them is started, and a call
              // over the limit costs nothing.
              if (countCall() !== true) {
                throw makeError(limitMessage, 'ToolLimitError');
              }

              // callTool options: only { throwOnError: false } changes behavior. Tool failures
              // then resolve to { success: false, error }; the enclave's own refusals still throw.
              var throwOnError = true;
              if (options !== undefined && options !== null) {
                if (typeof options !== 'object') {
                  throw makeError('callTool options must be an object', 'TypeError');
                }
                throwOnError = options.throwOnError !== false;
              }
              if (typeof toolName !== 'string' || !toolName) {
                throw makeError('Tool name must be a non-empty string', 'TypeError');
              }
              if (typeof args !== 'object' || args === null || isArray(args)) {
                throw makeError('Tool arguments must be an object', 'TypeError');
              }

              // Defense-in-depth: ensure JSON-serializable input. The text is written within the
              // payload limit (see stringifyWithin), so what is done before the request is
              // measured is in proportion to the limit.
              var sanitizedArgs;
              try {
                sanitizedArgs = parse(stringifyWithin(args, maxBytes));
              } catch (e) {
                // (Throws again where the time is over)
                tick();
                if (e === TOO_LARGE) {
                  throw makeError('Tool request exceeds maximum size (' + maxBytes + ' bytes)', 'RangeError');
                }
                throw makeError('Tool arguments must be JSON-serializable', 'TypeError');
              }

              var requestJson;
              try {
                requestJson = stringify({ v: 1, tool: toolName, args: sanitizedArgs });
              } catch (e) {
                throw makeError('Tool request must be JSON-serializable', 'TypeError');
              }

              if (exceedsPayloadLimit(requestJson)) {
                throw makeError('Tool request exceeds maximum size (' + maxBytes + ' bytes)', 'RangeError');
              }

              var responseJson = await callBridge(requestJson);
              if (typeof responseJson !== 'string') {
                throw makeError('Tool bridge returned invalid response', 'Error');
              }
              // The host refuses an oversized response as a tool failure; this check only backs it
              // up, and reports the same way so { throwOnError: false } resolves it to a result.
              if (exceedsPayloadLimit(responseJson)) {
                var tooLarge = 'Tool response exceeds maximum size (' + maxBytes + ' bytes)';
                if (!throwOnError) {
                  return {
                    __proto__: null,
                    success: false,
                    error: {
                      __proto__: null,
                      name: 'RangeError',
                      message: tooLarge,
                      toolName: toolName,
                      code: 'TOOL_BRIDGE_RESPONSE_TOO_LARGE',
                    },
                  };
                }
                throw makeError(tooLarge, 'RangeError');
              }

              var response;
              try {
                response = parse(responseJson);
              } catch (e) {
                throw makeError('Tool bridge returned invalid JSON', 'Error');
              }

              if (!response || typeof response !== 'object' || isArray(response) || response.v !== 1) {
                throw makeError('Tool bridge returned invalid response', 'Error');
              }

              if (response.ok === true) {
                var value = hasOwn.call(response, 'value') ? response.value : undefined;
                return throwOnError ? value : { __proto__: null, success: true, data: value };
              }

              if (response.ok === false && response.error) {
                var msg = (typeof response.error.message === 'string') ? response.error.message : 'Tool call failed';
                var name = (typeof response.error.name === 'string') ? response.error.name : 'Error';
                if (!throwOnError && response.error.toolError === true) {
                  var info = { __proto__: null, name: name, message: msg, toolName: toolName };
                  if (typeof response.error.code === 'string') info.code = response.error.code;
                  return { __proto__: null, success: false, error: info };
                }
                throw makeError(msg, name);
              }

              throw makeError('Tool bridge returned invalid response', 'Error');
            }
          })()
        `);

        // The script gets a function of its own realm, frozen, like the other runtime helpers
        // above; it returns a promise of that realm. Nothing of the host is in it to keep behind
        // a membrane (the two host functions it closes over are wrapped by the realm's half),
        // and a membrane around it would treat a function of the script's realm, and every
        // method read off it or off its promise, as host code.
        //
        // The realm's half wraps it for the stack reserve: a call with the stack nearly full
        // fails where it is made, with a RangeError of the realm, before the bridge has counted
        // or queued anything.
        const realmCallTool = realmMembrane.wrap(
          bridgeInitScript.runInContext(baseSandbox) as (...args: unknown[]) => unknown,
          true,
        );
        Object.defineProperty(realmCallTool, 'name', { value: '__safe_callTool', configurable: true });
        Object.defineProperty(realmCallTool, 'length', { value: 3, configurable: true });
        Object.defineProperty(baseSandbox, '__safe_callTool', {
          value: Object.freeze(realmCallTool),
          writable: false,
          configurable: false,
          enumerable: true,
        });

        // Best-effort cleanup if init script couldn't delete it for any reason.
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          delete (baseSandbox as any).__host_callToolBridge__;
        } catch {
          // ignore
        }
      }

      // Add safe runtime functions to the isolated context as non-writable, non-configurable
      // Security: Prevents runtime override attacks on __safe_* functions
      // Note: 'Object' is installed last, by installSafeObject (with SafeObject)
      for (const [key, value] of Object.entries(safeRuntime)) {
        // Skip what is already defined (the string-mode __safe_callTool above). The direct-mode
        // tool call function is a host function behind a secure proxy: it goes through the airlock.
        if (key in baseSandbox) continue;
        Object.defineProperty(baseSandbox, key, {
          value: airlock.toRealm(value),
          writable: false,
          configurable: false,
          enumerable: true,
        });
      }

      // Add user-provided globals (if any)
      // Security: Wrap ALL custom globals with secure proxy to prevent prototype chain attacks
      // This blocks access to __proto__, constructor, and other dangerous properties
      // SECURITY: Use enumerable: false to prevent Object.assign({}, this) from copying globals
      // This blocks Vector 380 (Bridge-Serialized State Reflection) attack
      // SECURITY: functions are wrapped too, with the global-function gate, so no call into a host
      // function bypasses the limits or hands an unsanitized host value to the script.
      // SECURITY: what the script holds is never the secure proxy itself (a host Proxy with host
      // traps) but a proxy of its own realm in front of it (see ../realm-airlock), which also makes
      // every value from `globals` read-only, as in the double VM.
      const blockedReflectMethods = realmReflectBlockedMethods(this.securityLevel);
      if (config.globals) {
        for (const [key, value] of Object.entries(config.globals)) {
          // Only proxy objects and functions, primitives are safe as-is
          const wrappedValue =
            value !== null && (typeof value === 'object' || typeof value === 'function')
              ? airlock.toRealm(
                  createSecureProxy(value as object, {
                    levelConfig: executionContext.secureProxyConfig,
                    callGate: globalFunctionGate,
                    exposeToSandbox: airlock.toRealm,
                    ownedBySandbox: airlock.isRealmValue,
                    heldBySandbox: airlock.isAirlockProxy,
                  }),
                )
              : value;
          // Under its own name and under the name the transformer gives it
          for (const name of [key, `__safe_${key}`]) {
            // (The `Reflect` of a level that has one is the realm's, installed below)
            if (name === 'Reflect' && blockedReflectMethods !== undefined) continue;
            // (A built-in that is measured makes room for a value of the host, like the realm's own)
            const measured = name === key && Object.getOwnPropertyDescriptor(baseSandbox, name)?.configurable;
            if (name in baseSandbox && !measured) continue;
            Object.defineProperty(baseSandbox, name, {
              value: wrappedValue,
              writable: false,
              configurable: false,
              enumerable: false,
            });
          }
        }
      }

      // Tool namespaces (`mail.list(args)`): realm-local objects whose methods call the gated
      // __safe_callTool, so they are counted, limited and sanitized like any other tool call.
      if (executionContext.toolNamespaces?.length) {
        const callTool = (baseSandbox as Record<string, unknown>)['__safe_callTool'];
        for (const binding of buildToolNamespaceBindings(
          installToolNamespaces,
          callTool,
          executionContext.toolNamespaces,
        )) {
          for (const name of [binding.name, `__safe_${binding.name}`]) {
            // (A function of the runtime keeps its name: the script reads the namespace under its plain one)
            if (name !== binding.name && name in baseSandbox) continue;
            Object.defineProperty(baseSandbox, name, {
              value: binding.value,
              writable: false,
              configurable: false,
              enumerable: false,
            });
          }
        }
      }

      // Add __safe_console with rate limiting to prevent I/O flood attacks
      // Security: Limits total output bytes and call count
      // Note: The agentscript transformer converts `console` → `__safe_console` in whitelist mode
      // Skip if user already provided console via globals (already added with the __safe_ prefix above)
      if (!('__safe_console' in baseSandbox)) {
        const consoleStats: ConsoleStats = { totalBytes: 0, callCount: 0 };
        Object.defineProperty(baseSandbox, '__safe_console', {
          value:
            handlerConsole ??
            installConsole?.(
              realmMembrane.wrap(
                createHostConsoleWriter(
                  createSafeConsole(
                    {
                      maxConsoleOutputBytes: config.maxConsoleOutputBytes,
                      maxConsoleCalls: config.maxConsoleCalls,
                    },
                    consoleStats,
                    checks,
                  ),
                ),
                true,
              ),
              ['log', 'error', 'warn', 'info'],
            ),
          writable: false,
          configurable: false,
          enumerable: false,
        });
      }

      // Runtime half of "AgentScript has no regular expressions", as in the double VM: with a realm
      // allowlist that does not name RegExp, nothing in the realm can run one. The validator alone
      // cannot see every way a script reaches a method that compiles its argument into a pattern.
      // After the trusted scripts above have captured what they use, and while the realm's Object
      // still has the methods the backstop uses (they are neutralized next). Not optional.
      const realmAllowlist = executionContext.realmGlobalAllowlist;
      if (realmAllowlist && !realmAllowlist.includes('RegExp')) {
        compileSandboxScript(REALM_REGEX_BACKSTOP_SOURCE, { filename: 'realm-regex-backstop.js' }).runInContext(
          baseSandbox,
        );
      }

      // Defense-in-depth: neutralize dangerous methods on the intrinsic Object constructor
      // This must run AFTER all bootstrap/patching but BEFORE user code
      try {
        INTRINSIC_OBJECT_NEUTRALIZATION_SCRIPT.runInContext(baseSandbox);
      } catch {
        /* defense-in-depth */
      }

      // The prototype of plain objects takes no new property from here on (see the script). After
      // everything above, which may still have had something to put there, and not optional: a
      // failure ends the execution.
      CLOSE_OBJECT_PROTOTYPE_SCRIPT.runInContext(baseSandbox);
      realmChecks.intoBuiltIns(checks.builtIn, collections, realmAccounting as RealmAccounting);
      // The Reflect global of a level that has one: the realm's own namespace without the
      // methods the level does not get. (STRICT has none; removeDangerousGlobals deletes it.)
      // Installed after the scripts above: they capture the realm's own Reflect.apply, which the
      // namespace of SECURE does not have, and the last of them puts the deadline check into the methods.
      if (blockedReflectMethods !== undefined) {
        Object.defineProperty(baseSandbox, 'Reflect', {
          value: createSafeReflect(blockedReflectMethods, realmAccounting as RealmAccounting),
          writable: false,
          configurable: false,
          enumerable: true,
        });
      }
      // Where no AgentScript validator keeps a script off them, the built-in prototypes are frozen
      freezePrototypes?.();

      // The last setup steps, once the trusted scripts above have captured the intrinsics they need
      // and before any script code runs.
      //
      // 1. Detach the realm's global object from the realm's Object.prototype. Its members are
      //    otherwise in scope as bare identifiers too: `constructor` is the realm's real Object
      //    (not the safe one installed below), `__lookupGetter__` a way around the membrane.
      detachGlobalPrototype();
      // 2. The safe Object global.
      Object.defineProperty(baseSandbox, 'Object', {
        value: realmRuntime.createSafeObject(),
        writable: false,
        configurable: false,
        enumerable: true,
      });
      // 3. Remove the dangerous globals from the sandbox realm.
      removeDangerousGlobals(baseSandbox, this.securityLevel);

      // Store context reference for disposal
      // Note: Each execute() call creates a fresh context for isolation
      // The stored reference is only used by dispose() for cleanup
      this.context = baseSandbox;

      // Wrap code in async IIFE to handle top-level await
      // Use string concatenation instead of template literals to avoid code injection patterns
      // A strict-mode function, called plainly: `this` is undefined in it and in __ag_main (in
      // sloppy mode a plain call binds `this` to the realm's global object), writes to read-only
      // properties throw instead of being dropped, and `arguments.callee` is unavailable.
      const wrappedCode =
        START_OF_MAIN +
        'async function () {\n"use strict";\n' +
        code +
        '\nreturn typeof __ag_main === "function" ? await __ag_main() : undefined;\n' +
        '});';

      // Compile script
      const script = compileSandboxScript(wrappedCode, {
        filename: 'agentscript.js',
      });

      // The last thing before the script: what the set-up keeps in collections of this realm is not the script's
      (realmAccounting as RealmAccounting).countCollections();

      // Execute script with timeout
      // Note: codeGeneration is set in createContext(), not runInContext()
      const start = (): Promise<{ readonly value: unknown }> =>
        jobs.start((timeout) => script.runInContext(baseSandbox, { timeout, breakOnSigint: true }) as unknown, checks);

      // Wait for result. (A refusal of the second total ends the run where it happens: nothing of the host starts after it)
      const { value } = await (memoryTracker
        ? memoryTracker.untilHandedOver(start, () => {
            executionContext.aborted = true;
          })
        : start());
      const endRefusal = chargeAtEnd(memoryTracker, realmAccounting);
      // Reading the result runs the script's getters: a refusal during that read fails the run
      const refusalsBeforeRead = memoryTracker?.getRefusalCount() ?? 0;
      const read = new ReadOfResult((config.memoryLimit ?? 0) > 0);

      // Update stats
      stats.duration = Date.now() - startTime;
      stats.endTime = Date.now();

      // Capture memory usage if tracking was enabled
      if (memoryTracker) {
        const memSnapshot = memoryTracker.getSnapshot();
        stats.memoryUsage = memSnapshot.peakTrackedBytes;
      }

      // A refusal by the end-of-run charge reaches no script: the run fails as with an uncaught one
      if (endRefusal !== undefined) {
        return {
          success: false,
          error: memoryLimitFailure(endRefusal),
          stats,
        };
      }

      // STRICT/SECURE: Fail closed on recorded policy violations even if user code caught them.
      if (isStrictOrSecure && policyViolation.type) {
        return {
          success: false,
          error: {
            name: 'SecurityViolationError',
            message: 'Blocked operation: security policy violation',
            code: 'SECURITY_VIOLATION',
            data: { type: policyViolation.type },
          },
          stats,
        };
      }

      // SECURITY FIX (Vector 340): Check serialized size of return value BEFORE returning.
      // Attacks can create structures with many references to the same large string that
      // appear small in memory (strings are shared by reference) but explode during
      // JSON serialization when each reference becomes a full copy.
      // Example: 500 refs × 5 copies × 10KB = 25MB serialized from ~20KB in-memory
      if (config.memoryLimit && config.memoryLimit > 0 && value !== undefined) {
        // Use memory limit as serialization limit (or a reasonable cap)
        // This prevents the serialization size from exceeding what we'd allow in memory
        const maxSerializedBytes = Math.min(config.memoryLimit, 50 * 1024 * 1024); // Cap at 50MB
        const sizeCheck = jobs.read(value, () =>
          checkSerializedSize(value, maxSerializedBytes, {
            mapsAsEntries: true,
            unwrap: unwrapHostValue,
            read: read.member,
          }),
        );

        if (!sizeCheck.ok) {
          // Measuring reads the result too: a getter that was refused then is what the run fails with
          const refusal = chargeAfterRead(memoryTracker, realmAccounting, refusalsBeforeRead);
          if (!refusal) read.throwRefusal();
          return {
            success: false,
            error: refusal
              ? memoryLimitFailure(refusal)
              : {
                  name: 'MemoryLimitError',
                  message: `Return value serialization would exceed memory limit: ${sizeCheck.error}`,
                  code: 'SERIALIZATION_LIMIT_EXCEEDED',
                },
            stats,
          };
        }
      }

      // Sanitize the return value to convert Error objects to { name, message } format
      // This prevents Error objects from serializing to {} and provides useful error info
      // Use security-config-backed values, capped (depth: at most 50, properties: at most 1000).
      // A lower configured limit is the limit: it is never raised. Defaults first, so an unset
      // value is not NaN.
      const depthDefaulted = config.maxSanitizeDepth ?? 20;
      const propsDefaulted = config.maxSanitizeProperties ?? 100;
      const clampedDepth = Math.min(50, depthDefaulted);
      const clampedProperties = Math.min(1000, propsDefaulted);
      const sanitizedValue = jobs.read(value, () =>
        sanitizeValue(value, {
          maxDepth: clampedDepth,
          maxProperties: clampedProperties,
          allowDates: true,
          allowErrors: true,
          // A value of the host that the script returns is read through its target.
          unwrap: unwrapHostValue,
          mapsAsEntries: true,
          read: read.member,
        }),
      );

      const readRefusal = chargeAfterRead(memoryTracker, realmAccounting, refusalsBeforeRead);
      if (memoryTracker) stats.memoryUsage = memoryTracker.getSnapshot().peakTrackedBytes;
      if (readRefusal !== undefined) {
        return {
          success: false,
          error: memoryLimitFailure(readRefusal),
          stats,
        };
      }
      read.throwRefusal();

      return {
        success: true,
        value: sanitizedValue as T,
        stats,
      };
    } catch (failure: unknown) {
      // What the script threw, as text (see ../thrown-value): nothing below reads the thrown
      // value itself, which may be any object of the sandbox.
      const { error, thrown, isMemoryLimit } = jobs.readFailure(failure, (reason) =>
        describeFailure(reason, memoryTracker, realmAccounting),
      );

      // Update stats
      stats.duration = Date.now() - startTime;
      stats.endTime = Date.now();

      // Capture memory usage even on error
      if (memoryTracker) {
        const memSnapshot = memoryTracker.getSnapshot();
        stats.memoryUsage = memSnapshot.peakTrackedBytes;
      }

      // The run was ended by the host: see `ScriptJobs.refusal`
      if (error !== undefined && error === jobs.refusal) {
        const { name, message } = jobs.refusal;
        return { success: false, error: { name, message, code: 'EXECUTION_ABORTED' }, stats };
      }

      // The memory limit: the host error itself, or the safe error that replaces it wherever it
      // would otherwise have reached the sandbox realm. The safe error only counts where the
      // tracker did refuse an allocation: a script can throw an object that says the same about
      // itself. The figures are the tracker's.
      if (isMemoryLimit) {
        const snapshot = memoryTracker?.getSnapshot();
        return {
          success: false,
          error: {
            name: 'MemoryLimitError',
            message: thrown.message ?? 'Memory limit exceeded',
            code: 'MEMORY_LIMIT_EXCEEDED',
            data: {
              usedBytes: error instanceof MemoryLimitError ? error.usedBytes : (snapshot?.trackedBytes ?? 0),
              limitBytes: error instanceof MemoryLimitError ? error.limitBytes : (config.memoryLimit ?? 0),
            },
          },
          stats,
        };
      }

      // A thrown string is the message itself: the loop iteration limit and the cooperative
      // deadline both throw one, so that the value a script can catch is inert.
      if (typeof error === 'string') {
        return {
          success: false,
          error: {
            name: 'VMExecutionError',
            message: thrown.message ?? '',
            code: 'VM_EXECUTION_ERROR',
          },
          stats,
        };
      }

      // Determine whether to sanitize stack traces based on config
      // Default to true for backwards compatibility if not explicitly set
      const shouldSanitize = config.sanitizeStackTraces ?? true;

      return {
        success: false,
        error: {
          name: thrown.name || 'VMExecutionError',
          message: thrown.message || THROWN_WITHOUT_MESSAGE,
          stack: sanitizeStackTrace(thrown.stack, shouldSanitize),
          code: 'VM_EXECUTION_ERROR',
        },
        stats,
      };
    } finally {
      // The execution is over, whichever way: nothing the script left behind runs on from here
      try {
        deadlineChecks?.end();
      } catch {
        // The realm is gone
      }
      jobs.close();
    }
  }

  /**
   * Dispose the VM context and cleanup resources
   */
  dispose(): void {
    // VM contexts are garbage collected automatically
    this.context = undefined;
  }
}
