/**
 * The deadline check in the built-ins of a script's realm
 *
 * The checks in the code of a script are at the start of its functions and loop passes (./deadline-guard).
 * The built-ins it calls make the same check: where there is no watchdog all of a realm's methods, functions, getters
 * and setters, otherwise a short list of them, and the watchdog is for the rest (./script-jobs).
 *
 * Not among them are constructors, which are compared (`value.constructor === Array`), and what the engine
 * itself calls for each step of a loop, a spread or an `await`: for all realms of the thread it takes a slower
 * path from then on once one realm has replaced one of these. (`then` is replaced all the same, see ./realm-then. Where
 * there is no watchdog it makes the check: a chain of promises has nothing else in it.) Nor is `exec` of a pattern, for a like reason: with a function in
 * its place all methods of a pattern leave the engine's fast path. None of these calls more than one function of the
 * script with what the engine gives it. What gives it more is `bind`, or a method that calls it for each item
 * (`rows.map(Number)`): a function that is bound makes the check for them, and so does such a method.
 *
 * @packageDocumentation
 */

import { types as utilTypes } from 'util';
import type * as vm from 'vm';
import type { RealmAccounting } from './memory-tracker';
import { REALM_LONG_LISTS_SOURCE } from './realm-long-lists';
import { REALM_THEN_SOURCE } from './realm-then';
import { ReusableSandboxScript } from './sandbox-script';

/**
 * The names of the built-ins that make the check in every script, with a watchdog as well: those that convert more than one
 * value, and those that can answer with a rejected promise
 */
const CHECKED_IN_EVERY_SCRIPT = [
  'toString',
  'lastIndexOf',
  'UTC',
  ...['FullYear', 'Month', 'Hours', 'Minutes', 'Seconds'].flatMap((part) => [`set${part}`, `setUTC${part}`]),
  ...['fromAsync', 'reject', 'try', 'all', 'allSettled', 'any', 'race', 'disposeAsync'],
  // (And these for their long lists of arguments)
  'splice',
  'unshift',
];

/** From how many characters on converting a text, or going through it, takes long enough to look at the clock each time */
const LONG_VALUE = 1000;

/** The methods for which a long text makes no difference, or hardly any: scripts call them for each character */
const QUICK_WITH_LONG_TEXTS = [
  ...['at', 'charAt', 'charCodeAt', 'codePointAt', 'slice', 'substring', 'substr', 'startsWith', 'endsWith'],
  ...['push', 'pop', 'get', 'set', 'has', 'add', 'delete', 'hasOwn', 'hasOwnProperty', 'is', 'isArray'],
];

/**
 * How many arguments a method that takes any number of them gets at a time. A call puts its arguments on the stack for
 * every function it goes through, and these are called with long lists: `all.push(...rows)`, `Math.max(...prices)`.
 */
const FEW_ARGUMENTS = 1000;
/** The same for the ones that move or copy the whole list each time: `rows.splice(at, 0, ...others)` */
const MANY_ARGUMENTS = 10_000;

/**
 * Source of an expression evaluated in a pristine realm. Its value is a function `(tick, all, …)` that puts the check `tick`
 * into the realm's built-ins as they are by then: `all` of them, or those that the watchdog of the engine cannot end. To
 * be called after the scripts of the runtime have taken what they use, and before the prototypes are frozen.
 */
