/**
 * Inner Iframe Bootstrap Generator
 *
 * Generates the HTML/JS content for the inner iframe where user code executes.
 * This is the innermost sandbox: it contains the safe runtime, prototype
 * hardening, frozen globals, and the user code itself.
 *
 * Communication with the outer iframe is via postMessage only.
 *
 * @packageDocumentation
 */

import { buildIframeDocument, escapeScriptText, safeJsonStringify, type IframeDocument } from './iframe-html-builder';
import { MAX_TOOL_NAME_LENGTH } from './iframe-protocol';
import { MAX_TOOL_ARGUMENT_DEPTH } from './host-boundary';
import { isBindableName } from '../utils/global-names';
import { numberLiteral } from '../utils/numeric-option';
import type { SerializedIframeConfig } from '../types';

/** What a script gets when it runs a regular expression in a realm that has none. */
export const REGEXP_REFUSED_MESSAGE = 'Regular expressions are not available in this sandbox';

/** What a script gets when it uses a connection object of a realm that has none. */
export const CONNECTION_REFUSED_MESSAGE = 'Network connections are not available in this sandbox';

/** What a script gets when it uses the document of the frame it runs in. */
export const DOCUMENT_REFUSED_MESSAGE = 'The document of this sandbox frame is not available';

/** What a script gets when it calls a function that compiles source text. */
export const SOURCE_COMPILER_REFUSED_MESSAGE = 'Code cannot be compiled from a string in this sandbox';

/** Error code of a run whose sandbox could not be set up; the script was not started. */
export const SANDBOX_SETUP_FAILED_CODE = 'SANDBOX_SETUP_FAILED';

/** The runtime helpers the script reaches through the membrane, by the names transformed code calls. */
const WRAPPED_HELPER_NAMES = [
  '__safe_callTool',
  '__safe_forOf',
  '__safe_for',
  '__safe_while',
  '__safe_doWhile',
  '__safe_parallel',
];

/** Bytes a new entry of a script's Set or Map is charged, as in @enclave-vm/core. */
const COLLECTION_ENTRY_BYTES = 16;

export interface InnerIframeBootstrapOptions {
  userCode: string;
  config: SerializedIframeConfig;
  requestId: string;
}

/**
 * Generate the inner iframe document: its HTML, and the hash that names its script in a policy
 */
export function generateInnerIframeDocument(options: InnerIframeBootstrapOptions): IframeDocument {
  const { userCode, config, requestId } = options;

  const script = generateInnerIframeScript(userCode, config, requestId);
  return buildIframeDocument(script, { title: 'Enclave Inner Sandbox' });
}

/**
 * The names the host configured for the script (custom globals and tool namespaces) that become
 * parameters of the function the script runs in. See the "Execute User Code" section.
 */
function scriptBindingNames(config: SerializedIframeConfig): string[] {
  const names = [...Object.keys(config.globals ?? {}), ...(config.toolNamespaces ?? []).map((ns) => ns.name)];
  return names.filter((name, index) => isBindableName(name) && names.indexOf(name) === index);
}

function generateInnerIframeScript(userCode: string, config: SerializedIframeConfig, requestId: string): string {
  const blockedProperties = safeJsonStringify(config.blockedProperties);
  const throwOnBlocked = config.throwOnBlocked;
  // Every limit is written as the text of a number, or not at all: see numberLiteral
  const timeout = numberLiteral('timeout', config.timeout);
  const maxIterations = numberLiteral('maxIterations', config.maxIterations);
  const maxToolCalls = numberLiteral('maxToolCalls', config.maxToolCalls);
  const memoryLimit = numberLiteral('memoryLimit', config.memoryLimit);
  const maxConsoleCalls = numberLiteral('maxConsoleCalls', config.maxConsoleCalls);
  const maxConsoleOutputBytes = numberLiteral('maxConsoleOutputBytes', config.maxConsoleOutputBytes);
  const maxSanitizeDepth = numberLiteral('maxSanitizeDepth', config.maxSanitizeDepth);
  const maxSanitizeProperties = numberLiteral('maxSanitizeProperties', config.maxSanitizeProperties);
  const bindingNames = scriptBindingNames(config);

  return `
"use strict";
(function() {
  var requestId = ${safeJsonStringify(requestId)};
  var aborted = false;
  var startTime = Date.now();
  // The deadline uses the monotonic clock (captured before STRICT removes performance), so a
  // system clock change during a tool call cannot move it.
  var _monotonicNow = performance.now.bind(performance);
  var deadlineStart = _monotonicNow();
  var timeout = ${timeout};
  var toolCallCount = 0;
  var iterationCount = 0;
  var consoleCalls = 0;
  var consoleOutputBytes = 0;

  // Pending tool call resolvers: callId -> { resolve, reject }
  var pendingToolCalls = {};

  // The window this frame reports to, and the built-ins this code calls while a script runs:
  // taken now, before the realm is reduced and before anything the host configured has a name.
  var outerWindow = window.parent;
  var _defineProperty = Object.defineProperty;
  var _freeze = Object.freeze;
  var _hasOwnProperty = Object.prototype.hasOwnProperty;
  var _ReflectOwnKeys = Reflect.ownKeys;
  var _charCodeAt = String.prototype.charCodeAt;
  var _ErrorConstructor = Error;

  // A step of the setup that did not take effect. The script is not started then: a sandbox
  // that is missing one of its measures is not the sandbox the host asked for.
  var setupFailure = null;
  function failSetup(what) {
    if (setupFailure === null) setupFailure = what;
  }

  // ============================================================
  // Safe Error
  // ============================================================
  // An error of the sandbox: frozen, without a stack, and with own "constructor" and "__proto__"
  // properties that are null. Making one costs the same whatever the script has done: it uses
  // only built-ins taken above, never one the script's realm has had replaced.
  function createSafeError(message, name) {
    var error = new _ErrorConstructor(message);
    // An own property: Error.prototype is frozen, so plain assignment would throw in strict mode.
    try { _defineProperty(error, 'name', { value: name || 'Error', writable: false, configurable: false, enumerable: false }); }
    catch(e) { try { error.name = name || 'Error'; } catch(e2) {} }
    try {
      _defineProperty(error, 'constructor', { value: null, writable: false, configurable: false, enumerable: false });
      _defineProperty(error, '__proto__', { value: null, writable: false, configurable: false, enumerable: false });
      _defineProperty(error, 'stack', { value: undefined, writable: false, configurable: false, enumerable: false });
    } catch(e) {}
    try { _freeze(error); } catch(e) {}
    return error;
  }

  // ============================================================
  // Secure Proxy
  // ============================================================

  // Save built-in references BEFORE they get neutralized/replaced
  var _getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  var _ReflectGet = Reflect.get;
  var _ReflectSet = Reflect.set;
  var _ReflectHas = Reflect.has;
  var _ReflectConstruct = Reflect.construct;
  var _proxyApply = Reflect.apply;
  var _proxyIsArray = Array.isArray;
  var _proxyCreate = Object.create;
  var _proxyFilter = Array.prototype.filter;
  var _bind = Function.prototype.bind;
  var _Proxy = Proxy;
  var _proxyString = String;
  // The membrane's own tables are read through these, never through methods a script can replace
  var _setHasMember = Set.prototype.has;
  var _weakMapGetEntry = WeakMap.prototype.get;
  var _weakMapSetEntry = WeakMap.prototype.set;
  var _weakSetHasMember = WeakSet.prototype.has;
  var _weakSetAddMember = WeakSet.prototype.add;
  var _WeakMap = WeakMap;

  var blockedPropertiesSet = new Set(${blockedProperties});
  var proxyCache = new WeakMap();
  // object -> (method -> wrapped bound method), so a member read twice is the same function
  var memberCache = new WeakMap();
  var membraneProxies = new WeakSet();

  // What a constructor answers for 'prototype' where a blocked read does not throw
  var INERT_PROTOTYPE = _freeze(_proxyCreate(null));

  // The functions of this realm that compile source text: refused, never handed out
  var sourceCompilers = new WeakSet([
    Function,
    (async function() {}).constructor,
    (function*() {}).constructor,
    (async function*() {}).constructor
  ]);
  if (typeof eval === 'function') _proxyApply(_weakSetAddMember, sourceCompilers, [eval]);

  function isBlockedName(propName) {
    return _proxyApply(_setHasMember, blockedPropertiesSet, [propName]);
  }

  function isSourceCompiler(value) {
    return _proxyApply(_weakSetHasMember, sourceCompilers, [value]);
  }

  function refuseCompiling() {
    throw createSafeError(${JSON.stringify(SOURCE_COMPILER_REFUSED_MESSAGE)}, 'TypeError');
  }

  // A write through the membrane: values it hands out are read-only
  function refuseChange(action, propName) {
    if (isBlockedName(propName)) {
      ${
        throwOnBlocked
          ? `throw createSafeError("Security violation: " + action + " '" + propName + "' is blocked.");`
          : `return false;`
      }
    }
    throw createSafeError(action + " '" + propName + "' is not allowed: values provided by the sandbox are read-only", 'TypeError');
  }

  var constructProbe = { construct: function() { return INERT_PROTOTYPE; } };
  function isConstructor(value) {
    try {
      _ReflectConstruct(new _Proxy(value, constructProbe), []);
      return true;
    } catch(e) {
      return false;
    }
  }

  // The proxy target: a fresh value of the same kind with no fixed properties of its own, so no
  // proxy invariant ever makes a trap answer with a raw value of the wrapped object
  function createShadow(obj) {
    if (typeof obj === 'function') {
      return isConstructor(obj) ? _proxyApply(_bind, function() {}, [null]) : () => {};
    }
    return _proxyIsArray(obj) ? [] : _proxyCreate(null);
  }

  // A call that returns a value the membrane guards (Math.valueOf() returns Math) returns its proxy
  function guardedResult(result) {
    if (result === null || (typeof result !== 'object' && typeof result !== 'function')) return result;
    var guarded = _proxyApply(_weakMapGetEntry, proxyCache, [result]);
    return guarded === undefined ? result : guarded;
  }

  function createSecureProxy(obj, depth) {
    if (depth === undefined) depth = 0;
    // Recursion backstop. Fail CLOSED: returning the raw target would leak an unwrapped
    // reference whose prototype chain reaches a Function constructor (the reported .bind-chain
    // escape). The cap (256) sits far above any legitimately-deep value so real data is never
    // rejected; the membrane is lazy so the value has no stack cost. It is NOT a security knob:
    // every level blocks the dangerous properties regardless of depth.
    if (depth > 256) {
      throw createSafeError('Security violation: secure-proxy recursion depth exceeded.');
    }
    if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) return obj;
    if (_proxyApply(_weakSetHasMember, membraneProxies, [obj])) return obj;
    var cached = _proxyApply(_weakMapGetEntry, proxyCache, [obj]);
    if (cached !== undefined) return cached;
    if (isSourceCompiler(obj)) return createSecureProxy(refuseCompiling, depth);

    var constructible = typeof obj === 'function' && isConstructor(obj);

    // A value read off obj, as the script gets it: a method bound to obj, every reference wrapped
    function wrapMember(value) {
      if (typeof value === 'function') {
        if (isSourceCompiler(value)) return createSecureProxy(refuseCompiling, depth + 1);
        var methods = _proxyApply(_weakMapGetEntry, memberCache, [obj]);
        if (methods === undefined) {
          methods = new _WeakMap();
          _proxyApply(_weakMapSetEntry, memberCache, [obj, methods]);
        }
        var member = _proxyApply(_weakMapGetEntry, methods, [value]);
        if (member === undefined) {
          member = createSecureProxy(_proxyApply(_bind, value, [obj]), depth + 1);
          _proxyApply(_weakMapSetEntry, methods, [value, member]);
        }
        return member;
      }
      return createSecureProxy(value, depth + 1);
    }

    function blockedAnswer(property) {
      return property === 'prototype' && constructible ? INERT_PROTOTYPE : undefined;
    }

    var proxy = new _Proxy(createShadow(obj), {
      get: function(shadow, property) {
        var propName = _proxyString(property);
        if (isBlockedName(propName)) {
          ${
            throwOnBlocked
              ? `throw createSafeError("Security violation: Access to '" + propName + "' is blocked.");`
              : `return blockedAnswer(property);`
          }
        }
        // The receiver is obj: an accessor that checks its receiver's internal slot rejects a Proxy
        return wrapMember(_ReflectGet(obj, property, obj));
      },
      set: function(shadow, property, value, receiver) {
        var propName = _proxyString(property);
        // An object whose prototype is this proxy gets its own property, as with an ordinary prototype
        if (receiver !== proxy && !isBlockedName(propName)) {
          return _ReflectSet(_proxyCreate(null), property, value, receiver);
        }
        return refuseChange('Setting', propName);
      },
      defineProperty: function(shadow, property) {
        return refuseChange('Defining', _proxyString(property));
      },
      deleteProperty: function(shadow, property) {
        return refuseChange('Deleting', _proxyString(property));
      },
      has: function(shadow, property) {
        return _ReflectHas(obj, property);
      },
      ownKeys: function() {
        var keys = _ReflectOwnKeys(obj);
        return _proxyApply(_proxyFilter, keys, [function(key) { return !isBlockedName(_proxyString(key)); }]);
      },
      getOwnPropertyDescriptor: function(shadow, property) {
        var propName = _proxyString(property);
        var descriptor = _getOwnPropertyDescriptor(obj, property);
        if (!descriptor) return undefined;
        if (isBlockedName(propName)) {
          ${
            throwOnBlocked
              ? `throw createSafeError("Security violation: Access to '" + propName + "' is blocked.");`
              : `return undefined;`
          }
        }
        var described = { __proto__: null, enumerable: descriptor.enumerable };
        if ('value' in descriptor) {
          described.value = wrapMember(descriptor.value);
          described.writable = descriptor.writable;
        } else {
          described.get = descriptor.get === undefined ? undefined : createSecureProxy(descriptor.get, depth + 1);
          described.set = descriptor.set === undefined ? undefined : createSecureProxy(descriptor.set, depth + 1);
        }
        // Only a property the shadow itself fixes (an array's length) may be described as fixed
        var fixed = _getOwnPropertyDescriptor(shadow, property);
        if (fixed && !fixed.configurable) {
          described.configurable = false;
          if ('value' in described) described.writable = fixed.writable;
        } else {
          described.configurable = true;
        }
        return described;
      },
      getPrototypeOf: function() { return null; },
      setPrototypeOf: function() { return false; },
      preventExtensions: function() { return false; },
      apply: function(shadow, thisArg, args) {
        return guardedResult(_proxyApply(obj, thisArg, args));
      },
      construct: function(shadow, args, newTarget) {
        return guardedResult(_ReflectConstruct(obj, args, newTarget === proxy ? obj : newTarget));
      }
    });

    _proxyApply(_weakSetAddMember, membraneProxies, [proxy]);
    _proxyApply(_weakMapSetEntry, proxyCache, [obj, proxy]);
    return proxy;
  }

  // ============================================================
  // Result Sanitizer (mirrors sanitizeValue in @enclave-vm/core)
  // ============================================================
  var _ReflectApply = Reflect.apply;
  var _isArray = Array.isArray;
  var _objectKeys = Object.keys;
  var _objectCreate = Object.create;
  var _objectGetPrototypeOf = Object.getPrototypeOf;
  var _numberIsFinite = Number.isFinite;
  var _mathFloor = Math.floor;
  var _String = String;
  var _Date = Date;
  var _Error = Error;
  var _WeakSet = WeakSet;
  var _weakSetHas = WeakSet.prototype.has;
  var _weakSetAdd = WeakSet.prototype.add;
  var _weakSetDelete = WeakSet.prototype.delete;
  var _dateGetTime = Date.prototype.getTime;
  var _regExpSourceGetter = _getOwnPropertyDescriptor(RegExp.prototype, 'source').get;
  // [flag, getter] in the order RegExp.prototype.flags lists them; each getter reads the internal slot.
  var _regExpFlagGetters = [
    ['d', 'hasIndices'], ['g', 'global'], ['i', 'ignoreCase'], ['m', 'multiline'],
    ['s', 'dotAll'], ['u', 'unicode'], ['v', 'unicodeSets'], ['y', 'sticky']
  ].map(function(pair) {
    var descriptor = _getOwnPropertyDescriptor(RegExp.prototype, pair[1]);
    return [pair[0], descriptor && descriptor.get];
  });
  var _mapSizeGetter = _getOwnPropertyDescriptor(Map.prototype, 'size').get;
  var _mapEntries = Map.prototype.entries;
  var _mapIteratorNext = _objectGetPrototypeOf(new Map().entries()).next;
  var _setSizeGetter = _getOwnPropertyDescriptor(Set.prototype, 'size').get;
  var _setValues = Set.prototype.values;
  var _setIteratorNext = _objectGetPrototypeOf(new Set().values()).next;
  var maxSanitizeDepth = ${maxSanitizeDepth};
  var maxSanitizeProperties = ${maxSanitizeProperties};

  // A builtin accepts a receiver only if it has the matching internal slot (a Date's time value,
  // a Map's entries), so this identifies the type without reading a property of the value.
  function hasBrand(builtin, value) {
    try { _ReflectApply(builtin, value, []); return true; }
    catch(e) { return false; }
  }

  // A value whose prototype is null or Object.prototype is not a Date, Map, Set or RegExp, so it
  // can skip hasBrand, which throws for every miss.
  function isPlainObject(value) {
    var prototype = _objectGetPrototypeOf(value);
    return prototype === null || _objectGetPrototypeOf(prototype) === null;
  }

  // RegExp.prototype.toString is generic: it reads source and flags off the value, which may
  // define its own accessors. Read both through the captured getters instead.
  function regExpToString(value) {
    var flags = '';
    for (var f = 0; f < _regExpFlagGetters.length; f++) {
      var getter = _regExpFlagGetters[f][1];
      if (getter && _ReflectApply(getter, value, [])) flags += _regExpFlagGetters[f][0];
    }
    return '/' + _ReflectApply(_regExpSourceGetter, value, []) + '/' + flags;
  }

  function isDangerousResultKey(key) {
    return key === '__proto__' || key === 'constructor';
  }

  function checkResultProperties(context) {
    if (context.propertyCount > maxSanitizeProperties) {
      throw createSafeError('Script result exceeds maximum properties (' + maxSanitizeProperties + ').');
    }
  }

  // Copy the script's return value into plain data that can be posted to the host: same limits and
  // conversions as @enclave-vm/core. A value it cannot convert fails the run.
  function sanitizeResult(value) {
    return sanitizeResultValue(value, 0, { propertyCount: 0, visited: new _WeakSet() });
  }

  function sanitizeResultValue(value, depth, context) {
    if (depth > maxSanitizeDepth) {
      throw createSafeError('Script result exceeds maximum depth (' + maxSanitizeDepth + ').');
    }
    checkResultProperties(context);

    if (value === null || value === undefined) return value;
    var type = typeof value;
    if (type === 'string' || type === 'number' || type === 'boolean') return value;
    if (type === 'bigint') return _String(value);
    if (type === 'function') throw createSafeError('Script result contains a function, which cannot be returned.');
    if (type === 'symbol') throw createSafeError('Script result contains a symbol, which cannot be returned.');

    if (_ReflectApply(_weakSetHas, context.visited, [value])) return '[Circular]';
    _ReflectApply(_weakSetAdd, context.visited, [value]);
    try {
      return copyResultObject(value, type, depth, context);
    } finally {
      // Only an object that contains itself is a cycle: a second reference elsewhere is copied again
      _ReflectApply(_weakSetDelete, context.visited, [value]);
    }
  }

  function copyResultObject(value, type, depth, context) {
    if (_isArray(value)) {
      var rawLength = _ReflectGet(value, 'length');
      var length = typeof rawLength === 'number' && _numberIsFinite(rawLength) && rawLength >= 0 ? _mathFloor(rawLength) : 0;
      context.propertyCount += length;
      checkResultProperties(context);
      var array = [];
      for (var index = 0; index < length; index++) {
        var item;
        try { item = _ReflectGet(value, index); } catch(e) { item = undefined; }
        array[index] = sanitizeResultValue(item, depth + 1, context);
      }
      return array;
    }

    var isPlain = isPlainObject(value);

    if (!isPlain && hasBrand(_dateGetTime, value)) return new _Date(_ReflectApply(_dateGetTime, value, []));

    if (value instanceof _Error) {
      // Copied into { name, message }: two properties, one level down. Counted here as the host
      // page counts them, so that a result this frame accepts is one the host accepts.
      if (depth + 1 > maxSanitizeDepth) {
        throw createSafeError('Script result exceeds maximum depth (' + maxSanitizeDepth + ').');
      }
      context.propertyCount += 2;
      checkResultProperties(context);
      var errorName = _ReflectGet(value, 'name');
      var errorMessage = _ReflectGet(value, 'message');
      return {
        name: typeof errorName === 'string' ? errorName : 'Error',
        message: typeof errorMessage === 'string' ? errorMessage : ''
      };
    }

    if (!isPlain && hasBrand(_regExpSourceGetter, value)) return regExpToString(value);

    // A Map as its [key, value] pairs, every key kept, as in @enclave-vm/core
    if (!isPlain && hasBrand(_mapSizeGetter, value)) {
      var pairs = [];
      var entries = _ReflectApply(_mapEntries, value, []);
      for (var step = _ReflectApply(_mapIteratorNext, entries, []); !step.done; step = _ReflectApply(_mapIteratorNext, entries, [])) {
        context.propertyCount++;
        pairs.push(sanitizeResultValue(step.value, depth + 1, context));
      }
      return pairs;
    }

    if (!isPlain && hasBrand(_setSizeGetter, value)) {
      var setCopy = [];
      var members = _ReflectApply(_setValues, value, []);
      for (var next = _ReflectApply(_setIteratorNext, members, []); !next.done; next = _ReflectApply(_setIteratorNext, members, [])) {
        context.propertyCount++;
        setCopy.push(sanitizeResultValue(next.value, depth + 1, context));
      }
      return setCopy;
    }

    if (type === 'object') {
      var objectCopy = _objectCreate(null);
      var keys = _objectKeys(value);
      context.propertyCount += keys.length;
      checkResultProperties(context);
      for (var k = 0; k < keys.length; k++) {
        if (isDangerousResultKey(keys[k])) continue;
        var propertyValue;
        try { propertyValue = _ReflectGet(value, keys[k]); } catch(e) { continue; }
        objectCopy[keys[k]] = sanitizeResultValue(propertyValue, depth + 1, context);
      }
      return objectCopy;
    }

    return _String(value);
  }

  // ============================================================
  // PostMessage Communication with Outer Iframe
  // ============================================================
  function sendToOuter(msg) {
    msg.__enclave_msg__ = true;
    msg.requestId = requestId;
    try {
      outerWindow.postMessage(msg, '*');
    } catch(e) { /* ignore */ }
  }

  // Listen for messages from outer iframe
  window.addEventListener('message', function(event) {
    if (event.source !== outerWindow) return;
    var data = event.data;
    if (!data || data.__enclave_msg__ !== true) return;
    if (data.requestId !== requestId) return;

    if (data.type === 'tool-response') {
      var pending = pendingToolCalls[data.callId];
      if (pending) {
        delete pendingToolCalls[data.callId];
        if (data.error) {
          // A failure of the tool itself resolves to { success: false, error } when the script
          // asked for { throwOnError: false }; refusals by the enclave still reject.
          if (!pending.throwOnError && data.toolError === true) {
            var info = {
              __proto__: null,
              name: typeof data.error.name === 'string' ? data.error.name : 'Error',
              message: typeof data.error.message === 'string' ? data.error.message : 'Tool call failed',
              toolName: pending.toolName
            };
            if (typeof data.error.code === 'string') info.code = data.error.code;
            pending.resolve({ __proto__: null, success: false, error: info });
          } else {
            pending.reject(createSafeError(data.error.message, data.error.name));
          }
        } else {
          pending.resolve(pending.throwOnError ? data.result : { __proto__: null, success: true, data: data.result });
        }
      }
    } else if (data.type === 'abort') {
      aborted = true;
      var pendingKeys = Object.keys(pendingToolCalls);
      for (var pk = 0; pk < pendingKeys.length; pk++) {
        var p = pendingToolCalls[pendingKeys[pk]];
        if (p && p.reject) {
          try { p.reject(createSafeError('Execution aborted', 'AbortError')); } catch(e) {}
        }
      }
      pendingToolCalls = {};
    }
  });

  // ============================================================
  // Safe Runtime Functions
  // ============================================================

  // Generate unique call IDs
  var callIdCounter = 0;
  function generateCallId() {
    return 'c-' + (++callIdCounter) + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  // Whether JSON data holds a value more than max levels down, counted as the host page counts
  // tool arguments: the arguments object is level 0, and a value of any kind has a level.
  function nestedDeeperThan(value, depth, max) {
    if (depth > max) return true;
    if (value === null || typeof value !== 'object') return false;
    if (_isArray(value)) {
      for (var i = 0; i < value.length; i++) {
        if (nestedDeeperThan(value[i], depth + 1, max)) return true;
      }
      return false;
    }
    var keys = _objectKeys(value);
    for (var k = 0; k < keys.length; k++) {
      if (nestedDeeperThan(value[keys[k]], depth + 1, max)) return true;
    }
    return false;
  }

  // callTool(name, args, options): only { throwOnError: false } changes behavior. Tool failures
  // then resolve to { success: false, error }; refusals by the enclave still throw.
  function __safe_callTool(toolName, args, options) {
    var throwOnError = true;
    if (options !== undefined && options !== null) {
      if (typeof options !== 'object') throw createSafeError('callTool options must be an object', 'TypeError');
      throwOnError = options.throwOnError !== false;
    }

    // As in @enclave-vm/core: once the timeout has passed (a tool call in progress is never cut
    // off), the script's next tool call is refused.
    if (aborted || _monotonicNow() - deadlineStart > timeout) throw createSafeError('Execution aborted');

    toolCallCount++;
    if (toolCallCount > ${maxToolCalls}) {
      throw createSafeError('Maximum tool call limit exceeded (${maxToolCalls}).');
    }

    // What the host page would refuse as a broken protocol is refused here first, as an error of
    // the call: a script that passes a bad name or bad arguments has made a mistake it can
    // catch, and the sandbox has not misbehaved.
    if (typeof toolName !== 'string' || !toolName) {
      throw createSafeError('Tool name must be a non-empty string', 'TypeError');
    }
    if (toolName.length > ${MAX_TOOL_NAME_LENGTH}) {
      throw createSafeError('Tool name must be at most ${MAX_TOOL_NAME_LENGTH} characters', 'TypeError');
    }
    if (typeof args !== 'object' || args === null || _isArray(args)) {
      throw createSafeError('Tool arguments must be an object', 'TypeError');
    }

    // Double sanitization
    var sanitizedArgs;
    try { sanitizedArgs = JSON.parse(JSON.stringify(args)); }
    catch(e) { throw createSafeError('Tool arguments must be JSON-serializable'); }
    // The copy is what is sent, so it is the copy that has to be an object.
    if (typeof sanitizedArgs !== 'object' || sanitizedArgs === null || _isArray(sanitizedArgs)) {
      throw createSafeError('Tool arguments must be an object', 'TypeError');
    }
    if (nestedDeeperThan(sanitizedArgs, 0, ${MAX_TOOL_ARGUMENT_DEPTH})) {
      throw createSafeError('Tool arguments are nested more than ${MAX_TOOL_ARGUMENT_DEPTH} levels deep');
    }

    var callId = generateCallId();

    return new Promise(function(resolve, reject) {
      pendingToolCalls[callId] = { resolve: resolve, reject: reject, throwOnError: throwOnError, toolName: toolName };
      sendToOuter({
        type: 'tool-call',
        callId: callId,
        toolName: toolName,
        args: sanitizedArgs
      });
    });
  }

  function* __safe_forOf(iterable) {
    var iterations = 0;
    for (var item of iterable) {
      if (aborted) throw createSafeError('Execution aborted');
      iterations++;
      iterationCount++;
      if (iterations > ${maxIterations}) {
        throw createSafeError('Maximum iteration limit exceeded (${maxIterations}).');
      }
      yield item;
    }
  }

  function __safe_for(init, test, update, body) {
    var iterations = 0;
    init();
    while (test()) {
      if (aborted) throw createSafeError('Execution aborted');
      iterations++;
      iterationCount++;
      if (iterations > ${maxIterations}) {
        throw createSafeError('Maximum iteration limit exceeded (${maxIterations}).');
      }
      body();
      update();
    }
  }

  function __safe_while(test, body) {
    var iterations = 0;
    while (test()) {
      if (aborted) throw createSafeError('Execution aborted');
      iterations++;
      iterationCount++;
      if (iterations > ${maxIterations}) {
        throw createSafeError('Maximum iteration limit exceeded (${maxIterations}).');
      }
      body();
    }
  }

  function __safe_doWhile(body, test) {
    var iterations = 0;
    do {
      if (aborted) throw createSafeError('Execution aborted');
      iterations++;
      iterationCount++;
      if (iterations > ${maxIterations}) {
        throw createSafeError('Maximum iteration limit exceeded (${maxIterations}).');
      }
      body();
    } while (test());
  }

  function __safe_concat(left, right) {
    if (typeof left === 'number' && typeof right === 'number') return left + right;
    var result = (left) + (right);
    return result;
  }

  function __safe_template(quasis) {
    var values = [];
    for (var i = 1; i < arguments.length; i++) values.push(arguments[i]);
    var result = quasis[0];
    for (var j = 0; j < values.length; j++) {
      result += String(values[j]) + quasis[j + 1];
    }
    return result;
  }

  function __safe_parallel(fns, options) {
    if (!Array.isArray(fns)) throw createSafeError('parallel requires an array of functions', 'TypeError');
    if (fns.length === 0) return Promise.resolve([]);
    if (fns.length > 100) throw createSafeError('Cannot execute more than 100 operations in parallel.');

    for (var i = 0; i < fns.length; i++) {
      if (typeof fns[i] !== 'function') throw createSafeError('Item at index ' + i + ' is not a function', 'TypeError');
    }

    var concurrency = Math.min(Math.max(1, (options && options.maxConcurrency) || 10), 20);
    var results = new Array(fns.length);
    var errors = [];
    var currentIndex = 0;

    function runNext() {
      return new Promise(function(resolve) {
        function step() {
          if (currentIndex >= fns.length) { resolve(); return; }
          if (aborted) { resolve(); return; }
          var index = currentIndex++;
          Promise.resolve().then(function() { return fns[index](); }).then(function(result) {
            results[index] = result;
            step();
          }).catch(function(error) {
            errors.push({ index: index, error: error });
            step();
          });
        }
        step();
      });
    }

    var workers = [];
    for (var w = 0; w < Math.min(concurrency, fns.length); w++) workers.push(runNext());

    return Promise.all(workers).then(function() {
      if (errors.length > 0) {
        var msgs = errors.map(function(e) { return '[' + e.index + ']: ' + (e.error && e.error.message || e.error); }).join('\\n');
        throw createSafeError(errors.length + ' of ' + fns.length + ' parallel operations failed:\\n' + msgs);
      }
      return results;
    });
  }

  // ============================================================
  // Console Implementation (relayed via postMessage)
  // ============================================================
  // The bytes a text takes in UTF-8, or something above the limit where it takes more. No char
  // takes less than a byte, so a text of more chars than the limit is not read.
  function utf8Length(text, limit) {
    var bytes = text.length;
    for (var i = 0; i < text.length && bytes <= limit; i++) {
      var code = _ReflectApply(_charCodeAt, text, [i]);
      if (code < 0x80) continue;
      bytes += code < 0x800 ? 1 : 2;
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        // The two chars of a pair take four bytes together
        var next = _ReflectApply(_charCodeAt, text, [i + 1]);
        if (next >= 0xdc00 && next <= 0xdfff) i++;
      }
    }
    return bytes;
  }

  var safeConsole = {};
  ['log', 'warn', 'error', 'info'].forEach(function(level) {
    safeConsole[level] = function() {
      consoleCalls++;
      if (consoleCalls > ${maxConsoleCalls}) return;

      // Only JSON data is sent: an object as its JSON copy, a string, number or boolean as it is,
      // and everything else (a BigInt, a symbol, a function) as its text. What is sent is then
      // exactly what was measured, here and on the host page.
      var args = [];
      for (var i = 0; i < arguments.length; i++) {
        var arg = arguments[i];
        var kind = typeof arg;
        try {
          if (arg === null || arg === undefined || kind === 'string' || kind === 'number' || kind === 'boolean') {
            args.push(arg);
          } else if (kind === 'object') {
            args.push(JSON.parse(JSON.stringify(arg)));
          } else {
            args.push(String(arg));
          }
        } catch(e) {
          try { args.push(String(arg)); } catch(e2) { args.push('[unprintable]'); }
        }
      }

      // Output that cannot be measured is not within the limit: it is dropped, not sent uncounted.
      var size;
      try { size = utf8Length(JSON.stringify(args), ${maxConsoleOutputBytes}); } catch(e) { return; }
      consoleOutputBytes += size;
      if (consoleOutputBytes > ${maxConsoleOutputBytes}) return;

      sendToOuter({ type: 'console', level: level, args: args });
    };
  });

  // ============================================================
  // Prototype Hardening
  // ============================================================

  // Shadow __proto__ on error prototypes
  (function() {
    var errorProtos = [
      Error.prototype, TypeError.prototype, RangeError.prototype,
      SyntaxError.prototype, ReferenceError.prototype, URIError.prototype, EvalError.prototype
    ];
    for (var i = 0; i < errorProtos.length; i++) {
      try {
        Object.defineProperty(errorProtos[i], '__proto__', {
          get: function() { return null; },
          set: function() {},
          configurable: false,
          enumerable: false
        });
      } catch(e) {}
    }
  })();

  // Block legacy prototype methods
  (function() {
    var methods = ['__lookupGetter__', '__lookupSetter__', '__defineGetter__', '__defineSetter__'];
    for (var i = 0; i < methods.length; i++) {
      try {
        Object.defineProperty(Object.prototype, methods[i], {
          value: function() { return undefined; },
          writable: false,
          configurable: false,
          enumerable: false
        });
      } catch(e) {}
    }
  })();

  // Charges the memory accounting below; null without a memory limit
  var trackMemory = null;

  // Memory-safe prototype patches (must run BEFORE freeze)
  (function() {
    var ml = ${memoryLimit};
    if (ml <= 0) return;
    var totalTracked = 0;

    // A size is only usable when it is a positive number. Anything else (a missing or
    // non-numeric count, a receiver without a numeric length, a negative value) counts as
    // nothing, so the running total stays a number and only ever grows.
    function saneSize(n) { return (typeof n === 'number' && n > 0) ? n : 0; }

    function track(bytes) {
      totalTracked += saneSize(bytes);
      if (totalTracked > ml) throw new RangeError('Memory limit exceeded');
    }
    trackMemory = track;

    // Charge what was really built when it is more than the estimate (a receiver or an argument
    // that reports one size and then produces another).
    function chargeActual(result, estimated, label) {
      var actual = (typeof result === 'string') ? result.length * 2 : 0;
      if (actual > estimated) {
        if (actual > ml) throw new RangeError(label + ' would exceed memory limit');
        track(actual - estimated);
      }
      return result;
    }

    var stringProto = Object.getPrototypeOf('');
    var arrayProto = Object.getPrototypeOf([]);

    try {
      var origRepeat = stringProto.repeat;
      Object.defineProperty(stringProto, 'repeat', { value: function(count) {
        var est = saneSize(this.length * saneSize(+count) * 2);
        if (est > ml) throw new RangeError('String.repeat would exceed memory limit');
        track(est);
        return chargeActual(origRepeat.call(this, count), est, 'String.repeat');
      }, writable: false, configurable: false });

      var origJoin = arrayProto.join;
      Object.defineProperty(arrayProto, 'join', { value: function(sep) {
        var s = sep === undefined ? ',' : String(sep);
        var est = 0;
        for (var i = 0; i < this.length; i++) {
          var item = this[i];
          est += (item === null || item === undefined) ? 0 : String(item).length;
          if (i > 0) est += s.length;
        }
        est = saneSize(est * 2);
        if (est > ml) throw new RangeError('Array.join would exceed memory limit');
        track(est);
        return chargeActual(origJoin.call(this, sep), est, 'Array.join');
      }, writable: false, configurable: false });

      var origPadStart = stringProto.padStart;
      Object.defineProperty(stringProto, 'padStart', { value: function(targetLength, padString) {
        var est = saneSize(Math.max(saneSize(this.length), saneSize(+targetLength)) * 2);
        if (est > ml) throw new RangeError('String.padStart would exceed memory limit');
        track(est);
        return chargeActual(origPadStart.call(this, targetLength, padString), est, 'String.padStart');
      }, writable: false, configurable: false });

      var origPadEnd = stringProto.padEnd;
      Object.defineProperty(stringProto, 'padEnd', { value: function(targetLength, padString) {
        var est = saneSize(Math.max(saneSize(this.length), saneSize(+targetLength)) * 2);
        if (est > ml) throw new RangeError('String.padEnd would exceed memory limit');
        track(est);
        return chargeActual(origPadEnd.call(this, targetLength, padString), est, 'String.padEnd');
      }, writable: false, configurable: false });

      var origFill = arrayProto.fill;
      Object.defineProperty(arrayProto, 'fill', { value: function(value, start, end) {
        var len = this.length >>> 0;
        var k = (start === undefined ? 0 : (start >> 0));
        var finalEnd = (end === undefined ? len : (end >> 0));
        if (k < 0) k = Math.max(len + k, 0); else k = Math.min(k, len);
        if (finalEnd < 0) finalEnd = Math.max(len + finalEnd, 0); else finalEnd = Math.min(finalEnd, len);
        var fillCount = Math.max(0, finalEnd - k);
        var est = fillCount * 8;
        if (est > ml) throw new RangeError('Array.fill would exceed memory limit');
        track(est);
        return origFill.call(this, value, start, end);
      }, writable: false, configurable: false });
    } catch(e) {
      failSetup('memory accounting could not be installed');
    }
  })();

${SAFE_TYPES_SOURCE}

  // Freeze all prototypes
  (function() {
    var protos = [
      Object.prototype, Array.prototype, Function.prototype,
      String.prototype, Number.prototype, Boolean.prototype,
      Date.prototype, Error.prototype, TypeError.prototype,
      RangeError.prototype, SyntaxError.prototype, ReferenceError.prototype,
      URIError.prototype, EvalError.prototype, Promise.prototype
    ];
    for (var i = 0; i < protos.length; i++) {
      try { Object.freeze(protos[i]); } catch(e) {}
    }
  })();

  // ============================================================
  // Remove Dangerous Globals
  // ============================================================
  var dangerousGlobals = ${safeJsonStringify(getDangerousGlobals(config.securityLevel))};
  for (var dg = 0; dg < dangerousGlobals.length; dg++) {
    try { delete window[dangerousGlobals[dg]]; } catch(e) {
      try { window[dangerousGlobals[dg]] = undefined; } catch(e2) {}
    }
  }

  // Always remove browser-specific dangerous globals
  // Note: 'location' is intentionally omitted — setting window.location = undefined
  // triggers a navigation that kills the iframe's event loop.
  // location is already restricted by the sandbox (no allow-same-origin).
  var browserDangerous = [
    'fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource',
    'Worker', 'SharedWorker', 'ServiceWorker',
    'importScripts', 'localStorage', 'sessionStorage',
    'indexedDB', 'caches', 'navigator', 'clientInformation',
    'open', 'close', 'alert', 'confirm', 'prompt'
  ];
  for (var bd = 0; bd < browserDangerous.length; bd++) {
    try { delete window[browserDangerous[bd]]; } catch(e) {
      try { window[browserDangerous[bd]] = undefined; } catch(e2) {}
    }
  }

  // Note: window.document is a non-configurable accessor property that cannot be
  // deleted or redefined. It is shadowed via 'var document = undefined' in the
  // user code execution scope below.

${CONNECTION_BACKSTOP_SOURCE}

  // ============================================================
  // Inject Safe Globals
  // ============================================================
  var SafeObject = function(value) {
    if (value === null || value === undefined) return {};
    return Object(value);
  };
  var safeObjMethods = [
    'keys', 'values', 'entries', 'fromEntries', 'assign', 'is', 'hasOwn',
    'freeze', 'isFrozen', 'seal', 'isSealed', 'preventExtensions', 'isExtensible',
    'getOwnPropertyNames', 'getOwnPropertySymbols', 'getPrototypeOf'
  ];
  for (var sm = 0; sm < safeObjMethods.length; sm++) {
    if (safeObjMethods[sm] in Object) SafeObject[safeObjMethods[sm]] = Object[safeObjMethods[sm]];
  }
  SafeObject.create = function(proto, props) {
    if (props !== undefined) throw createSafeError('Object.create with property descriptors is not allowed');
    return Object.create(proto);
  };
  SafeObject.prototype = Object.prototype;

  var blockedObjMethods = ['defineProperty', 'defineProperties', 'setPrototypeOf', 'getOwnPropertyDescriptor', 'getOwnPropertyDescriptors'];
  for (var bm = 0; bm < blockedObjMethods.length; bm++) {
    (function(method) {
      SafeObject[method] = function() {
        throw createSafeError('Object.' + method + ' is not allowed (security restriction)');
      };
    })(blockedObjMethods[bm]);
  }

  // Neutralize dangerous static methods on intrinsic Object (this code keeps the references it
  // took at the top)
  (function() {
    var RealObject = Object.getPrototypeOf({}).constructor;
    var dangerous = ['getOwnPropertyDescriptors', 'getOwnPropertyDescriptor', 'defineProperty', 'defineProperties', 'setPrototypeOf'];
    for (var i = 0; i < dangerous.length; i++) { try { delete RealObject[dangerous[i]]; } catch(e) {} }
  })();

  // The built-ins the script reaches and this code calls during a run: frozen once set up
  var handedOutBuiltIns = [
    Math, JSON, Array, Object, SafeObject, String, Number, Date, Boolean, RegExp,
    Error, TypeError, RangeError, Promise, (function() {}).constructor
  ];

  // Define all safe globals as non-writable, non-configurable, non-enumerable
  var safeGlobals = {
    __safe_callTool: createSecureProxy(__safe_callTool),
    callTool: createSecureProxy(__safe_callTool),
    __safe_forOf: createSecureProxy(__safe_forOf),
    __safe_for: createSecureProxy(__safe_for),
    __safe_while: createSecureProxy(__safe_while),
    __safe_doWhile: createSecureProxy(__safe_doWhile),
    __safe_concat: __safe_concat,
    __safe_template: __safe_template,
    __safe_parallel: createSecureProxy(__safe_parallel),
    parallel: createSecureProxy(__safe_parallel),
    __safe_console: safeConsole,
    console: safeConsole,
    __maxIterations: ${maxIterations},
    Math: createSecureProxy(Math),
    JSON: createSecureProxy(JSON),
    Array: createSecureProxy(Array),
    Object: createSecureProxy(SafeObject),
    String: createSecureProxy(String),
    Number: createSecureProxy(Number),
    Date: createSecureProxy(Date),
    Boolean: createSecureProxy(Boolean),
    ${config.blockRegExp ? '' : 'RegExp: createSecureProxy(RegExp),'}
    Error: createSecureProxy(Error),
    TypeError: createSecureProxy(TypeError),
    RangeError: createSecureProxy(RangeError),
    __safe_Set: safeTypes.Set,
    __safe_Map: safeTypes.Map,
    __safe_Error: safeTypes.Error,
    __safe_TypeError: safeTypes.TypeError,
    __safe_RangeError: safeTypes.RangeError,
    Promise: createSecureProxy(Promise),
    undefined: undefined,
    NaN: NaN,
    Infinity: Infinity,
    isNaN: isNaN,
    isFinite: isFinite,
    parseInt: parseInt,
    parseFloat: parseFloat,
    encodeURI: encodeURI,
    decodeURI: decodeURI,
    encodeURIComponent: encodeURIComponent,
    decodeURIComponent: decodeURIComponent
  };

  // What the host configured for the script, by name: its custom globals and tool namespaces.
  // The script reaches them as parameters of the function it runs in (see "Execute User Code"),
  // so a configured name means the host's value whatever else has that name here: a property
  // of this window, or a variable of this code.
  var scriptBindings = { __proto__: null };

  // A configured name is also defined on the window, with its prefixed twin, where that takes
  // nothing away: never over a property the window has, and never over a name of the runtime.
  function addConfiguredGlobal(name, value) {
    scriptBindings[name] = value;
    if (!(name in window) && !_ReflectApply(_hasOwnProperty, safeGlobals, [name])) {
      safeGlobals[name] = value;
    }
    var twin = '__safe_' + name;
    if (!_ReflectApply(_hasOwnProperty, safeGlobals, [twin])) {
      safeGlobals[twin] = value;
    }
  }

  // Inject custom globals if provided. They are read-only, through methods as well: frozen all the way down.
  // Parsed, not embedded as a literal, so a key named __proto__ stays a plain key.
  var customGlobals = JSON.parse(${safeJsonStringify(JSON.stringify(config.globals || {}))});
  var unfrozen = [customGlobals];
  while (unfrozen.length > 0) {
    var nextValue = unfrozen.pop();
    if (nextValue === null || typeof nextValue !== 'object') continue;
    _freeze(nextValue);
    var nestedKeys = _objectKeys(nextValue);
    for (var nk = 0; nk < nestedKeys.length; nk++) unfrozen.push(nextValue[nestedKeys[nk]]);
  }
  var customGlobalNames = _objectKeys(customGlobals);
  for (var cg = 0; cg < customGlobalNames.length; cg++) {
    addConfiguredGlobal(customGlobalNames[cg], createSecureProxy(customGlobals[customGlobalNames[cg]]));
  }

  // Tool namespaces (mail.list(args)): frozen, null-prototype objects built in this realm whose
  // methods call __safe_callTool, so a namespace call is an ordinary tool call (counted here,
  // validated by the outer iframe). Mirrors TOOL_NAMESPACE_FACTORY_SOURCE in @enclave-vm/core;
  // names were validated by normalizeToolNamespaces and are re-checked for prototype keys.
  (function() {
    var spec = ${safeJsonStringify(config.toolNamespaces ?? [])};
    function isSafeKey(key) {
      return typeof key === 'string' && key.length > 0 &&
        !(key.charAt(0) === '_' && key.charAt(1) === '_') &&
        key !== 'constructor' && key !== 'prototype';
    }
    function bind(toolName) {
      return (args, options) => __safe_callTool(toolName, args === undefined ? {} : args, options);
    }
    for (var i = 0; i < spec.length; i++) {
      var ns = spec[i];
      if (!ns || !isSafeKey(ns.name) || !Array.isArray(ns.methods)) continue;
      var target = { __proto__: null };
      for (var j = 0; j < ns.methods.length; j++) {
        var method = ns.methods[j];
        if (!method || !isSafeKey(method.name) || typeof method.toolName !== 'string') continue;
        target[method.name] = bind(method.toolName);
      }
      Object.freeze(target);
      addConfiguredGlobal(ns.name, target);
    }
  })();

  var safeGlobalNames = _objectKeys(safeGlobals);
  for (var sg = 0; sg < safeGlobalNames.length; sg++) {
    var gKey = safeGlobalNames[sg];
    try {
      _defineProperty(window, gKey, {
        value: safeGlobals[gKey],
        writable: false,
        configurable: false,
        enumerable: false
      });
    } catch(e) {
      // A script must not run with one of its globals missing or still the browser's
      failSetup('the global "' + gKey + '" could not be defined');
    }
  }

${config.blockRegExp ? REGEXP_BACKSTOP_SOURCE : ''}

${DOCUMENT_BACKSTOP_SOURCE}

  for (var hb = 0; hb < handedOutBuiltIns.length; hb++) {
    try { _freeze(handedOutBuiltIns[hb]); } catch(e) { failSetup('the built-in values could not be frozen'); }
  }

  // ============================================================
  // Execute User Code
  // ============================================================
  (async function() {
    // Shadow non-deletable browser globals so user code sees undefined (the document itself is
    // closed above: this is about the name)
    var document = undefined;

    if (setupFailure !== null) {
      sendToOuter({
        type: 'result',
        success: false,
        error: {
          name: 'SandboxSetupError',
          message: 'The sandbox could not be set up (' + setupFailure + '); the script was not started.',
          code: ${JSON.stringify(SANDBOX_SETUP_FAILED_CODE)}
        },
        stats: { duration: Date.now() - startTime, toolCallCount: 0, iterationCount: 0, startTime: startTime, endTime: Date.now() }
      });
      return;
    }

    try {
      // The script is the body of a function of its own, embedded as text (the document's policy
      // allows this one script and no code made from a string). The function's parameters are the
      // names the host configured: custom globals and tool namespaces. A parameter is the
      // innermost binding of its name, so it is what the script reaches, not a property of this
      // window or a variable of this code that has the same name. The transformed code defines
      // __ag_main as a function declaration; that function is what is run. The runtime helpers
      // are parameters too, so the script calls their wrapped form, not this code's functions.
      var __ag_entry = await (async function(${[...WRAPPED_HELPER_NAMES, ...bindingNames].join(', ')}) {
        ${generateUserCodeExecution(userCode)}

        return typeof __ag_main === 'function' ? __ag_main : undefined;
      })(${[
        ...WRAPPED_HELPER_NAMES.map((name) => `safeGlobals.${name}`),
        ...bindingNames.map((name) => `scriptBindings[${safeJsonStringify(name)}]`),
      ].join(', ')});

      var result = typeof __ag_entry === 'function' ? await __ag_entry() : undefined;

      sendToOuter({
        type: 'result',
        success: true,
        value: sanitizeResult(result),
        stats: {
          duration: Date.now() - startTime,
          toolCallCount: toolCallCount,
          iterationCount: iterationCount,
          startTime: startTime,
          endTime: Date.now()
        }
      });
    } catch(error) {
      sendToOuter({
        type: 'result',
        success: false,
        error: {
          name: (typeof error === 'string') ? 'Error' : ((error && error.name) ? String(error.name) : 'Error'),
          message: (typeof error === 'string') ? error : ((error && error.message) ? String(error.message) : 'Unknown error'),
          code: (typeof error === 'string') ? undefined : ((error && error.code) ? String(error.code) : undefined)
        },
        stats: {
          duration: Date.now() - startTime,
          toolCallCount: toolCallCount,
          iterationCount: iterationCount,
          startTime: startTime,
          endTime: Date.now()
        }
      });
    }
  })();
})();
`.trim();
}