const REALM_CHECKED_BUILT_INS_SOURCE = `(function () {
  'use strict';
  var apply = Reflect.apply;
  var define = Reflect.defineProperty;
  var describe = Reflect.getOwnPropertyDescriptor;
  var keysOf = Reflect.ownKeys;
  var prototypeOf = Reflect.getPrototypeOf;
  var ObjectCtor = Object;
  var freeze = Object.freeze;
  var slice = Array.prototype.slice;
  var together = Array.prototype.concat;
  var isArray = Array.isArray;
  var max = Math.max;
  var min = Math.min;
  var ProxyCtor = Proxy;
  // \`Temporal\` is no global of a script, and this leads to it
  delete Date.prototype.toTemporalInstant;
  var holders = [];
  // What the getters of these answer with is a function of the engine: \`compare\` and \`format\`
  var ofIntl = [];
  function add(holder) {
    // (Some come when the accounting is in place, which counts what \`push\` adds as the script's)
    if (ObjectCtor(holder) === holder && holders.indexOf(holder) < 0) holders[holders.length] = holder;
  }
  // (\`parseInt\` and the like. A name in front of the call makes \`eval\` what it is)
  var globalFunctions = [];
  function addAll(names) {
    keysOf(names).forEach(function (name) {
      var value = names[name];
      if (typeof name !== 'string' || value === globalThis || holders.indexOf(value) >= 0) return;
      if (typeof value === 'function') {
        if (isConstructor(value)) {
          add(value);
          add(value.prototype);
          if (typeof Intl === 'object' && names === Intl) ofIntl.push(value.prototype);
        } else if (names === globalThis && name !== 'eval') globalFunctions.push([name, value]);
      } else if (Object(value) === value) {
        add(value);
        addAll(value);
      }
    });
  }
  // The \`prototype\` of any other function can be written. (\`Proxy\` has none)
  function isConstructor(value) {
    var own = describe(value, 'prototype');
    return own === undefined ? value === ProxyCtor : !own.writable;
  }
  addAll(globalThis);
  var patternProto = RegExp.prototype;
  var promiseProto = Promise.prototype;
  var asyncGeneratorProto = prototypeOf((async function* () {}).prototype);
  var objectProto = Object.prototype;
  var isPrototypeOf = objectProto.isPrototypeOf;
  var sizeOfMap = describe(Map.prototype, 'size').get;
  // What no name leads to
  add(prototypeOf(Uint8Array));
  add(prototypeOf(Uint8Array.prototype));
  [function* () {}, async function* () {}].forEach(function (generator) { add(prototypeOf(generator.prototype)); });
  var steps = [[].values(), new Map().values(), new Set().values(), ''[Symbol.iterator](), 'a'.matchAll(/a/g)];
  steps.forEach(function (iterator) { add(prototypeOf(iterator)); add(prototypeOf(prototypeOf(iterator))); });
  // (Of these the engine knows no fast path for \`next\`, and theirs calls more than one function)
  var calledByName = [prototypeOf(steps[4])];
  if (typeof [].values().map === 'function') calledByName.push(prototypeOf([].values().map(function () {})));
  if (typeof Iterator === 'function' && Iterator.from) calledByName.push(prototypeOf(Iterator.from({ next: function () {} })));
  calledByName.forEach(add);

  var left = new Set(['constructor', 'next', 'then', 'catch', 'finally', Symbol.iterator, Symbol.asyncIterator, Symbol.species, Symbol.hasInstance]);
  var isLeft = left.has;
  // The functions of the engine that stay as they are. What \`bind\` makes of one of them is not one of them
  var unchecked = new Set([patternProto.exec]);
  var isUnchecked = unchecked.has;
  var note = unchecked.add;
  function leave(value) {
    if (typeof value === 'function') apply(note, unchecked, [value]);
  }
  var realm = globalThis;
  var functionProto = Function.prototype;
  var textOf = functionProto.toString;
  var contains = String.prototype.includes;
  var startsWith = String.prototype.startsWith;
  var iteratorSymbol = Symbol.iterator;
  var leftOut = new Set([[][iteratorSymbol], Promise.resolve]);
  var checkedOnes = new Map();
  var known = checkedOnes.get;
  var keep = checkedOnes.set;
  var boundOnes = new WeakSet();
  var isBound = boundOnes.has;
  var addBound = boundOnes.add;
  var answers = new WeakMap();
  var knownAnswer = answers.get;
  var keepAnswer = answers.set;

  // With as many parameters as the function they stand for, up to three
  var withTick = function (tick) {
    return [
      function (original, key) { return { [key]() { tick(); return apply(original, this, arguments); } }[key]; },
      function (original, key) { return { [key](a) { tick(); return apply(original, this, arguments); } }[key]; },
      function (original, key) { return { [key](a, b) { tick(); return apply(original, this, arguments); } }[key]; },
      function (original, key) { return { [key](a, b, c) { tick(); return apply(original, this, arguments); } }[key]; }
    ];
  };
  // The same where a long value can make it a long call: the check after it looks at the clock
  var withLongTick = function (tick) {
    return [
      function (original, key) { return { [key]() { tick(isLong(this)); return apply(original, this, arguments); } }[key]; },
      function (original, key) { return { [key](a) { tick(isLong(this) || isLong(a)); return apply(original, this, arguments); } }[key]; },
      function (original, key) { return { [key](a, b) { tick(isLong(this) || isLong(a)); return apply(original, this, arguments); } }[key]; },
      function (original, key) { return { [key](a, b, c) { tick(isLong(this) || isLong(a)); return apply(original, this, arguments); } }[key]; }
    ];
  };
  function isLong(value) {
    return typeof value === 'string' ? value.length > ${LONG_VALUE} : typeof value === 'bigint';
  }
  var quick = { __proto__: null };
  ${JSON.stringify(QUICK_WITH_LONG_TEXTS)}.forEach(function (name) { quick[name] = true; });

  // The methods that call a function they are given: which of their arguments that is
  var calls = { __proto__: null, from: 1, fromAsync: 1, groupBy: 1, replace: 1, replaceAll: 1, [Symbol.replace]: 1, parse: 1, stringify: 1, getOrInsertComputed: 1, adopt: 1 };
  ['forEach', 'map', 'filter', 'some', 'every', 'find', 'findIndex', 'findLast', 'findLastIndex', 'reduce', 'reduceRight', 'flatMap', 'sort', 'toSorted', 'defer']
    .forEach(function (name) { calls[name] = 0; });

  // The ones that can be given their arguments in parts, and what the answers for the parts come to
  function first(before) { return before; }
  function last(before, answer) { return answer; }
  function added(before, answer) { return before + answer; }
  var inParts = { __proto__: null, push: last, unshift: last, splice: first, concat: null, max: max, min: min, fromCharCode: added, fromCodePoint: added };

  // The ones that make the check in a script with a watchdog as well
  var unseen = ${JSON.stringify(CHECKED_IN_EVERY_SCRIPT)};
  if (typeof Symbol.asyncDispose === 'symbol') unseen.push(Symbol.asyncDispose);

  var realmThen = ${REALM_THEN_SOURCE};

  /** The accounting has put functions of its own in the place of some, and the application has not given any yet */
  function readGlobals() {
    for (var g = 0; g < globalFunctions.length; g++) {
      var held = describe(realm, globalFunctions[g][0]);
      globalFunctions[g][1] = held === undefined ? undefined : held.value;
    }
  }

  function checkBuiltIns(tick, all, collections, isProxy, isPromise, caught, countThen) {
    collections.forEach(add);
    // (A constructor can be behind a proxy: \`String\` in both VMs, all of them in the double VM. And the accounting replaces
    // \`exec\` when the script comes to its first pattern)
    function goesUnchecked(value) {
      return typeof value === 'function' && (apply(isUnchecked, unchecked, [value]) || value === patternProto.exec || isProxy(value));
    }
    var makers = withTick(tick);
    var longMakers = withLongTick(tick);
    // A text is made at once, unless making it makes others. So only those are checked: \`load().catch(String)\`
    // keeps handling an error after the deadline as well, and leaves no promise that is rejected and nobody has.
    var texts = 0;
    function textMaker(original) {
      return { toString() {
        if (texts > 0 || typeof this === 'bigint') tick(typeof this === 'bigint');
        texts++;
        try {
          return apply(original, this, arguments);
        } finally {
          texts--;
        }
      } }.toString;
    }
    // The engine calls it for a promise that settles with another one, so each step of such a chain makes the check.
    // (After the deadline nothing goes on from here, but an error that is handled here stays handled)
    function thenMaker(original, handled) {
      return { then(onFulfilled, onRejected) {
        try {
          tick();
          if (countThen !== null) countThen(1);
        } catch (refusal) {
          handled(this);
          throw refusal;
        }
        if (countThen === null) return apply(original, this, [handler(onFulfilled, false), handler(onRejected, true)]);
        try {
          return apply(original, this, [handler(onFulfilled, false), handler(onRejected, true)]);
        } catch (error) {
          // (It is no promise, or cannot make another one)
          countThen(-1);
          throw error;
        }
      } }.then;
    }
    // \`rows.map(Number)\` and \`Number.bind(null, text)\`: a function of the script has the check of its own code, these have
    // none. (A long value takes long to convert)
    function beforeCall(given) {
      tick(isLong(given[0]));
    }
    var atEachCall = { __proto__: null, apply: function (target, self, given) {
      beforeCall(given);
      return apply(target, self, given);
    } };
    function withCheck(value) {
      return goesUnchecked(value) ? new ProxyCtor(value, atEachCall) : value;
    }
    // Where a function is given its arguments beforehand, every one gets the check that has none in its own code, and is not
    // made by \`bind\` itself
    function makesNoCheck(value) {
      if (typeof value !== 'function' || apply(isBound, boundOnes, [value])) return false;
      var text = apply(textOf, value, []);
      // (A class cannot be called, and its constructor can compare \`new.target\`)
      return !apply(startsWith, text, ['class']) && !apply(contains, text, ['tick(']);
    }
    function bindMaker(original) {
      return { bind(self) {
        tick();
        var bound = apply(original, makesNoCheck(this) ? new ProxyCtor(this, atEachCall) : this, arguments);
        apply(addBound, boundOnes, [bound]);
        return bound;
      } }.bind;
    }
    function callingMaker(original, key, place) {
      return { [key]() {
        tick(isLong(this) || (arguments.length > 0 && isLong(arguments[0])));
        if (!goesUnchecked(arguments[place])) return apply(original, this, arguments);
        var given = [];
        for (var i = 0; i < arguments.length; i++) define(given, i, { value: i === place ? withCheck(arguments[i]) : arguments[i], writable: true, enumerable: true, configurable: true });
        return apply(original, this, given);
      } }[key];
    }
    function partsMaker(original, key, total) {
      var isMoving = key === 'unshift' || key === 'splice' || key === 'concat';
      var size = isMoving ? ${MANY_ARGUMENTS} : ${FEW_ARGUMENTS};
      return { [key](at, removed) {
        tick(key === 'concat' && isLong(this));
        var count = arguments.length;
        // (With a place that is no whole number, or on another object, the engine gets all of them at once)
        if (count <= 2 * size || (isMoving && !(isArray(this) ? key !== 'splice' || (at % 1 === 0 && removed % 1 === 0) : typeof this === 'string'))) {
          return apply(original, this, arguments);
        }
        var place = key !== 'splice' ? 0 : at < 0 ? max(this.length + at, 0) : min(at, this.length);
        var answer;
        var parts = [];
        for (var done = 0; done < count; done += size) {
          tick(true);
          // (\`unshift\` begins with the last ones)
          var start = key === 'unshift' ? count - 1 - ((count - 1) % size) - done : done;
          var part = apply(slice, arguments, [start, start + size]);
          if (key === 'splice' && done > 0) part = apply(together, [place + start - 2, 0], [part]);
          // (\`concat\` joins each part, and then the parts: what it is called on is copied once)
          var next = apply(original, key !== 'concat' ? this : typeof this === 'string' ? '' : [], part);
          if (key === 'concat') parts[parts.length] = next;
          else answer = done === 0 ? next : total(answer, next);
        }
        return key === 'concat' ? apply(original, this, parts) : answer;
      } }[key];
    }
    // (After the deadline it does nothing: an error in here would leave a promise that is rejected and nobody has)
    // (With a memory limit there are always two functions: one of them runs, once, and what the call held is free then)
    function handler(value, isRejection) {
      var isUnchecked = all && goesUnchecked(value);
      if (caught === null && !isUnchecked) return value;
      return function (settled) {
        if (countThen !== null) countThen(-1);
        if (typeof value !== 'function') {
          if (isRejection) throw settled;
          return settled;
        }
        if (isUnchecked) {
          try {
            beforeCall(arguments);
          } catch (timeout) {
            return;
          }
        }
        return caught === null ? apply(value, undefined, arguments) : counting(value, undefined, arguments);
      };
    }
    // The error of a callback ends in a promise, and the engine can have written a long text into it. The accounting counts
    // such a text in a \`catch\` and at the end of an async function, and here in the callbacks of \`then\`
    function counting(value, self, given) {
      try {
        var answer = apply(value, self, given);
        if ((typeof answer !== 'object' && typeof answer !== 'function') || answer === null) return answer;
        // (The engine calls the \`then\` of an answer in a job of its own, and reads it right after this)
        var then = answer.then;
        if (typeof then !== 'function' || then === heldThen.value) return answer;
        return { __proto__: null, then: function (resolve, reject) { return counting(then, answer, [resolve, reject]); } };
      } catch (error) {
        caught(error);
        throw error;
      }
    }
    // An async generator answers with a promise that is rejected where it is called on anything else, whose text is in the error
    function stepMaker(original, key) {
      return { [key](value) {
        tick();
        if (caught === null) return apply(original, this, arguments);
        if (typeof this !== 'object' || this === null || !apply(isPrototypeOf, asyncGeneratorProto, [this])) {
          try {
            apply(sizeOfMap, this, []);
          } catch (error) {
            caught(error);
          }
        }
        return apply(original, this, arguments);
      } }[key];
    }
    function answerMaker(original) {
      return function () {
        tick();
        var answer = apply(original, this, []);
        if (typeof answer !== 'function') return answer;
        var replacement = apply(knownAnswer, answers, [answer]);
        if (replacement === undefined) {
          replacement = standIn(makers[answer.length](answer, ''), answer);
          apply(keepAnswer, answers, [answer, replacement]);
        }
        return replacement;
      };
    }
    function checked(original, key, isAccessor, holder) {
      if (typeof original !== 'function') return original;
      if (apply(isLeft, leftOut, [original]) || isConstructor(original)) {
        leave(original);
        return original;
      }
      var replacement = apply(known, checkedOnes, [original]);
      if (replacement !== undefined) return replacement;
      var length = original.length;
      replacement = standIn(
        key === 'toString'
          ? textMaker(original)
          : key === 'bind' && holder === functionProto
            ? bindMaker(original)
            : isAccessor && ofIntl.indexOf(holder) >= 0
              ? answerMaker(original)
              : !isAccessor && calls[key] !== undefined
                ? callingMaker(original, key, calls[key])
                : !isAccessor && inParts[key] !== undefined
                  ? partsMaker(original, key, inParts[key])
                : (quick[key] ? makers : longMakers)[length > 3 ? 0 : length](original, key),
        original
      );
      apply(keep, checkedOnes, [original, replacement]);
      return replacement;
    }
    function standIn(replacement, original) {
      var length = original.length;
      if (replacement.length !== length) define(replacement, 'length', { value: length, configurable: true });
      // (The name of \`trimLeft\` is \`trimStart\`)
      if (replacement.name !== original.name) define(replacement, 'name', { value: original.name, configurable: true });
      return replacement;
    }
    var heldThen = describe(promiseProto, 'then');
    var settled = realmThen(heldThen.value, isPromise, isProxy);
    heldThen.value = all || caught !== null ? thenMaker(settled.then, settled.handled) : settled.then;
    define(promiseProto, 'then', heldThen);
    ['next', 'return', 'throw'].forEach(function (key) {
      var held = describe(asyncGeneratorProto, key);
      held.value = standIn(stepMaker(held.value, key), held.value);
      define(asyncGeneratorProto, key, held);
      leave(held.value);
      apply(note, leftOut, [held.value]);
    });
    // (What a type is iterated with stays the engine's, and so under its other names: \`entries\` of a map, \`values\` and \`keys\` of a set)
    holders.forEach(function (holder) {
      var held = describe(holder, iteratorSymbol);
      if (held !== undefined && typeof held.value === 'function') apply(note, leftOut, [held.value]);
    });
    for (var i = 0; i < holders.length; i++) {
      var holder = holders[i];
      var keys = all ? keysOf(holder) : unseen;
      for (var k = 0; k < keys.length; k++) {
        var key = keys[k];
        var held = describe(holder, key);
        if (held === undefined) continue;
        if (!held.configurable || (apply(isLeft, left, [key]) && !(key === 'next' && calledByName.indexOf(holder) >= 0))
          // (The methods of a pattern go on by the flags that these getters answer with, see ./realm-long-lists)
          || (holder === patternProto && (key === 'exec' || !('value' in held)))
          // (The accounting looks for its own function there, see \`noted\` in ./realm-memory)
          || (holder === objectProto && key === '__proto__')) {
          leave(held.value);
          leave(held.get);
          leave(held.set);
          continue;
        }
        if ('value' in held) {
          var value = checked(held.value, key, false, holder);
          if (value === held.value) continue;
          held.value = value;
        } else {
          held.get = checked(held.get, key, true, holder);
          held.set = checked(held.set, key, true, holder);
        }
        define(holder, key, held);
      }
    }
    collections.forEach(freeze);
    if (!all) return;
    for (var g = 0; g < globalFunctions.length; g++) {
      var name = globalFunctions[g][0];
      var there = describe(realm, name);
      // (The application can have given another one. And what a flag of the process adds, like \`gc\`, cannot be replaced:
      // the runtime hides it from the script)
      if (there === undefined || !there.configurable || there.value !== globalFunctions[g][1]) continue;
      there.value = checked(there.value, name, false, realm);
      define(realm, name, there);
    }
  }
  return { readGlobals: readGlobals, checkBuiltIns: checkBuiltIns };
})()`;