/**
 * Statements of the inner iframe script that define `safeTypes`: the script's `Set`, `Map`,
 * `Error`, `TypeError` and `RangeError`, as `realm-safe-globals` defines them in @enclave-vm/core.
 */
const SAFE_TYPES_SOURCE = `
  var safeTypes = (function() {
    var apply = Reflect.apply;
    var construct = Reflect.construct;
    var getPrototypeOf = Object.getPrototypeOf;
    var RealmString = String;
    var RealmTypeError = TypeError;
    var setHas = Set.prototype.has;
    var setAdd = Set.prototype.add;
    var setValues = Set.prototype.values;
    var mapHas = Map.prototype.has;
    var mapSet = Map.prototype.set;
    var mapEntries = Map.prototype.entries;
    var setIteratorNext = getPrototypeOf(apply(setValues, new Set(), [])).next;
    var mapIteratorNext = getPrototypeOf(apply(mapEntries, new Map(), [])).next;
    var weakMapGet = WeakMap.prototype.get;
    var weakMapSet = WeakMap.prototype.set;
    var jsonForms = new WeakMap();

    function chargeEntry() {
      if (trackMemory !== null) {
        trackMemory(${COLLECTION_ENTRY_BYTES});
      }
    }

    function defineMethod(target, key, value) {
      _defineProperty(target, key, { value: value, writable: true, enumerable: false, configurable: true });
    }

    // One array per collection, so that JSON.stringify sees a collection that contains itself as a cycle
    function itemsOf(collection, iterate, next) {
      var iterator = apply(iterate, collection, []);
      var items = apply(weakMapGet, jsonForms, [collection]);
      if (items === undefined) {
        items = [];
        apply(weakMapSet, jsonForms, [collection, items]);
      }
      items.length = 0;
      for (var step = apply(next, iterator, []); !step.done; step = apply(next, iterator, [])) {
        items[items.length] = step.value;
      }
      return items;
    }

    function makeCollection(BuiltIn, name, readerNames, grow, toJSON) {
      var builtInPrototype = BuiltIn.prototype;
      var prototype = {};
      var Collection = function(entries) {
        if (new.target === undefined) {
          throw new RealmTypeError('Constructor ' + name + " requires 'new'");
        }
        return construct(BuiltIn, entries === undefined || entries === null ? [] : [entries], Collection);
      };
      for (var i = 0; i < readerNames.length; i++) {
        defineMethod(prototype, readerNames[i], builtInPrototype[readerNames[i]]);
      }
      defineMethod(prototype, grow.name, grow);
      defineMethod(prototype, 'toJSON', toJSON);
      defineMethod(prototype, 'constructor', Collection);
      defineMethod(prototype, Symbol.iterator, builtInPrototype[Symbol.iterator]);
      var sizeGetter = _getOwnPropertyDescriptor(builtInPrototype, 'size').get;
      _defineProperty(prototype, 'size', { get: sizeGetter, configurable: true });
      _defineProperty(prototype, Symbol.toStringTag, { value: name, configurable: true });
      _defineProperty(Collection, 'name', { value: name, configurable: true });
      Collection.prototype = _freeze(prototype);
      return _freeze(Collection);
    }

    function makeErrorType(BuiltIn, name) {
      var ErrorType = function(message) {
        var error = construct(BuiltIn, []);
        _defineProperty(error, 'name', { value: name, enumerable: true });
        _defineProperty(error, 'message', { value: message === undefined ? '' : RealmString(message), enumerable: true });
        _defineProperty(error, 'stack', { value: undefined });
        return _freeze(error);
      };
      _defineProperty(ErrorType, 'name', { value: name, configurable: true });
      ErrorType.prototype = BuiltIn.prototype;
      return _freeze(ErrorType);
    }

    var add = function add(value) {
      if (!apply(setHas, this, [value])) {
        chargeEntry();
      }
      return apply(setAdd, this, [value]);
    };
    var set = function set(key, value) {
      if (!apply(mapHas, this, [key])) {
        chargeEntry();
      }
      return apply(mapSet, this, [key, value]);
    };
    var setToJSON = function toJSON() {
      return itemsOf(this, setValues, setIteratorNext);
    };
    var mapToJSON = function toJSON() {
      return itemsOf(this, mapEntries, mapIteratorNext);
    };
    var setReaders = ['has', 'delete', 'clear', 'forEach', 'values', 'keys', 'entries'];
    var mapReaders = ['get', 'has', 'delete', 'clear', 'forEach', 'keys', 'values', 'entries'];
    return {
      Set: makeCollection(Set, 'Set', setReaders, add, setToJSON),
      Map: makeCollection(Map, 'Map', mapReaders, set, mapToJSON),
      Error: makeErrorType(Error, 'Error'),
      TypeError: makeErrorType(TypeError, 'TypeError'),
      RangeError: makeErrorType(RangeError, 'RangeError')
    };
  })();
`;

/**
 * Statements of the inner iframe script that make regular expressions unusable in its realm.
 * Emitted when the script was validated as AgentScript, which has no regular expressions and
 * whose validator refuses every way to write or run one. This is the runtime half of that rule,
 * the one `INNER_REALM_REGEX_BACKSTOP_SOURCE` is in `@enclave-vm/core`: a pattern that backtracks
 * is work no iteration limit sees, and `String.prototype.match/matchAll/search` build a regular
 * expression from a string inside the engine, without the `RegExp` name or a literal.
 *
 * Every regular expression of the realm reaches its matcher through `RegExp.prototype`, so the
 * methods there are replaced by a function that throws, and the prototype is frozen. The names
 * `RegExp` and `URLPattern` (which compiles patterns of its own) are removed from the realm.
 *
 * It runs after the bootstrap has taken what it needs from `RegExp.prototype` (the `source` and
 * flag getters, which stay), and nothing in the bootstrap matches a pattern after it.
 */
const REGEXP_BACKSTOP_SOURCE = `
  // ============================================================
  // Regular Expressions
  // ============================================================
  (function() {
    var proto = RegExp.prototype;
    var refuse = () => {
      throw createSafeError(${JSON.stringify(REGEXP_REFUSED_MESSAGE)}, 'TypeError');
    };
    Object.freeze(refuse);
    var keys = ['exec', 'test', 'compile', Symbol.match, Symbol.matchAll, Symbol.replace, Symbol.search, Symbol.split];
    for (var i = 0; i < keys.length; i++) {
      _defineProperty(proto, keys[i], { value: refuse, writable: false, configurable: false, enumerable: false });
    }
    Object.freeze(proto);

    var names = ['RegExp', 'URLPattern'];
    for (var n = 0; n < names.length; n++) {
      try { delete window[names[n]]; } catch(e) {}
      if (names[n] in window) {
        try { _defineProperty(window, names[n], { value: undefined, writable: false, configurable: false, enumerable: false }); } catch(e2) {}
      }
    }
  })();`;