const CHECKED_BUILT_INS_SCRIPT = new ReusableSandboxScript(REALM_CHECKED_BUILT_INS_SOURCE, {
  filename: 'checked-built-ins.js',
});
const LONG_LISTS_SCRIPT = new ReusableSandboxScript(REALM_LONG_LISTS_SOURCE, { filename: 'long-lists.js' });

/** What puts the deadline check of a run (`RealmDeadlineChecks.builtIn`) into the built-ins of its realm */
export interface RealmChecks {
  /** Into those that go through a list, before the accounting takes them (see ./realm-long-lists) */
  intoLists(tick: (isLong?: boolean) => void): void;
  /** To be called when the accounting is in place, and before the application's `globals` are */
  afterAccounting(): void;
  /**
   * Into the rest, after the scripts of the runtime have taken what they use, and before the prototypes are frozen
   *
   * @param collections The prototypes of the script's `Map` and `Set` (see ./realm-safe-globals), which are frozen here
   * @param accounting What refuses a list of arguments that is too long for the memory limit, and counts the text of an
   *   error and what a call of `then` makes
   */
  intoBuiltIns(
    tick: (isLong?: boolean) => void,
    collections: unknown,
    accounting: Pick<RealmAccounting, 'checkLength' | 'caught' | 'countThen'>,
  ): void;
}