/**
 * Statements of the inner iframe script that make the realm unable to open a connection the
 * document policy has no say over. The policy (`default-src 'none'`) governs every request source
 * it knows; a peer connection is not one of them, so the names that create one are removed from
 * the realm, at every security level and for every preset.
 *
 * As for regular expressions, the object behind the name is made unusable as well: every member
 * of the constructor and of its prototype is replaced by a function that throws, and both are
 * frozen. If a name is still there afterwards, the script is not started.
 */
const CONNECTION_BACKSTOP_SOURCE = `
  // ============================================================
  // Connections Outside The Document Policy
  // ============================================================
  (function() {
    var refuse = () => {
      throw createSafeError(${JSON.stringify(CONNECTION_REFUSED_MESSAGE)}, 'TypeError');
    };
    _freeze(refuse);
    var names = ['RTCPeerConnection', 'webkitRTCPeerConnection', 'mozRTCPeerConnection'];
    for (var n = 0; n < names.length; n++) {
      var name = names[n];
      try {
        var connection = window[name];
        var parts = typeof connection === 'function' ? [connection.prototype, connection] : [];
        for (var p = 0; p < parts.length; p++) {
          var part = parts[p];
          if (part === null || (typeof part !== 'object' && typeof part !== 'function')) continue;
          var keys = _ReflectOwnKeys(part);
          for (var k = 0; k < keys.length; k++) {
            var descriptor = _getOwnPropertyDescriptor(part, keys[k]);
            if (descriptor && descriptor.configurable) {
              _defineProperty(part, keys[k], { value: refuse, writable: false, configurable: false, enumerable: false });
            }
          }
          _freeze(part);
        }
      } catch(e) {
        failSetup('"' + name + '" could not be made unusable');
      }
      try { delete window[name]; } catch(e) {}
      if (name in window) {
        try { _defineProperty(window, name, { value: undefined, writable: false, configurable: false, enumerable: false }); } catch(e2) {}
      }
      if (typeof window[name] !== 'undefined') failSetup('"' + name + '" could not be removed');
    }
  })();`;

/**
 * Statements of the inner iframe script that close the frame's document: it holds nothing, and
 * nothing can be put into it.
 *
 * A node that is part of a document can make the browser load something, and not every such load
 * is a request the document policy governs. A script has no use for the document of the frame it
 * runs in (the frame is never shown), and a page cannot remove `window.document`. So the document
 * is emptied, and every member of the prototypes a document gets its behaviour from, and of
 * `Range`, which can place a node relative to a document, is replaced by a function that throws;
 * the prototypes are frozen. With no node in the document and no way to add one to it, nothing a
 * script builds is ever part of a document: no element loads, and no frame is created.
 *
 * It runs last, when the script element this code came from has done its work, at every security
 * level and for every preset. If the document is not empty afterwards, the script is not started.
 */
const DOCUMENT_BACKSTOP_SOURCE = `
  // ============================================================
  // The Frame's Document
  // ============================================================
  (function() {
    var refuse = () => {
      throw createSafeError(${JSON.stringify(DOCUMENT_REFUSED_MESSAGE)}, 'TypeError');
    };
    _freeze(refuse);
    function makeUnusable(target) {
      var keys = _ReflectOwnKeys(target);
      for (var k = 0; k < keys.length; k++) {
        var descriptor = _getOwnPropertyDescriptor(target, keys[k]);
        if (descriptor && descriptor.configurable) {
          _defineProperty(target, keys[k], { value: refuse, writable: false, configurable: false, enumerable: false });
        }
      }
      _freeze(target);
    }
    try {
      var frameDocument = window.document;
      while (frameDocument.firstChild) frameDocument.removeChild(frameDocument.firstChild);
      if (frameDocument.firstChild !== null) failSetup('the document of the frame could not be emptied');
      // From the document's own prototype down to the one all nodes share; what is below that
      // (events) has no part in what a document holds.
      var prototype = _objectGetPrototypeOf(frameDocument);
      var closed = 0;
      while (prototype !== null && 'nodeType' in prototype) {
        var next = _objectGetPrototypeOf(prototype);
        makeUnusable(prototype);
        closed++;
        prototype = next;
      }
      if (closed === 0) failSetup('the document of the frame could not be closed');
      if (typeof window.Range === 'function') makeUnusable(window.Range.prototype);
    } catch(e) {
      failSetup('the document of the frame could not be closed');
    }
  })();`;