/**
 * @param realm The realm, still pristine
 * @param all Whether the script runs without a watchdog, or can come to (see `ScriptJobs.hasAllChecks`)
 */
export function prepareRealmChecks(realm: vm.Context, all: boolean): RealmChecks {
  const { readGlobals, checkBuiltIns } = CHECKED_BUILT_INS_SCRIPT.runInContext(realm) as {
    readGlobals: () => void;
    checkBuiltIns: (
      tick: (isLong?: boolean) => void,
      all: boolean,
      collections: unknown,
      isProxy: unknown,
      isPromise: unknown,
      caught: RealmAccounting['caught'],
      countThen: RealmAccounting['countThen'],
    ) => void;
  };
  const checkLists = LONG_LISTS_SCRIPT.runInContext(realm) as (
    tick: (isLong?: boolean) => void,
    isProxy: unknown,
    unwatched: boolean,
  ) => (checkLength: RealmAccounting['checkLength']) => void;
  let intoCalls: ReturnType<typeof checkLists> = () => undefined;
  return {
    intoLists(tick) {
      intoCalls = checkLists(tick, utilTypes.isProxy, all);
    },
    afterAccounting: readGlobals,
    intoBuiltIns(tick, collections, accounting) {
      intoCalls(accounting.checkLength);
      checkBuiltIns(
        tick,
        all,
        collections,
        utilTypes.isProxy,
        utilTypes.isPromise,
        accounting.caught,
        accounting.countThen,
      );
    },
  };
}