/**
 * Generate the user code execution block.
 * Since we can't use new Function() (CSP blocks eval),
 * we embed the code directly in the script.
 */
function generateUserCodeExecution(userCode: string): string {
  // The user code has already been transformed by @enclave-vm/ast
  // and contains __ag_main() function definition.
  // We embed it directly - it runs in the same script context.
  // What means something to the HTML parser inside a script element is escaped, so that the
  // code is read as it was written: the end tag, and the start of an HTML comment.
  return escapeScriptText(userCode);
}

/**
 * Dangerous globals to remove per security level
 */
function getDangerousGlobals(securityLevel: string): string[] {
  const base: Record<string, string[]> = {
    STRICT: [
      'Function',
      'eval',
      'globalThis',
      'Proxy',
      'Reflect',
      'SharedArrayBuffer',
      'Atomics',
      'WebAssembly',
      'Iterator',
      'AsyncIterator',
      'ShadowRealm',
      'WeakRef',
      'FinalizationRegistry',
      'performance',
      'Temporal',
    ],
    SECURE: [
      'Function',
      'eval',
      'globalThis',
      'Proxy',
      'SharedArrayBuffer',
      'Atomics',
      'WebAssembly',
      'Iterator',
      'AsyncIterator',
      'ShadowRealm',
      'WeakRef',
      'FinalizationRegistry',
    ],
    STANDARD: [
      'Function',
      'eval',
      'SharedArrayBuffer',
      'Atomics',
      'WebAssembly',
      'ShadowRealm',
      'WeakRef',
      'FinalizationRegistry',
    ],
    PERMISSIVE: ['ShadowRealm', 'SharedArrayBuffer', 'Atomics', 'WebAssembly'],
  };

  return base[securityLevel] || base['STANDARD'];
}
