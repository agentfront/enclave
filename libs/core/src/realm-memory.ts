/**
 * Accounting for arrays that grow, inside a sandbox realm
 *
 * `memoryLimit` is an estimate over the operations that make data grow. For strings those are
 * concatenation and the amplifying methods (`repeat`, `padStart`, `padEnd`, `join`); `fill` was
 * the one array operation. An array could otherwise grow without the limit seeing it, and a few
 * dozen doublings are enough to exhaust the host's heap.
 *
 * The other methods that make text are counted here too: `split` by the elements it makes, and
 * `replace`, `replaceAll`, `concat`, `normalize`, the case conversions, the HTML methods (`link`,
 * `anchor`, `big`, ...), `encodeURI`, `encodeURIComponent` and `escape` by the chars they add to
 * their input. Of all but `normalize`, the case conversions and the HTML methods, a result that
 * could pass the limit is measured before it is made.
 * `String.raw` is counted by the text it makes, `match` with a global pattern by its matches.
 *
 * The source below is evaluated in the script's realm, after the string patches, while the
 * realm is still being set up. Three rules:
 *
 * 1. No single array is larger than the limit holds (8 bytes per element). Where the size of
 *    the result is known before the built-in runs, it is refused before; a built-in that turns
 *    a length into that many elements (`Array.from({ length })`, the copying methods on an array
 *    with holes, `fill`) is among those. Where it is not known (an iterable given to
 *    `Array.from`, a nesting given to `flat`), the built-in is stopped at the limit.
 *    The rule holds for lists a script does not keep as well: the arguments spread into a call or
 *    given to `apply`, the rest of a pattern in a declaration or an assignment statement, the items
 *    given to `Promise.all` and the functions like it, and, counted together, the lists in a text
 *    given to `JSON.parse` and the pairs of `Object.entries`. It holds for the set that `union` and
 *    `symmetricDifference` make of a Set from `globals`.
 * 2. What an operation ADDS is charged to the execution's total: the elements pushed, spliced
 *    or unshifted in, the elements `concat`, `flat`, `flatMap` and a spread literal add to the
 *    largest array they started from, the elements `Array.from` makes out of something that is
 *    not an array, the elements `fill` writes. A plain copy adds nothing.
 *    A list made of something that is not an array has only new elements: what `toArray` of an
 *    iterator collects, what a copying method makes of an object with a length, what
 *    `Object.keys` answers for a text.
 *    A list of the double VM's parent realm (`Object.keys`, a tool result) costs what a list of
 *    the script's own costs: what is added to it is charged, and the methods that make a longer
 *    list or a text out of it are this realm's, on a copy (see `onCopy`). So are the ones a script
 *    calls on a list or a text from `globals`; the membrane hands the list over as one of the host.
 * 3. What is checked is what the built-in works on. A built-in converts the length of its
 *    receiver and its arguments by the language's rules, after anything in front of it has
 *    looked at them: a length that is a text, a position beyond 32 bits, an object that answers
 *    differently the second time it is asked. So every length and every argument a decision
 *    rests on is converted here, once, the way the built-in converts it, and the built-in is
 *    given the converted value. This holds for the text methods as well (`join`,
 *    `toLocaleString`, `repeat`, `padStart`, `padEnd`), which are wrapped here for that reason.
 *    It holds for what a receiver holds as well. An object that is not an array can answer
 *    for its length and for each slot through an accessor, differently every time: where a
 *    decision rests on it, it is read here, once (its length, then each slot, with the object
 *    itself as the receiver of the read), and the built-in works on the plain copy.
 *    (`Array.from` and `Array.fromAsync` hand a mapping function one slot before they read the
 *    next: of them the length is read here, once, and each slot when the built-in asks.) `flat`
 *    reads the elements of arrays too, and `concat` asks every value whether it is spread,
 *    which code of the script can answer, for an array as for anything else; so the result of
 *    these two is built in the pass that counts it, and the built-in does not run (for
 *    `concat`: ATK-MEMACC-31). Otherwise an array is handed on as it is: its length is its
 *    own, and nothing here reads its elements before the built-in does. An array behind a
 *    proxy is not its own answer. Where a realm leaves a script the Proxy constructor, the
 *    script gets a stand-in for it that remembers the proxies it makes, and such a proxy is
 *    read like any object that states a length (ATK-MEMACC-21).
 * 4. No array has more slots than the limit holds, and no built-in works through more. The
 *    slots between the elements of an array hold nothing and cost nothing to make, but every
 *    built-in that goes by the length works through them, and one call into a built-in is
 *    finished by the engine: the deadline is not looked at inside it. So the length is what
 *    is bounded. A write that would give an array more slots than the limit holds is refused,
 *    and the slots a write adds are charged, the empty ones included: an element beyond the
 *    end and an assignment to `length` (the transform hands every such write to `__safe_set`
 *    and `__safe_slot`, see guardArrayWrites in @enclave-vm/ast), `Array(n)` under any name
 *    (the global is a guarded stand-in), `Object.assign`, the property definitions. And a
 *    built-in that works through its receiver is not given an object that states a longer
 *    length: of an object the length is read once, a built-in that reads works on a plain
 *    copy, and one that moves the slots of its receiver works on the object itself only when
 *    its length is a number it holds.
 *
 * BigInts have a size of their own, `MAX_BIGINT_BITS`, for the operators that lengthen them and for
 * `BigInt.asUintN`.
 *
 * What it does not cover: a copy is free, so a script can still hold many arrays that are each
 * within the limit; arguments, parsed JSON and object literals are not charged (the entries of a
 * Set or Map are, see ./realm-safe-globals). With no limit (0) none of the rules applies, the fourth included.
 * The limit is an estimate, not the engine's: where the host must survive whatever a script
 * allocates, the script belongs in a worker or a process of its own.
 *
 * @packageDocumentation
 */

import { REALM_TICK_FN } from './deadline-guard';
import { booleanLiteral, numericLiteral } from './enclave-options';
import { MAX_BIGINT_BITS } from './memory-tracker';

/** Bytes an array element is counted as. */
export const ARRAY_ELEMENT_BYTES = 8;

/** Name of the realm function that opens the accounting of an array literal with spreads. */
export const ARRAY_START_FN = '__safe_arrayStart';

/** Name of the realm function a spread source of an array literal passes through. */
export const ARRAY_SPREAD_FN = '__safe_spread';

/** Name of the realm function that closes the accounting of an array literal with spreads. */
export const ARRAY_FINISH_FN = '__safe_array';

/** Name of the realm function a source spread into the arguments of a call passes through (see transformLargeResults in @enclave-vm/ast). */
export const CALL_SPREAD_FN = '__safe_args';

/** Name of the realm function that closes the count of a call with more than one such source. */
export const CALL_LIST_FN = '__safe_argList';

/** Name of the realm function the source of a pattern with a rest element passes through. */
export const REST_SOURCE_FN = '__safe_restOf';

/** Name of the realm function a write `X[K] = V` goes through (see ARRAY_WRITE_SET_FN in @enclave-vm/ast). */
export const ARRAY_SET_FN = '__safe_set';

/** Name of the realm function that stands in for the target of every other write through a member. */
export const ARRAY_SLOT_FN = '__safe_slot';

/** Source of a list of pairs: a name of the realm's global object and the function defined under it. */
function helperTable(helpers: readonly (readonly [name: string, implementation: string])[]): string {
  return `[${helpers.map(([name, implementation]) => `[${JSON.stringify(name)}, ${implementation}]`).join(', ')}]`;
}

/** The methods of a text that make a longer one or a list of it: what a script calls on a String object of the host is this realm's. */
export const GROWING_TEXT_METHODS = [
  'repeat',
  'padStart',
  'padEnd',
  'concat',
  'replace',
  'replaceAll',
  'split',
  'normalize',
  'toUpperCase',
  'toLowerCase',
  'toLocaleUpperCase',
  'toLocaleLowerCase',
  'anchor',
  'big',
  'blink',
  'bold',
  'fixed',
  'fontcolor',
  'fontsize',
  'italics',
  'link',
  'small',
  'strike',
  'sub',
  'sup',
] as const;

/**
 * Source of a statement that patches the realm's array built-ins and defines the three helpers
 * the transformed code calls around an array literal with spreads.
 *
 * Evaluate it in the sandbox realm before any script code and before the realm's prototypes are
 * frozen, where `__host_memory_track__` is the realm-side function that charges the execution's
 * memory tracker. With `memoryLimit` 0 the helpers are defined and count nothing. With a limit,
 * the statement throws where a part of the accounting cannot be put in place (a global or a
 * method of the realm that cannot be replaced any more): the realm is then not set up, and no
 * script runs in it with a part of the checks off.
 *
 * With `setConstructor`, `constructor` of the realm's arrays names the stand-in for `Array` that
 * a script has. It is a switch of its own because it has a price. The built-ins read that property
 * for the kind of their result, and the engine leaves the read out as long as no realm of the
 * thread has written the property. Once one has, `slice`, `map`, `filter` and `splice` take the
 * engine's general path for every array of the thread, the host's included, for as long as the
 * thread lives, and `concat`, `flat` and `flatMap` do the read (about 50 ns a call). Without a
 * limit it has no effect.
 *
 * @param memoryLimit The execution's memory limit in bytes, 0 for none
 * @param setConstructor Whether `constructor` of an array names the stand-in for `Array`
 */
export function realmArrayAccountingSource(memoryLimit: number, setConstructor = false): string {
  return `
(function (memoryLimit, setConstructor, track, tick) {
  'use strict';
  // Everything the patched functions use is taken now: none of it is looked up again on an
  // object a script can write to.
  var apply = Reflect.apply;
  var isArray = Array.isArray;
  var defineProperty = Object.defineProperty;
  var objectCreate = Object.create;
  var ObjectCtor = Object;
  var construct = Reflect.construct;
  var reflectGet = Reflect.get;
  var ownKeys = Reflect.ownKeys;
  var getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  var charCodeAt = String.prototype.charCodeAt;
  var getPrototypeOf = Object.getPrototypeOf;
  var ProxyCtor = typeof Proxy === 'function' ? Proxy : undefined;
  var PromiseCtor = typeof Promise === 'function' ? Promise : undefined;
  var SetCtor = Set;
  var setHas = SetCtor.prototype.has;
  var setAdd = SetCtor.prototype.add;
  var BigIntCtor = typeof BigInt === 'function' ? BigInt : undefined;
  var RangeErrorCtor = RangeError;
  var TypeErrorCtor = TypeError;
  var StringCtor = String;
  var NumberCtor = Number;
  var arrayProto = Array.prototype;
  var arrayItems = arrayProto[Symbol.iterator];
  var hasOwn = ObjectCtor.prototype.hasOwnProperty;
  var stringProto = String.prototype;
  var ArrayCtor = Array;
  var iteratorSymbol = Symbol.iterator;
  var speciesSymbol = Symbol.species;
  var spreadableSymbol = Symbol.isConcatSpreadable;
  var asyncIteratorSymbol = Symbol.asyncIterator;
  var iteratorProto = getPrototypeOf(getPrototypeOf([][iteratorSymbol]()));
  var MAX_SAFE_INTEGER = 9007199254740991;
  var limited = memoryLimit > 0 && typeof track === 'function';
  var BYTES = ${ARRAY_ELEMENT_BYTES};
  // Charged to the tracker in batches: a call into the host for every pushed element is not
  // affordable, and what is pending is at most this much.
  var BATCH = 4096;
  var pending = 0;
  // How often the tracker has refused an allocation in this run, as the host reports it
  var refusals = 0;

  // A refusal goes through the tracker, which answers an amount over the limit with the
  // execution's memory-limit error; the RangeError is for a tracker that did not.
  function refuse(label, bytes) {
    // A finite amount: a length a script made up can be anything
    if (!(bytes <= MAX_SAFE_INTEGER)) bytes = MAX_SAFE_INTEGER;
    track(bytes > memoryLimit ? bytes : memoryLimit + 1);
    throw new RangeErrorCtor(label + ' would exceed memory limit');
  }

  /** Rule 1: an array of that many elements is not made. */
  function checkLength(length, label) {
    if (limited && typeof length === 'number' && length * BYTES + pending > memoryLimit) refuse(label, length * BYTES);
  }

  /** Rule 2: that many elements were added. */
  function charge(elements) {
    if (!limited || !(elements > 0)) return;
    chargeBytes(elements * BYTES);
  }

  function chargeBytes(amount) {
    pending += amount;
    // From the second refusal on, every charge goes to the tracker at once, before what it charges is added
    if (pending >= BATCH || refusals >= 2) {
      var bytes = pending;
      pending = 0;
      track(bytes);
    }
  }

  /** After a refusal: elements that would fill the batch, or any once the tracker refused twice, are refused before they are added. */
  function beforeAdding(elements, label) {
    if (!limited || refusals === 0 || !(elements > 0)) return;
    var bytes = elements * BYTES;
    if (refusals < 2 && pending + bytes < BATCH) return;
    var total = pending + bytes;
    pending = 0;
    track(total);
    throw new RangeErrorCtor(label + ' would exceed memory limit');
  }

  /** Both rules, for slots that are about to be made out of something that is not an array. */
  function makes(elements, label) {
    checkLength(elements, label);
    beforeAdding(elements, label);
    charge(elements);
  }

  /** One more item of a list that is as long as an iterator makes it. */
  function anotherItem(count) {
    checkLength(count, 'Iterator.toArray');
    beforeAdding(count, 'Iterator.toArray');
  }

  /** The chars a new text has beyond the text it was made from. */
  function chargeGrowth(result, before) {
    if (limited && typeof result === 'string' && result.length > before) chargeBytes((result.length - before) * 2);
  }

  function lengthOf(value) {
    return isArray(value) ? value.length : 0;
  }

  // Rule 3: the conversions of the language, done once. Each throws where the built-in would
  // (a Symbol, a BigInt), and may run code of the script (valueOf, toString): once.

  /** ToIntegerOrInfinity */
  function toInteger(value) {
    var number = +value;
    if (number !== number) return 0;
    if (number === Infinity || number === -Infinity) return number;
    return number < 0 ? -((-number) - ((-number) % 1)) : number - (number % 1);
  }

  /** ToUint32 */
  function toUint32(value) {
    return (+value) >>> 0;
  }

  /** ToLength */
  function toLength(value) {
    var integer = toInteger(value);
    if (integer <= 0) return 0;
    return integer > MAX_SAFE_INTEGER ? MAX_SAFE_INTEGER : integer;
  }

  /** A start or end argument relative to a length, as fill, slice and the like read it. */
  function relativeIndex(value, length, whenUndefined) {
    if (value === undefined) return whenUndefined;
    var relative = toInteger(value);
    if (relative < 0) {
      var fromEnd = length + relative;
      return fromEnd > 0 ? fromEnd : 0;
    }
    return relative < length ? relative : length;
  }

  /** ToString, for a value that is not null or undefined */
  function toText(value) {
    if (typeof value === 'string') return value;
    if (typeof value === 'symbol') throw new TypeErrorCtor('Cannot convert a Symbol value to a string');
    return StringCtor(value);
  }

  function isObject(value) {
    return value !== null && (typeof value === 'object' || typeof value === 'function');
  }

  /** ToObject: what a built-in works on. Null for a receiver the built-in refuses. */
  function toObject(value) {
    if (value === null || value === undefined) return null;
    return isObject(value) ? value : ObjectCtor(value);
  }

  /**
   * A plain array of what a source answers for its first slots. Each slot is asked once, with
   * the source itself as the receiver of the read; with \`holes\`, a slot the source does not
   * have stays empty. The caller has checked the length: this makes an array of it.
   */
  function snapshot(source, length, holes) {
    var copy = [];
    for (var i = 0; i < length; i++) {
      if (!holes || i in source) copy[i] = source[i];
    }
    if (copy.length !== length) copy.length = length;
    return copy;
  }

  /**
   * What a built-in is given to read a source by its length: the length that was checked, and
   * each slot when the built-in asks for it, read from the source itself. Nothing else (no
   * prototype, no iterator), so the built-in can only read it that way, and it reads a slot
   * when it gets to it, as it does on the source: what a mapping function changed in between
   * is what it finds. The handler has no prototype either: what a proxy looks up on its
   * handler is not looked up on an object a script can write to.
   */
  function slotsOf(source, length) {
    var handler = objectCreate(null);
    handler.get = function (target, key) {
      if (key === 'length') return length;
      return typeof key === 'string' ? source[key] : undefined;
    };
    return new ProxyCtor(objectCreate(null), handler);
  }

  /**
   * The empty array a built-in would make for a result of the receiver's kind
   * (ArraySpeciesCreate): null for a plain array, which the caller makes itself.
   */
  function emptyOfKind(receiver) {
    if (!isArray(receiver)) return null;
    var kind = receiver.constructor;
    if (kind === ArrayCtor) return null;
    if (isObject(kind)) {
      kind = kind[speciesSymbol];
      if (kind === null) kind = undefined;
    }
    if (kind === undefined || kind === ArrayCtor) return null;
    return construct(kind, [0]);
  }

  // The accounting is installed in full or the realm is not set up. A part of it that cannot
  // be put in place (a global or a method that cannot be replaced any more) is not skipped:
  // the checks that rest on it would be off, and nothing would say so.
  function cannotInstall(what) {
    throw new TypeErrorCtor('Array accounting: ' + what + ' of the realm cannot be replaced');
  }

  // A proxy a script makes answers for its length and its slots as its handler likes, and
  // \`Array.isArray\` says yes to a proxy of an array. Where a realm leaves a script the Proxy
  // constructor (the double VM at STANDARD and PERMISSIVE), the script gets a stand-in for it
  // that makes the same proxy and remembers it. A remembered proxy is not handed to a built-in
  // as an array: it is read once, like any object that states a length.
  var scriptProxies = null;
  var proxyMade = false;
  if (limited && ProxyCtor !== undefined) {
    if (typeof WeakSet !== 'function') cannotInstall('Proxy');
    var remember = WeakSet.prototype.add;
    var remembered = WeakSet.prototype.has;
    var makeRevocable = ProxyCtor.revocable;
    scriptProxies = new WeakSet();
    var ProxyStandIn = function Proxy(target, handler) {
      if (new.target === undefined) throw new TypeErrorCtor("Constructor Proxy requires 'new'");
      var made = new ProxyCtor(target, handler);
      apply(remember, scriptProxies, [made]);
      proxyMade = true;
      return made;
    };
    // Like the built-in, it has no prototype of its own to give
    ProxyStandIn.prototype = undefined;
    defineProperty(ProxyStandIn, 'revocable', {
      value: function revocable(target, handler) {
        var pair = apply(makeRevocable, ProxyCtor, [target, handler]);
        apply(remember, scriptProxies, [pair.proxy]);
        proxyMade = true;
        return pair;
      },
      writable: true,
      enumerable: false,
      configurable: true
    });
    try {
      defineProperty(globalThis, 'Proxy', { value: ProxyStandIn, writable: true, enumerable: false, configurable: true });
    } catch (e) {
      cannotInstall('Proxy');
    }
  }

  function isScriptProxy(value) {
    return proxyMade && isObject(value) && apply(remembered, scriptProxies, [value]);
  }

  /** An array that answers for itself: not one behind a proxy a script made. */
  function ownArray(value) {
    return isArray(value) && !isScriptProxy(value);
  }

  // Rule 4: no array has more slots than the limit holds, and no built-in walks more.

  /** The index a property key is on an array, or -1. */
  function arrayIndex(key) {
    if (typeof key === 'number') return (key >>> 0) === key && key !== 4294967295 ? key : -1;
    if (typeof key !== 'string') return -1;
    var number = +key;
    return (number >>> 0) === number && number !== 4294967295 && StringCtor(number) === key ? number : -1;
  }

  /** ToPropertyKey, done once: what a member access makes of the key. */
  function propertyKey(key) {
    var type = typeof key;
    return type === 'string' || type === 'symbol' || type === 'number' ? key : StringCtor(key);
  }

  /**
   * A write to an array through its length or through an index beyond its end: refused when it
   * would give the array more slots than the limit holds, and charged for the slots it adds
   * (the slots between the old end and the new one are part of what a built-in walks).
   * Returns the value to write: for the length, the number it was converted to, once.
   */
  function growing(target, key, value) {
    // The bound is checked whatever the array says its length is now: behind a proxy that is
    // not the array's own answer
    if (key === 'length') {
      var wanted = +value;
      checkLength(wanted, 'Array length');
      var before = target.length;
      if (wanted > before) charge(wanted - before);
      return wanted;
    }
    var index = arrayIndex(key);
    if (index >= 0) {
      checkLength(index + 1, 'Array index');
      var length = target.length;
      if (index >= length) charge(index + 1 - length);
    }
    return value;
  }

  /** \`target[key] = value\`, with the key converted once and an array kept within the limit. */
  function guardedSet(target, key, value) {
    // The common write: a number that is inside the array. Nothing grows, nothing to convert.
    // (Not for an array behind a proxy a script made: the length it states is not the array's.)
    if (typeof key === 'number' && key >= 0 && isArray(target) && !(proxyMade && isScriptProxy(target)) && key < target.length) {
      target[key] = value;
      return value;
    }
    var k = propertyKey(key);
    if (limited && isArray(target)) {
      target[k] = growing(target, k, value);
    } else {
      target[k] = value;
    }
    return value;
  }

  /**
   * What stands in for \`X[K]\` where it is written in another way than \`X[K] = V\` (a compound
   * assignment, \`++\`, a target in a destructuring pattern or in the head of a loop): an object
   * whose one member \`v\` reads and writes that slot, so the write is the guarded one.
   */
  function Slot(target, key) {
    this.t = target;
    this.k = propertyKey(key);
  }
  Slot.prototype = ObjectCtor.freeze(objectCreate(null, {
    v: {
      get: function () { return this.t[this.k]; },
      set: function (value) { guardedSet(this.t, this.k, value); },
      enumerable: false,
      configurable: false
    }
  }));
  function slot(target, key) {
    return new Slot(target, key);
  }

  /**
   * The receiver of a built-in that reads its receiver by its length. An array is itself: its
   * length is its own, and it has no more slots than a script could give it. Anything else is
   * read here, once, into a plain array of the length it states, which is checked first. Null
   * for a receiver the built-in refuses by itself.
   */
  function walked(self, label) {
    if (isArray(self) && !(proxyMade && isScriptProxy(self))) return self;
    var receiver = toObject(self);
    if (receiver === null) return null;
    var length = toLength(receiver.length);
    checkLength(length, label);
    return snapshot(receiver, length, true);
  }

  /**
   * Whether a built-in that moves the slots of its receiver can be given the receiver itself:
   * an array, or an object whose length is a number it holds (checked here) or that has none.
   * The built-in reads the length again, and such a length answers the same.
   */
  function movable(self, label) {
    if (!isObject(self) || ownArray(self)) return true;
    if (isScriptProxy(self)) return false;
    var held = getOwnPropertyDescriptor(self, 'length');
    if (held === undefined) return !('length' in self);
    if (!('value' in held) || typeof held.value !== 'number') return false;
    checkLength(toLength(held.value), label);
    return true;
  }

  /**
   * A built-in that moves the slots of its receiver, applied to a receiver whose length is
   * computed (an accessor, an inherited length, a proxy a script made): the receiver is read
   * once into a plain array, the built-in works on that, and the result is written back.
   */
  function moveThroughCopy(original, self, given, label) {
    var length = toLength(self.length);
    checkLength(length, label);
    var copy = snapshot(self, length, true);
    var result = apply(original, copy, given);
    var after = copy.length;
    for (var i = 0; i < after; i++) {
      if (i in copy) guardedSet(self, i, copy[i]);
      else delete self[i];
    }
    for (var gone = after; gone < length; gone++) delete self[gone];
    guardedSet(self, 'length', after);
    return result === copy ? self : result;
  }

  /** Rule 1, for a text: that many characters are not made. */
  function checkText(characters, label) {
    if (limited && characters * 2 + pending > memoryLimit) refuse(label, characters * 2);
  }

  // An iterator is asked for its items by built-ins, spreads and patterns that make one list of them,
  // and only it knows how many there are: it is given to them as one that counts each item before
  // it is handed over. The iterator is asked for once, and each step is read once. One item too many
  // ends the iterator: whoever asks for the items does not close one that throws.
  function countedSteps(iterator, another) {
    if (!isObject(iterator)) throw new TypeErrorCtor('Result of the Symbol.iterator method is not an object');
    var next = iterator.next;
    return objectCreate(iteratorProto, {
      next: { value: function () {
        var step = apply(next, iterator, []);
        if (!isObject(step)) throw new TypeErrorCtor('Iterator result is not an object');
        if (step.done) return { done: true, value: undefined };
        var value = step.value;
        try {
          another(value);
        } catch (refusal) {
          try {
            var close = iterator.return;
            if (typeof close === 'function') apply(close, iterator, []);
          } catch (e) { /* the refusal is the answer */ }
          throw refusal;
        }
        return { done: false, value: value };
      } },
      return: { value: function () {
        var close = iterator.return;
        return typeof close === 'function' ? apply(close, iterator, arguments) : { done: true, value: arguments[0] };
      } }
    });
  }

  /**
   * What stands for a source that is not a plain list (see \`isPlainList\`): its Symbol.iterator, read
   * once, and each of its items counted. An array of a class yields what it has: \`known\` is told its size.
   */
  function countedItems(source, another, known) {
    var iterate = source === null || source === undefined ? undefined : source[iteratorSymbol];
    if (typeof iterate !== 'function') {
      throw new TypeErrorCtor((isObject(source) ? typeof source : StringCtor(source)) + ' is not iterable');
    }
    var hasItsItems = iterate === arrayItems && ownArray(source);
    if (hasItsItems) known(source.length);
    var counted = {};
    counted[iteratorSymbol] = { value: function () {
      var iterator = apply(iterate, source, []);
      return hasItsItems ? iterator : countedSteps(iterator, another);
    } };
    return objectCreate(null, counted);
  }

  /** Counts up to the slots of one list, which has \`before\` items already */
  function oneList(label, before) {
    var count = before || 0;
    return function () { checkLength(++count, label); };
  }

  /**
   * Whether the engine is given a source as it is: a text (at most as many items as it has characters),
   * and an array that has its Symbol.iterator from Array.prototype. (A list of the membrane states no
   * prototype.) Its size is known before it is spread.
   */
  function isPlainList(source) {
    if (typeof source === 'string') return true;
    if (!ownArray(source) || apply(hasOwn, source, [iteratorSymbol])) return false;
    var proto = null;
    try {
      proto = getPrototypeOf(source);
    } catch (error) {
      // The engine does not take that answer for a frozen list, whose items are counted like those of a class
      if (!(error instanceof TypeErrorCtor)) throw error;
      return false;
    }
    return proto === null || (proto === arrayProto && proto[iteratorSymbol] === arrayItems);
  }

  /**
   * How many items a plain list has. A text has one for each character, some of two units: they are
   * counted where its units would be too many after \`before\` others.
   */
  function itemsOf(source, before) {
    var items = source.length;
    if (typeof source !== 'string' || (before + items) * BYTES + pending <= memoryLimit) return items;
    for (var i = items - 1; i > 0; i--) {
      if (tick !== null && (i & 4095) === 0) tick();
      if ((apply(charCodeAt, source, [i]) & 0xfc00) === 0xdc00 && (apply(charCodeAt, source, [i - 1]) & 0xfc00) === 0xd800) {
        items--;
        i--;
      }
    }
    return items;
  }

  /** A source whose items become one list, after \`before\` others: one of a size that was checked, or what counts its items. */
  function collected(source, label, before) {
    if (!limited) return source;
    var others = before || 0;
    if (!isPlainList(source)) {
      return countedItems(source, oneList(label, others), function (length) { checkLength(others + length, label); });
    }
    checkLength(others + itemsOf(source, others), label);
    return source;
  }

  /**
   * The arguments \`apply\` is given (CreateListFromArrayLike): a list as it is, and anything else
   * read once into one, of the length it states. What is not an object the built-in answers for.
   */
  function argumentList(given, label) {
    if (!limited || !isObject(given)) return given;
    if (ownArray(given)) {
      checkLength(given.length, label);
      return given;
    }
    var length = toLength(given.length);
    checkLength(length, label);
    return snapshot(given, length, false);
  }

  function patch(holder, name, make) {
    var original = holder[name];
    if (typeof original !== 'function') return;
    var replacement = make(original);
    // The replacement answers for its name and its number of parameters like the built-in
    try {
      defineProperty(replacement, 'name', { value: name, writable: false, enumerable: false, configurable: true });
      defineProperty(replacement, 'length', { value: original.length, writable: false, enumerable: false, configurable: true });
    } catch (e) { /* left as it is */ }
    try {
      defineProperty(holder, name, { value: replacement, writable: true, enumerable: false, configurable: true });
    } catch (e) {
      cannotInstall(name);
    }
  }

  /** Before Object.entries: see where it is patched. Answers with the pairs where it makes them itself. */
  var checkEntries = function () {};

  // What Symbol.iterator of an iterator helper is, and the functions the membrane answers with for one
  // of another realm (see onHelper)
  var helperItems;
  var foreignHelperItems = new WeakSet();
  var addTo = WeakSet.prototype.add;
  var isIn = WeakSet.prototype.has;

  // The method \`name\` of this realm on \`copy\`, a copy of \`list\` (see onCopy). \`ofCopy\` holds
  // the methods it runs, taken once the patches are in place.
  var ofCopy = objectCreate(null);
  // The same for the methods of a text (see onText)
  var ofText = objectCreate(null);
  function applied(name, copy, given, list, fillNext) {
    if (name === 'toArray') {
      charge(copy.length);
      return copy;
    }
    if (name === 'join' || name === 'toString' || name === 'toLocaleString') {
      var between = name === 'join' && given[0] !== undefined ? toText(given[0]) : ',';
      return ofCopy.joined(copy, 'Array.' + name, between, name !== 'toLocaleString' ? toText : function (item) {
        return toText(item.toLocaleString(given[0], given[1]));
      }, ofCopy.join, list, fillNext);
    }
    if (name === 'flatMap' && typeof given[0] === 'function') {
      // The callback is handed the list, not the copy. It can change the list, so the next item
      // is put into the copy when it is done with this one.
      var callback = given[0];
      return apply(ofCopy.flatMap, copy, [function (value, index) {
        var made = apply(callback, this, [value, index, list]);
        fillNext(copy, index + 1);
        return made;
      }, given[1]]);
    }
    if (name === 'flat') return ofCopy.flattened(copy, given[0], fillNext);
    return apply(ofCopy[name], copy, given);
  }

  if (limited) {
    // push, unshift: every argument is a new element
    patch(arrayProto, 'push', function (original) {
      return function push() {
        charge(arguments.length);
        return apply(original, this, arguments);
      };
    });
    // The global Array, once it is the guarded one (see the end of this block)
    var guardedArray = null;
    patch(arrayProto, 'unshift', function (original) {
      return function unshift() {
        charge(arguments.length);
        if (!movable(this, 'Array.unshift')) return moveThroughCopy(original, this, arguments, 'Array.unshift');
        return apply(original, this, arguments);
      };
    });
    // splice: the arguments after the first two are inserted
    patch(arrayProto, 'splice', function (original) {
      return function splice() {
        if (arguments.length > 2) charge(arguments.length - 2);
        var removed = movable(this, 'Array.splice')
          ? apply(original, this, arguments)
          : moveThroughCopy(original, this, arguments, 'Array.splice');
        // What an array gives up it had; out of anything else the list is new
        if (!isArray(this)) charge(lengthOf(removed));
        return removed;
      };
    });
    // concat: the result has, for the receiver and each argument, its elements or itself. It
    // is built here, in the pass that counts it and in the order the built-in works: each value
    // is asked once whether it is spread (the language's symbol for it, otherwise whether it
    // is an array), a value that is spread is asked once for its length and once for each
    // slot, and the count is checked before the slots are copied. The built-in does not run.
    // It would ask every value again, and what answers can be code of the script (an accessor
    // on an array, the constructor of the receiver's kind): an array that was counted could
    // hold more by the time the built-in copies it, as often as it is named.
    function copySlots(target, at, source, length) {
      // A slot that is not there stays empty in the result
      for (var k = 0; k < length; k++) {
        if (k in source) target[at + k] = source[k];
      }
    }
    patch(arrayProto, 'concat', function (original) {
      return function concat() {
        var receiver = toObject(this);
        if (receiver === null) return apply(original, this, arguments);
        // The result is of the receiver's kind, and is made first, as in the built-in
        var ofKind = emptyOfKind(receiver);
        var plain = ofKind === null;
        var target = plain ? [] : ofKind;
        if (plain) {
          // A first size for the result, so that it is not made in steps: what the arrays
          // among the values hold now. It decides nothing. Every value is asked and counted
          // below, and the result ends with the length that was counted.
          var expected = 0;
          for (var e = -1; e < arguments.length; e++) {
            var one = e < 0 ? receiver : arguments[e];
            expected += ownArray(one) ? one.length : 1;
          }
          if (expected * BYTES <= memoryLimit) target.length = expected;
        }
        var count = 0;
        var own = 0;
        for (var i = -1; i < arguments.length; i++) {
          var item = i < 0 ? receiver : arguments[i];
          var spread = false;
          if (isObject(item)) {
            var flag = item[spreadableSymbol];
            spread = flag === undefined ? isArray(item) : !!flag;
          }
          if (!spread) {
            checkLength(count + 1, 'Array.concat');
            beforeAdding(count + 1 - own, 'Array.concat');
            if (plain) {
              target[count] = item;
            } else {
              defineProperty(target, count, { value: item, writable: true, enumerable: true, configurable: true });
            }
            count++;
            continue;
          }
          var length = toLength(item.length);
          checkLength(count + length, 'Array.concat');
          if (i < 0 && ownArray(item)) own = length;
          beforeAdding(count + length - own, 'Array.concat');
          if (plain) {
            copySlots(target, count, item, length);
          } else {
            for (var k = 0; k < length; k++) {
              if (!(k in item)) continue;
              defineProperty(target, count + k, { value: item[k], writable: true, enumerable: true, configurable: true });
            }
          }
          count += length;
        }
        target.length = count;
        charge(count - own);
        return target;
      };
    });

    // flat: the result is built here, in the pass that counts it, to the depth the built-in
    // flattens. Each slot is asked once (is it there, what is it) and each nested array for its
    // length once, so what is counted is what the result is made of. The pass walks the nesting
    // with a list of its own, so the depth of the nesting is not the depth of a call stack, and
    // it stops at the limit: by the slots counted so far, and by the arrays entered (an array
    // of empty arrays has nothing to count and everything to visit). \`fillInside\`, given for a copy
    // of a list of another realm (see onCopy), copies an array inside it, when the pass enters it.
    function flatten(root, rootLength, levels, target, plain, own, fillInside) {
      var budget = memoryLimit / BYTES;
      var slots = rootLength;
      var entered = 0;
      if (slots > budget) refuse('Array.flat', slots * BYTES);
      var sources = [root];
      var lengths = [rootLength];
      var depths = [levels];
      var next = [0];
      var top = 0;
      var count = 0;
      while (top >= 0) {
        var index = next[top];
        if (index >= lengths[top]) {
          top--;
          continue;
        }
        next[top] = index + 1;
        var source = sources[top];
        // A slot that is not there is left out, as in the built-in
        if (!(index in source)) continue;
        var item = source[index];
        if (depths[top] >= 1 && isArray(item)) {
          // The slot gives way to what the array holds
          var length = toLength(item.length);
          slots += length - 1;
          entered++;
          if (slots > budget || entered > budget) {
            refuse('Array.flat', (slots > entered ? slots : entered) * BYTES);
          }
          top++;
          var inside = [];
          sources[top] = fillInside !== undefined && fillInside(inside, 0, false, item) ? inside : item;
          lengths[top] = length;
          depths[top] = depths[top - 1] - 1;
          next[top] = 0;
          continue;
        }
        beforeAdding(count + 1 - own, 'Array.flat');
        if (plain) {
          target[count] = item;
        } else {
          defineProperty(target, count, { value: item, writable: true, enumerable: true, configurable: true });
        }
        count++;
      }
      return count;
    }
    function flattened(receiver, depth, fillInside) {
      var length = toLength(receiver.length);
      var levels = depth === undefined ? 1 : toInteger(depth);
      if (levels < 0) levels = 0;
      var ofKind = emptyOfKind(receiver);
      var target = ofKind === null ? [] : ofKind;
      var own = isArray(receiver) ? length : 0;
      var count = flatten(receiver, length, levels, target, ofKind === null, own, fillInside);
      charge(count - own);
      return target;
    }
    patch(arrayProto, 'flat', function (original) {
      return function flat(depth) {
        var receiver = toObject(this);
        return receiver === null ? apply(original, this, arguments) : flattened(receiver, depth);
      };
    });
    // flatMap: what the callback hands back is counted as it comes
    patch(arrayProto, 'flatMap', function (original) {
      return function flatMap(callback, thisArg) {
        if (typeof callback !== 'function') return apply(original, this, arguments);
        var receiver = walked(this, 'Array.flatMap');
        if (receiver === null) return apply(original, this, arguments);
        var produced = 0;
        var base = lengthOf(this);
        var result = apply(original, receiver, [function (value, index, array) {
          var item = apply(callback, this, [value, index, array]);
          if (isScriptProxy(item) && isArray(item)) {
            // An array behind a proxy a script made: the built-in gets what was counted
            var length = toLength(item.length);
            produced += length;
            checkLength(produced, 'Array.flatMap');
            beforeAdding(produced - base, 'Array.flatMap');
            return snapshot(item, length, true);
          }
          produced += isArray(item) ? item.length : 1;
          checkLength(produced, 'Array.flatMap');
          beforeAdding(produced - base, 'Array.flatMap');
          return item;
        }, thisArg]);
        charge(lengthOf(result) - base);
        return result;
      };
    });
    // The copying methods turn every slot of the receiver into an element, holes included.
    // Of something that is not an array they get a plain copy, of the length that was checked.
    var copying = ['toSorted', 'toReversed', 'toSpliced', 'with'];
    for (var c = 0; c < copying.length; c++) {
      (function (name) {
        patch(arrayProto, name, function (original) {
          return function () {
            var receiver = toObject(this);
            if (receiver === null) return apply(original, this, arguments);
            var length = toLength(receiver.length);
            var array = ownArray(receiver);
            // A copy of an array adds what is inserted beyond what is skipped, of anything else all of it
            var added = isArray(receiver) ? 0 : length;
            // The copy that is made of something that is not an array has its length
            if (!array) checkLength(length, 'Array.' + name);
            var given = arguments;
            if (name === 'toSpliced') {
              // The result has the receiver's slots, less the ones skipped, plus the ones
              // inserted: worked out here by the built-in's rules, and the built-in gets the
              // two numbers
              var start = relativeIndex(arguments[0], length, 0);
              var skip = arguments.length === 0 ? 0 : arguments.length === 1 ? length - start : toInteger(arguments[1]);
              if (skip < 0) skip = 0;
              if (skip > length - start) skip = length - start;
              var inserted = arguments.length > 2 ? arguments.length - 2 : 0;
              checkLength(length + inserted - skip, 'Array.toSpliced');
              added += inserted - skip;
              given = [start, skip];
              for (var g = 2; g < arguments.length; g++) given[g] = arguments[g];
            } else {
              checkLength(length, 'Array.' + name);
            }
            beforeAdding(added, 'Array.' + name);
            var made = apply(original, array ? receiver : snapshot(receiver, length, false), given);
            charge(added);
            return made;
          };
        });
      })(copying[c]);
    }
    // Array.from. Of something with a length: that many elements, whatever is behind it. Of
    // something that is iterated: as many as it yields, so the built-in is stopped at the
    // limit by the mapping function it calls for each element. Which of the two it is, is
    // decided here, once, for an array as for anything else: the built-in is given a source
    // that can only be read that way.
    patch(ArrayCtor, 'from', function (original) {
      return function from(items, mapFn, thisArg) {
        // What the built-in refuses by itself, it refuses before it makes anything
        if (items === null || items === undefined) return apply(original, this, arguments);
        if (mapFn !== undefined && typeof mapFn !== 'function') return apply(original, this, arguments);

        var source = items;
        var iterate = items[iteratorSymbol];
        if (iterate === undefined || iterate === null) {
          var receiver = toObject(items);
          var length = toLength(receiver.length);
          checkLength(length, 'Array.from');
          source = slotsOf(receiver, length);
        } else if (typeof iterate !== 'function') {
          // What the built-in answers for an iterator that cannot be called: answered here, so
          // that it is not asked a second time
          throw new TypeErrorCtor('Array.from: the iterator of the source is not a function');
        } else if (isObject(items)) {
          var held = {};
          held[iteratorSymbol] = { value: function () { return apply(iterate, items, []); } };
          source = objectCreate(null, held);
        }

        var produced = 0;
        var mapped = mapFn !== undefined;
        // The guarded Array stands for the built-in one: what is made here is counted here
        var result = apply(original, this === guardedArray ? ArrayCtor : this, [source, function (value, index) {
          produced++;
          if (produced * BYTES > memoryLimit) refuse('Array.from', produced * BYTES);
          // A copy of an array is not counted; anything else is, and after a refusal it is refused before it is added
          if (!isArray(items)) beforeAdding(produced, 'Array.from');
          return mapped ? apply(mapFn, this, [value, index]) : value;
        }, thisArg]);
        checkLength(lengthOf(result), 'Array.from');
        if (!isArray(items)) charge(lengthOf(result));
        return result;
      };
    });

    // toArray, of every iterator (the built-in ones, the helpers, generators): what the iterator
    // yields is new, and is counted as it comes. How many items there are only the iterator knows.
    patch(iteratorProto, 'toArray', function (original) {
      return function toArray() {
        if (!isObject(this)) return apply(original, this, arguments);
        // (The iterator is the one it is called on, whatever its Symbol.iterator answers)
        var iterator = this;
        var held = objectCreate(null);
        held[iteratorSymbol] = function () { return iterator; };
        var list = [];
        var count = 0;
        for (var value of held) {
          // Asked for every item once the tracker has refused, otherwise for every 256th
          if (refusals !== 0 || (count & 255) === 0) anotherItem(count + 1);
          list[count++] = value;
        }
        checkLength(count, 'Iterator.toArray');
        charge(count);
        return list;
      };
    });

    // Object.keys, values, entries and getOwnPropertyNames of a text: an item for each character,
    // counted like the ones Array.from makes of it.
    var stringValueOf = stringProto.valueOf;
    function standsForText(value, first) {
      // A String object: its first member is its first character. Asked only when the list begins that way.
      if (!isObject(value) || isArray(value)) return false;
      if (isArray(first)) first = first[0];
      if (typeof first !== 'string' || first.length !== 1) return false;
      if (getOwnPropertyDescriptor(value, 'length') === undefined) return false;
      try {
        apply(stringValueOf, value, []);
        return true;
      } catch (e) {
        return false;
      }
    }
    var keysOf = ObjectCtor.keys;
    // Object.entries makes a pair for each member: two slots, and the one that holds the pair
    checkEntries = function (value) {
      if (typeof value === 'string') checkLength(value.length * 3, 'Object.entries');
      if (!isObject(value)) return;
      // (What a script's own proxy has is asked for once, so its pairs are made here)
      if (isScriptProxy(value)) return entriesOf(value);
      // (An array can have members beside its items)
      if (!(isArray(value) && value.length * 3 * BYTES > memoryLimit) && ownKeys(value).length * 3 * BYTES <= memoryLimit) return;
      checkLength(apply(keysOf, ObjectCtor, [value]).length * 3, 'Object.entries');
      // (The value of one member can change which of the next ones are listed: counted as they come)
      var pairs = entriesOf(value);
      if (pairs.length > 0 && standsForText(value, pairs[0])) makes(pairs.length, 'Object.entries');
      return pairs;
    };
    function entriesOf(value) {
      var keys = ownKeys(value);
      var pairs = [];
      for (var i = 0; i < keys.length; i++) {
        if (typeof keys[i] !== 'string') continue;
        var own = getOwnPropertyDescriptor(value, keys[i]);
        if (own === undefined || !own.enumerable) continue;
        checkLength((pairs.length + 1) * 3, 'Object.entries');
        pairs[pairs.length] = [keys[i], value[keys[i]]];
      }
      return pairs;
    }
    var listing = ['keys', 'values', 'entries', 'getOwnPropertyNames'];
    for (var o = 0; o < listing.length; o++) {
      (function (name) {
        var label = 'Object.' + name;
        patch(ObjectCtor, name, function (original) {
          return function (value) {
            // (The names of a text include its length)
            var pairs = name === 'entries' ? checkEntries(value) : undefined;
            if (pairs !== undefined) return pairs;
            if (typeof value === 'string') makes(value.length + (name === 'getOwnPropertyNames' ? 1 : 0), label);
            var list = apply(original, this, arguments);
            if (typeof value !== 'string' && list.length > 0 && standsForText(value, list[0])) makes(list.length, label);
            return list;
          };
        });
      })(listing[o]);
    }

    // fill: the range is worked out here, by the built-in's rules, checked and charged, and
    // the built-in gets the range as two numbers. Something that is not an array is filled
    // here: the built-in would read its length again.
    patch(arrayProto, 'fill', function (original) {
      return function fill(value, start, end) {
        if (!isObject(this)) return apply(original, this, arguments);
        var array = ownArray(this);
        var length = array ? this.length : toLength(this.length);
        var from = relativeIndex(start, length, 0);
        var to = relativeIndex(end, length, length);
        var count = to > from ? to - from : 0;
        checkLength(count, 'Array.fill');
        if (array) {
          // The slots of an array were charged when it got them
          return apply(original, this, [value, from, to]);
        }
        charge(count);
        for (var i = from; i < to; i++) {
          this[i] = value;
        }
        return this;
      };
    });

    // Every other built-in that works through its receiver by its length. One call into such a
    // built-in is finished by the engine, however long the length says the receiver is: the
    // deadline is not looked at inside it. So none of them is given a length above what an
    // array may have, whether the receiver is an array with that many slots (most of them
    // empty) or an object that states the length.
    var reading = [
      'indexOf', 'lastIndexOf', 'includes', 'forEach', 'map', 'filter', 'some', 'every', 'reduce',
      'reduceRight', 'find', 'findIndex', 'findLast', 'findLastIndex', 'slice', 'keys', 'values', 'entries'
    ];
    for (var r = 0; r < reading.length; r++) {
      (function (name) {
        var label = 'Array.' + name;
        var copies = name === 'map' || name === 'filter' || name === 'slice';
        patch(arrayProto, name, function (original) {
          return function () {
            var receiver = walked(this, label);
            var result = apply(original, receiver === null ? this : receiver, arguments);
            // A copy of an array adds nothing; out of anything else the list is new
            if (copies && !isArray(this)) charge(lengthOf(result));
            return result;
          };
        });
      })(reading[r]);
    }
    var moving = ['reverse', 'sort', 'copyWithin', 'shift'];
    for (var m = 0; m < moving.length; m++) {
      (function (name) {
        var label = 'Array.' + name;
        patch(arrayProto, name, function (original) {
          return function () {
            if (!movable(this, label)) return moveThroughCopy(original, this, arguments, label);
            return apply(original, this, arguments);
          };
        });
      })(moving[m]);
    }

    // The other ways to write to an array. Each is the guarded write, or checked like it.
    patch(ObjectCtor, 'assign', function (original) {
      return function assign(target) {
        if (!isArray(target)) return apply(original, this, arguments);
        for (var s = 1; s < arguments.length; s++) {
          var source = arguments[s];
          if (source === null || source === undefined) continue;
          var from = ObjectCtor(source);
          var keys = ownKeys(from);
          for (var i = 0; i < keys.length; i++) {
            var held = getOwnPropertyDescriptor(from, keys[i]);
            if (held !== undefined && held.enumerable) guardedSet(target, keys[i], from[keys[i]]);
          }
        }
        return target;
      };
    });
    // A descriptor, read once: the built-in reads its members again
    var descriptorMembers = ['enumerable', 'configurable', 'value', 'writable', 'get', 'set'];
    function pinned(descriptor) {
      if (!isObject(descriptor)) return descriptor;
      var copy = objectCreate(null);
      for (var d = 0; d < descriptorMembers.length; d++) {
        if (descriptorMembers[d] in descriptor) copy[descriptorMembers[d]] = descriptor[descriptorMembers[d]];
      }
      return copy;
    }
    // The key and the descriptor a definition on an array is made with
    function definition(target, key, descriptor) {
      var k = propertyKey(key);
      var copy = pinned(descriptor);
      if (isObject(copy)) {
        if (k !== 'length') growing(target, k, undefined);
        else if ('value' in copy) copy.value = growing(target, k, copy.value);
      }
      return [target, k, copy];
    }
    var defineOne = ObjectCtor.defineProperty;
    patch(ObjectCtor, 'defineProperty', function (original) {
      return function defineProperty(target, key, descriptor) {
        if (!isArray(target)) return apply(original, this, arguments);
        return apply(original, this, definition(target, key, descriptor));
      };
    });
    patch(ObjectCtor, 'defineProperties', function (original) {
      return function defineProperties(target, properties) {
        if (!isArray(target) || properties === null || properties === undefined) return apply(original, this, arguments);
        var from = ObjectCtor(properties);
        var keys = ownKeys(from);
        for (var i = 0; i < keys.length; i++) {
          var held = getOwnPropertyDescriptor(from, keys[i]);
          if (held !== undefined && held.enumerable) apply(defineOne, ObjectCtor, definition(target, keys[i], from[keys[i]]));
        }
        return target;
      };
    });
    if (typeof Reflect === 'object' && Reflect !== null) {
      patch(Reflect, 'defineProperty', function (original) {
        return function defineProperty(target, key, descriptor) {
          if (!isArray(target)) return apply(original, this, arguments);
          return apply(original, this, definition(target, key, descriptor));
        };
      });
      patch(Reflect, 'set', function (original) {
        return function set(target, key, value, receiver) {
          // The write lands on the receiver, which is the target unless one is given
          var landing = arguments.length > 3 ? receiver : target;
          if (!isArray(landing)) return apply(original, this, arguments);
          var k = propertyKey(key);
          var written = growing(landing, k, value);
          return apply(original, this, arguments.length > 3 ? [target, k, written, receiver] : [target, k, written]);
        };
      });
    }
    var legacy = ['__defineGetter__', '__defineSetter__'];
    for (var l = 0; l < legacy.length; l++) {
      (function (name) {
        patch(ObjectCtor.prototype, name, function (original) {
          return function (key, accessor) {
            if (!isArray(this)) return apply(original, this, arguments);
            var k = propertyKey(key);
            growing(this, k, undefined);
            return apply(original, this, [k, accessor]);
          };
        });
      })(legacy[l]);
    }

    // Array(n) and new Array(n) make n slots: checked and charged like every other way to get
    // them. The global is put behind a proxy for that (made here, while the realm still has
    // the means), so it holds for every way to call it. \`Array.prototype.constructor\` stays the
    // built-in, which the results of the built-ins are made with, unless \`setConstructor\` is set.
    patch(ArrayCtor, 'of', function (original) {
      return function of() {
        // (A list of its arguments, like Array(a, b) and a short literal: bounded, not charged)
        checkLength(arguments.length, 'Array.of');
        return apply(original, this === guardedArray ? ArrayCtor : this, arguments);
      };
    });
    // (Without a Proxy constructor in the realm there is nothing to put the global behind.)
    if (ProxyCtor === undefined) cannotInstall('Array');
    {
      var slotsFor = function (given) {
        if (given.length === 1 && typeof given[0] === 'number') {
          checkLength(given[0], 'Array');
          charge(given[0]);
        } else {
          checkLength(given.length, 'Array');
        }
      };
      // (A handler without a prototype: the traps of the stand-in are the ones set here and no other)
      var arrayTraps = objectCreate(null);
      arrayTraps.apply = function (target, self, given) {
        slotsFor(given);
        return apply(target, self, given);
      };
      arrayTraps.construct = function (target, given, newTarget) {
        slotsFor(given);
        return construct(target, given, newTarget);
      };
      if (setConstructor) {
        // A built-in asks the constructor of its receiver for the kind of its result. For a plain
        // array that is this stand-in, and the answer is the one that stands for a plain array:
        // the built-in makes it itself, and the copy costs what it does without this (nothing).
        // A class based on the stand-in is the receiver of the read and gets its own kind. The
        // global \`Array\` of the double VM is not the stand-in but the membrane's view of it,
        // which reads with the stand-in as the receiver: a copy of a class that extends that one
        // is a plain array.
        arrayTraps.get = function (target, key, receiver) {
          if (key === speciesSymbol && receiver === guardedArray) return undefined;
          return reflectGet(target, key, receiver);
        };
      }
      guardedArray = new ProxyCtor(ArrayCtor, arrayTraps);
      try {
        defineProperty(globalThis, 'Array', { value: guardedArray, writable: true, enumerable: false, configurable: true });
      } catch (e) {
        cannotInstall('Array');
      }
      // \`constructor\` of every array of the realm, on request only: see realmArrayAccountingSource
      if (setConstructor) {
        try {
          defineProperty(arrayProto, 'constructor', { value: guardedArray, writable: true, enumerable: false, configurable: true });
        } catch (e) {
          cannotInstall('Array.prototype.constructor');
        }
      }
    }

    // Array.fromAsync: like Array.from. How the source is read is decided here, once, and what
    // it yields is counted as it comes. The built-in answers every failure with a promise that
    // is rejected, never with an error at the call. So an iterator that cannot be called is
    // handed on as the value it is, and an error the source raises while it is read here is
    // kept and raised again by the source the built-in is given: the answer is the built-in's
    // own, and the source is not asked a second time. The limit's refusal is not an answer of
    // the built-in: it ends the call.
    patch(ArrayCtor, 'fromAsync', function (original) {
      return function fromAsync(items, mapFn, thisArg) {
        if (items === null || items === undefined) return apply(original, this, arguments);
        if (mapFn !== undefined && typeof mapFn !== 'function') return apply(original, this, arguments);
        var source;
        var receiver;
        var length = -1;
        var failed = false;
        var failure;
        try {
          var iterate = asyncIteratorSymbol === undefined ? undefined : items[asyncIteratorSymbol];
          var symbol = asyncIteratorSymbol;
          if (iterate === undefined || iterate === null) {
            iterate = items[iteratorSymbol];
            symbol = iteratorSymbol;
          }
          if (iterate === undefined || iterate === null) {
            receiver = toObject(items);
            length = toLength(receiver.length);
          } else {
            var held = {};
            held[symbol] = {
              value: typeof iterate === 'function' ? function () { return apply(iterate, items, []); } : iterate
            };
            source = objectCreate(null, held);
          }
        } catch (error) {
          failed = true;
          failure = error;
        }
        if (!failed && length >= 0) {
          checkLength(length, 'Array.fromAsync');
          source = slotsOf(receiver, length);
        }
        if (failed) {
          var raising = {};
          raising[asyncIteratorSymbol === undefined ? iteratorSymbol : asyncIteratorSymbol] = {
            get: function () { throw failure; }
          };
          source = objectCreate(null, raising);
        }
        var produced = 0;
        var mapped = mapFn !== undefined;
        return apply(original, this === guardedArray ? ArrayCtor : this, [source, function (value, index) {
          produced++;
          if (produced * BYTES > memoryLimit) refuse('Array.fromAsync', produced * BYTES);
          charge(1);
          return mapped ? apply(mapFn, this, [value, index]) : value;
        }, thisArg]);
      };
    });

    // join and toLocaleString: each item is converted to its text here, once, the texts are
    // counted as they come, and the built-in joins the texts.
    var joining = [];
    function textsOf(receiver, length, separatorLength, label, convert, readItem) {
      // The list of the texts is an array of that length
      if (readItem === undefined) checkLength(length, label);
      var texts = [];
      var characters = 0;
      var converted = false;
      for (var i = 0; i < length; i++) {
        // The text of an object can be made by code that changes the list: the copy ends with the first
        // one, and each item after it is copied when its turn comes
        if (converted) readItem(receiver, i, true);
        var item = receiver[i];
        if (readItem !== undefined && isObject(item)) converted = true;
        var text = (item === undefined || item === null) ? '' : convert(item);
        texts[i] = text;
        characters += text.length + (i > 0 ? separatorLength : 0);
        checkText(characters, label);
      }
      return texts;
    }
    // \`list\` is what \`receiver\` is a copy of, if it is one, and \`readItem\` copies an item of it (see onCopy)
    function joined(receiver, label, separator, convert, join, list, readItem) {
      var array = isArray(receiver);
      var length = array ? receiver.length : toLength(receiver.length);
      var same = list === undefined ? receiver : list;
      // An array that contains itself contributes nothing the second time, as in the built-in
      for (var j = 0; j < joining.length; j++) {
        if (joining[j] === same) return '';
      }
      joining[joining.length] = same;
      var texts;
      try {
        texts = textsOf(receiver, length, separator.length, label, convert, readItem);
      } finally {
        joining.length = joining.length - 1;
      }
      return apply(join, texts, [separator]);
    }
    var joinBefore = arrayProto.join;
    patch(arrayProto, 'join', function (previous) {
      return function join(separator) {
        if (!isObject(this)) return apply(previous, this, arguments);
        var between = separator === undefined ? ',' : toText(separator);
        return joined(this, 'Array.join', between, toText, previous);
      };
    });
    patch(arrayProto, 'toLocaleString', function (previous) {
      return function toLocaleString(locales, options) {
        if (!isObject(this) || typeof joinBefore !== 'function') return apply(previous, this, arguments);
        return joined(this, 'Array.toLocaleString', ',', function (item) {
          return toText(item.toLocaleString(locales, options));
        }, joinBefore);
      };
    });

    ofCopy.join = joinBefore;
    ofCopy.joined = joined;
    ofCopy.flattened = flattened;
    var longer = ['concat', 'flatMap', 'toSpliced'];
    for (var g = 0; g < longer.length; g++) ofCopy[longer[g]] = arrayProto[longer[g]];

    // repeat, padStart, padEnd: the receiver and the count are converted here, once
    patch(stringProto, 'repeat', function (previous) {
      return function repeat(count) {
        if (this === null || this === undefined) return apply(previous, this, arguments);
        return apply(previous, toText(this), [toInteger(count)]);
      };
    });
    var padding = ['padStart', 'padEnd'];
    for (var p = 0; p < padding.length; p++) {
      (function (name) {
        patch(stringProto, name, function (previous) {
          return function (targetLength, padString) {
            if (this === null || this === undefined) return apply(previous, this, arguments);
            return apply(previous, toText(this), [toLength(targetLength), padString === undefined ? undefined : toText(padString)]);
          };
        });
      })(padding[p]);
    }

    // split: the built-in is given a limit of at most one element more than an array may hold, and what it makes is charged
    var RegExpProto = typeof RegExp === 'function' ? RegExp.prototype : undefined;
    var splitSymbol = Symbol.split;
    var regExpSplit = RegExpProto !== undefined ? RegExpProto[splitSymbol] : undefined;

    // A method a search value has for the operation (GetMethod), or undefined
    function hookOf(value, symbol) {
      if (value === null || value === undefined) return undefined;
      var hook = value[symbol];
      if (hook === null || hook === undefined) return undefined;
      if (typeof hook !== 'function') throw new TypeErrorCtor(typeof hook + ' ' + (typeof hook === 'object' ? '' : StringCtor(hook)) + ' is not a function');
      return hook;
    }

    patch(stringProto, 'split', function (previous) {
      return function split(separator, limit) {
        if (this === null || this === undefined) return apply(previous, this, arguments);
        var most = (memoryLimit - (memoryLimit % BYTES)) / BYTES;
        var splitter = hookOf(separator, splitSymbol);
        // A separator's own split method gets the receiver and the limit as they are
        if (splitter !== undefined && splitter !== regExpSplit) return apply(splitter, separator, [this, limit]);
        // The order of the built-in: the receiver, then the limit, then the separator
        var text = toText(this);
        var wanted = limit === undefined ? 4294967295 : toUint32(limit);
        var capped = wanted > most ? most + 1 : wanted;
        var pieces;
        if (splitter !== undefined) pieces = apply(regExpSplit, separator, [text, capped]);
        else pieces = apply(previous, text, [separator === undefined ? undefined : toText(separator), capped]);
        if (isArray(pieces)) {
          checkLength(pieces.length, 'String.split');
          charge(pieces.length);
        }
        return pieces;
      };
    });

    // String.raw: the pieces and what goes between them are converted here, once, and counted as they come
    patch(StringCtor, 'raw', function (previous) {
      return function raw(template) {
        if (template === null || template === undefined) return apply(previous, this, arguments);
        var pieces = template.raw;
        if (pieces === null || pieces === undefined) return apply(previous, this, arguments);
        var length = toLength(pieces.length);
        checkLength(length, 'String.raw');
        var texts = [];
        var between = [{ raw: texts }];
        var characters = 0;
        for (var i = 0; i < length; i++) {
          texts[i] = toText(pieces[i]);
          characters += texts[i].length;
          if (i + 1 < length && i + 1 < arguments.length) {
            between[i + 1] = toText(arguments[i + 1]);
            characters += between[i + 1].length;
          }
          checkText(characters, 'String.raw');
        }
        chargeBytes(characters * 2);
        return apply(previous, this, between);
      };
    });

    // match with a global pattern: a list of every match. Where that list could pass the limit it
    // is made here, by the steps of the built-in; otherwise the built-in makes it.
    var matchSymbol = Symbol.match;
    var regExpMatch = RegExpProto !== undefined ? RegExpProto[matchSymbol] : undefined;
    var regExpExec = RegExpProto !== undefined ? RegExpProto.exec : undefined;
    function everyMatch(pattern, flags, text) {
      var unicode = apply(stringIndexOf, flags, ['u']) !== -1 || apply(stringIndexOf, flags, ['v']) !== -1;
      var found = [];
      pattern.lastIndex = 0;
      for (var count = 0; ; count++) {
        var exec = pattern.exec;
        var match = apply(typeof exec === 'function' ? exec : regExpExec, pattern, [text]);
        if (match === null) return count === 0 ? null : found;
        if (!isObject(match)) throw new TypeErrorCtor('The result of exec is not an object or null');
        checkLength(count + 1, 'String.match');
        beforeAdding(count + 1, 'String.match');
        var piece = toText(match[0]);
        found[count] = piece;
        if (piece !== '') continue;
        // An empty match: the next one is looked for a character on
        var at = toLength(pattern.lastIndex);
        var code = unicode && at + 1 < text.length ? apply(stringCharCodeAt, text, [at]) : 0;
        var tail = code >= 0xd800 && code <= 0xdbff ? apply(stringCharCodeAt, text, [at + 1]) : 0;
        pattern.lastIndex = at + (tail >= 0xdc00 && tail <= 0xdfff ? 2 : 1);
      }
    }
    if (regExpMatch !== undefined) {
      patch(stringProto, 'match', function (previous) {
        return function match(pattern) {
          if (this === null || this === undefined) return apply(previous, this, arguments);
          var matcher = hookOf(pattern, matchSymbol);
          // A pattern's own match method gets the receiver as it is
          if (matcher !== undefined && matcher !== regExpMatch) return apply(matcher, pattern, [this]);
          var text = toText(this);
          // Without a pattern object the built-in makes one, which is not global
          if (matcher === undefined) return apply(previous, text, [pattern]);
          var flags;
          if ((text.length + 1) * BYTES > memoryLimit && isObject(pattern)) flags = toText(pattern.flags);
          var found = flags !== undefined && apply(stringIndexOf, flags, ['g']) !== -1
            ? everyMatch(pattern, flags, text)
            : apply(regExpMatch, pattern, [text]);
          if (isArray(found) && getOwnPropertyDescriptor(found, 'index') === undefined) {
            checkLength(found.length, 'String.match');
            charge(found.length);
          }
          return found;
        };
      });
    }

    // replace, replaceAll: the text they add is charged; a replacement that could pass the limit is written in a pass that counts it
    var stringIndexOf = stringProto.indexOf;
    var stringSlice = stringProto.slice;
    var stringCharCodeAt = stringProto.charCodeAt;
    var replaceSymbol = Symbol.replace;
    var regExpReplace = typeof RegExp === 'function' ? RegExp.prototype[replaceSymbol] : undefined;

    function dollarsIn(template) {
      var count = 0;
      for (var at = apply(stringIndexOf, template, ['$']); at !== -1; at = apply(stringIndexOf, template, ['$', at + 1])) count++;
      return count;
    }

    // GetSubstitution of the language for one match, stopped as soon as the text would pass the limit
    function substitute(matched, position, text, captures, groups, template, used, label) {
      var piece = '';
      var length = template.length;
      var tail = position + matched.length;
      for (var i = 0; i < length; i++) {
        var code = apply(stringCharCodeAt, template, [i]);
        var add;
        if (code !== 36 || i + 1 >= length) add = template[i];
        else {
          var next = apply(stringCharCodeAt, template, [i + 1]);
          if (next === 36) {
            add = '$';
            i++;
          } else if (next === 38) {
            add = matched;
            i++;
          } else if (next === 96) {
            add = apply(stringSlice, text, [0, position]);
            i++;
          } else if (next === 39) {
            add = tail >= text.length ? '' : apply(stringSlice, text, [tail]);
            i++;
          } else if (next >= 48 && next <= 57) {
            var digits = 1;
            var index = next - 48;
            var after = i + 2 < length ? apply(stringCharCodeAt, template, [i + 2]) : -1;
            if (after >= 48 && after <= 57) {
              digits = 2;
              index = index * 10 + (after - 48);
            }
            // A two-digit reference past the captures is one digit and a literal digit
            if (digits === 2 && index > captures.length) {
              digits = 1;
              index = next - 48;
            }
            if (index >= 1 && index <= captures.length) add = captures[index - 1] === undefined ? '' : captures[index - 1];
            else add = apply(stringSlice, template, [i, i + 1 + digits]);
            i += digits;
          } else if (next === 60) {
            var close = groups === undefined ? -1 : apply(stringIndexOf, template, ['>', i]);
            if (close === -1) {
              add = '$<';
              i++;
            } else {
              var capture = groups[apply(stringSlice, template, [i + 2, close])];
              add = capture === undefined ? '' : toText(capture);
              i = close;
            }
          } else add = '$';
        }
        checkText(used + piece.length + add.length, label);
        piece += add;
      }
      return piece;
    }

    var regExpSource = RegExpProto !== undefined ? getOwnPropertyDescriptor(RegExpProto, 'source').get : undefined;

    // IsRegExp of the language: Symbol.match when it is there, otherwise the internal slot
    function isRegExp(value) {
      if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false;
      var matcher = value[matchSymbol];
      if (matcher !== undefined) return !!matcher;
      if (regExpSource === undefined || value === RegExpProto) return false;
      try {
        apply(regExpSource, value, []);
        return true;
      } catch (e) {
        return false;
      }
    }

    function replacing(name, all) {
      patch(stringProto, name, function (previous) {
        return function (searchValue, replaceValue) {
          if (this === null || this === undefined) return apply(previous, this, arguments);
          var label = 'String.' + name;
          if (all && isRegExp(searchValue)) {
            var flags = searchValue.flags;
            if (flags === null || flags === undefined) throw new TypeErrorCtor('String.prototype.replaceAll called on null or undefined');
            if (apply(stringIndexOf, toText(flags), ['g']) === -1) throw new TypeErrorCtor('String.prototype.replaceAll called with a non-global RegExp argument');
          }
          var replacer = hookOf(searchValue, replaceSymbol);
          // A search value's own replace method gets the receiver and the replacement as they are; its own steps are counted where they run
          if (replacer !== undefined && replacer !== regExpReplace) return apply(replacer, searchValue, [this, replaceValue]);
          // The order of the built-in: the receiver, then the search value, then the replacement
          var text = toText(this);
          var search = replacer !== undefined ? searchValue : toText(searchValue);
          var functional = typeof replaceValue === 'function';
          var template = functional ? undefined : toText(replaceValue);
          var builtIn = replacer !== undefined ? regExpReplace : previous;
          var receiver = replacer !== undefined ? searchValue : text;
          var subject = replacer !== undefined ? text : search;
          // The result so far: the text, less what the matches took, and what replaced them
          var removed = 0;
          var added = 0;
          var result;
          if (functional) {
            // What the function returns is converted once and counted as it comes
            result = apply(builtIn, receiver, [subject, function () {
              removed += arguments[0].length;
              var piece = toText(apply(replaceValue, undefined, arguments));
              added += piece.length;
              checkText(text.length - removed + added, label);
              return piece;
            }]);
            chargeGrowth(result, text.length);
            return result;
          }
          var matches = text.length + 1;
          if (replacer === undefined) {
            if (!all) matches = 1;
            else if (search.length > 0) matches = (text.length - (text.length % search.length)) / search.length;
          }
          // Each match writes the template, and each $ in it at most the whole text
          var most = text.length + matches * (template.length + dollarsIn(template) * text.length);
          if (most * 2 <= memoryLimit) {
            result = apply(builtIn, receiver, [subject, template]);
            chargeGrowth(result, text.length);
            return result;
          }
          result = apply(builtIn, receiver, [subject, function () {
            var count = arguments.length;
            var groups;
            if (typeof arguments[count - 1] !== 'string') {
              groups = arguments[count - 1];
              count--;
            }
            var captures = [];
            for (var c = 1; c < count - 2; c++) captures[c - 1] = arguments[c];
            removed += arguments[0].length;
            var piece = substitute(arguments[0], arguments[count - 2], text, captures, groups, template, text.length - removed + added, label);
            added += piece.length;
            return piece;
          }]);
          chargeGrowth(result, text.length);
          return result;
        };
      });
    }
    replacing('replace', false);
    replacing('replaceAll', true);

    // encodeURI, encodeURIComponent, escape: several chars for one; a text that could pass the limit is counted first, and what is added is charged
    var KEPT_BY_COMPONENT = "-_.!~*'()";
    var KEPT_BY_URI = KEPT_BY_COMPONENT + ';/?:@&=+$,#';
    var KEPT_BY_ESCAPE = '@*_+-./';
    function keeps(code, extra) {
      if ((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)) return true;
      for (var k = 0; k < extra.length; k++) {
        if (apply(stringCharCodeAt, extra, [k]) === code) return true;
      }
      return false;
    }
    var URIErrorCtor = URIError;
    // The length of the encoded text; a surrogate without its pair is the built-in's URIError, as it cannot be encoded
    function encodedLength(text, extra) {
      var length = 0;
      for (var i = 0; i < text.length; i++) {
        var code = apply(stringCharCodeAt, text, [i]);
        var next = i + 1 < text.length ? apply(stringCharCodeAt, text, [i + 1]) : 0;
        if (code < 0x80) length += keeps(code, extra) ? 1 : 3;
        else if (code < 0x800) length += 6;
        else if (code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
          length += 12;
          i++;
        } else if (code >= 0xd800 && code <= 0xdfff) throw new URIErrorCtor('URI malformed');
        else length += 9;
      }
      return length;
    }
    function escapedLength(text) {
      var length = 0;
      for (var i = 0; i < text.length; i++) {
        var code = apply(stringCharCodeAt, text, [i]);
        length += code < 0x80 && keeps(code, KEPT_BY_ESCAPE) ? 1 : code < 0x100 ? 3 : 6;
      }
      return length;
    }
    function encoding(name, most, measure) {
      if (typeof globalThis[name] !== 'function') return;
      patch(globalThis, name, function (previous) {
        return function (value) {
          var text = toText(value);
          if (text.length * most * 2 > memoryLimit) checkText(measure(text), name);
          var result = apply(previous, undefined, [text]);
          chargeGrowth(result, text.length);
          return result;
        };
      });
    }
    encoding('encodeURI', 9, function (text) { return encodedLength(text, KEPT_BY_URI); });
    encoding('encodeURIComponent', 9, function (text) { return encodedLength(text, KEPT_BY_COMPONENT); });
    encoding('escape', 6, escapedLength);

    // concat: the receiver and each argument are converted once, the length is checked before the text is made, and what is added is charged
    patch(stringProto, 'concat', function (previous) {
      return function concat() {
        if (this === null || this === undefined) return apply(previous, this, arguments);
        var first = toText(this);
        var rest = [];
        var total = first.length;
        for (var i = 0; i < arguments.length; i++) {
          var piece = toText(arguments[i]);
          rest[i] = piece;
          total += piece.length;
          checkText(total, 'String.concat');
        }
        var result = apply(previous, first, rest);
        chargeGrowth(result, first.length);
        return result;
      };
    });

    // normalize and the case conversions can write several chars for one, and the HTML methods put a
    // tag around the text: what they add is charged
    var converting = [
      'normalize', 'toUpperCase', 'toLowerCase', 'toLocaleUpperCase', 'toLocaleLowerCase',
      'anchor', 'big', 'blink', 'bold', 'fixed', 'fontcolor', 'fontsize', 'italics', 'link', 'small', 'strike', 'sub', 'sup'
    ];
    for (var c = 0; c < converting.length; c++) {
      (function (name) {
        patch(stringProto, name, function (previous) {
          return function () {
            if (this === null || this === undefined) return apply(previous, this, arguments);
            var text = toText(this);
            var result = apply(previous, text, arguments);
            chargeGrowth(result, text.length);
            return result;
          };
        });
      })(converting[c]);
    }

    // What an iterator helper yields depends on its callbacks: whatever collects its items asks for them
    // here. (A for...of holds one at a time, see \`oneByOne\`.)
    if (typeof iteratorProto.map === 'function') {
      var helperProto = getPrototypeOf(apply(iteratorProto.map, [][iteratorSymbol](), [function () {}]));
      helperItems = { [iteratorSymbol]() { return countedSteps(this, oneList('Iterator')); } }[iteratorSymbol];
      defineProperty(helperProto, iteratorSymbol, { value: helperItems, writable: true, enumerable: false, configurable: true });
    }

    // JSON.parse: the slots of all lists of a text together are bounded like those of one list, and
    // counted before the text is parsed. A text is read for that only where it is long enough.
    function occurrences(text, character) {
      var count = 0;
      for (var at = apply(stringIndexOf, text, [character]); at !== -1; at = apply(stringIndexOf, text, [character, at + 1])) count++;
      return count;
    }
    function endOfText(text, start) {
      for (var end = start; ; ) {
        end = apply(stringIndexOf, text, ['"', end + 1]);
        if (end === -1) return text.length;
        var escapes = 0;
        while (text[end - 1 - escapes] === '\\\\') escapes++;
        if (escapes % 2 === 0) return end;
      }
    }
    function checkListsIn(text) {
      // Each slot but the first of a list has a comma before it
      if ((occurrences(text, ',') + occurrences(text, '[')) * BYTES <= memoryLimit) return;
      var inList = [];
      var depth = 0;
      var slots = 0;
      // Whether a list has begun: it has a first slot if anything but its end follows
      var begun = false;
      for (var i = 0; i < text.length; i++) {
        var character = text[i];
        if (character === ' ' || character === '\\n' || character === '\\r' || character === '\\t') continue;
        if ((begun && character !== ']') || (character === ',' && inList[depth] === true)) checkLength(++slots, 'JSON.parse');
        begun = character === '[';
        if (character === '"') i = endOfText(text, i);
        else if (begun || character === '{') inList[++depth] = begun;
        else if (character === ']' || character === '}') depth--;
      }
    }
    patch(JSON, 'parse', function (original) {
      return function parse(text, reviver) {
        var source = toText(text);
        // (A slot takes two characters, itself and its comma)
        if (source.length * (BYTES / 2) > memoryLimit) checkListsIn(source);
        return apply(original, JSON, [source, reviver]);
      };
    });

    // Promise.all and the functions like it keep something for every item of their source, which is one
    // list like the arguments of a call. They answer every failure with a promise that is rejected, so
    // the source is read, or refused, when they read it: its Symbol.iterator once, and what that answers is
    // theirs to judge.
    var together = PromiseCtor === undefined ? [] : ['all', 'allSettled', 'any', 'race'];
    for (var w = 0; w < together.length; w++) {
      (function (name) {
        var label = 'Promise.' + name;
        patch(PromiseCtor, name, function (original) {
          return { method(items) {
            var refusal = null;
            var plain = false;
            try {
              plain = isPlainList(items);
              if (plain) checkLength(itemsOf(items, 0), label);
            } catch (error) {
              // (What can't be asked whether it is a list fails when its Symbol.iterator is read)
              if (plain) refusal = { error: error };
            }
            if (refusal !== null || (!plain && isObject(items))) {
              var counted = {};
              counted[iteratorSymbol] = { get: function () {
                if (refusal !== null) throw refusal.error;
                var iterate = items[iteratorSymbol];
                if (typeof iterate !== 'function') return iterate;
                return function () { return countedSteps(apply(iterate, items, []), oneList(label)); };
              } };
              return apply(original, this, [objectCreate(null, counted)]);
            }
            return apply(original, this, [items]);
          } }.method;
        });
      })(together[w]);
    }

    // BigInt.asUintN makes a BigInt of as many bits as it is told out of a negative one: held to the size
    // of the operators below. (asIntN never makes a longer one. Of a number of bits that no BigInt has it
    // answers with the value itself, converted: once, here.)
    if (BigIntCtor !== undefined) {
      var asIntN = BigIntCtor.asIntN;
      patch(BigIntCtor, 'asUintN', function (original) {
        return { method(bits, value) {
          var wanted = toInteger(bits);
          if (!(wanted > MAX_BITS && wanted <= MAX_SAFE_INTEGER)) return apply(original, this, [wanted, value]);
          var operand = apply(asIntN, BigIntCtor, [MAX_SAFE_INTEGER, value]);
          if (operand < 0n) tooLarge();
          return apply(original, this, [wanted, operand]);
        } }.method;
      });
    }

    // apply reads its list of arguments by the length it states (and so do the functions of the Reflect a
    // script has, see ./realm-safe-reflect)
    patch(Function.prototype, 'apply', function (original) {
      // (Written as a member: like the built-in it has no prototype)
      return { apply(self, given) {
        return apply(original, this, [self, typeof this === 'function' ? argumentList(given, 'Function.apply') : given]);
      } }.apply;
    });

    var growingTexts = ${JSON.stringify(GROWING_TEXT_METHODS)};
    for (var t = 0; t < growingTexts.length; t++) ofText[growingTexts[t]] = stringProto[growingTexts[t]];
  }

  // \`*\`, \`**\`, \`<<\` and \`>>\` can make a BigInt far longer than their operands, and are compiled
  // to these functions. A value is held to the size the interpreter holds it to: by its operands
  // where they say that it is larger, otherwise when it is there.
  var MAX_BITS = ${MAX_BIGINT_BITS};
  var bigToString = BigIntCtor !== undefined ? BigIntCtor.prototype.toString : undefined;

  function tooLarge() {
    throw new RangeErrorCtor('A BigInt cannot be larger than ' + MAX_BITS + ' bits');
  }
  function fitsWord(value) {
    return value < 18446744073709551616n && value > -18446744073709551616n;
  }
  /** The bits of a BigInt, without its sign. */
  function bitsOf(value) {
    // Hexadecimal is the one form the engine writes in time proportional to the size
    var digits = apply(bigToString, value < 0n ? -value : value, [16]);
    var first = digits[0];
    return (digits.length - 1) * 4 + (first === '0' ? 0 : first === '1' ? 1 : first < '4' ? 2 : first < '8' ? 3 : 4);
  }
  function measured(value) {
    if (!fitsWord(value) && bitsOf(value) > MAX_BITS) tooLarge();
    return value;
  }
  /** ToNumeric, for what is neither a number nor a BigInt: read once, before the operator is applied */
  function toNumeric(value) {
    return typeof value === 'number' || typeof value === 'bigint' ? value : -(-value);
  }
  /** Whether a result can be too large at all. (Two kinds in one operation are refused by the operator.) */
  function lengthens(left, right) {
    return limited && typeof left === 'bigint' && typeof right === 'bigint' && left !== 0n;
  }
  function times(left, right) {
    if (typeof left === 'number' && typeof right === 'number') return left * right;
    left = toNumeric(left);
    right = toNumeric(right);
    if (!lengthens(left, right) || (fitsWord(left) && fitsWord(right))) return left * right;
    // (A product is at most one bit shorter than its factors together)
    if (bitsOf(left) + bitsOf(right) - 1 > MAX_BITS) tooLarge();
    return measured(left * right);
  }
  function power(left, right) {
    if (typeof left === 'number' && typeof right === 'number') return left ** right;
    left = toNumeric(left);
    right = toNumeric(right);
    if (!lengthens(left, right) || right <= 1n) return left ** right;
    // (A power has at least (bits - 1) * exponent + 1 bits)
    var bits = bitsOf(left);
    if (bits > 1 && (bits - 1) * NumberCtor(right) + 1 > MAX_BITS) tooLarge();
    return measured(left ** right);
  }
  function checkShift(left, count) {
    if (count > 0 && bitsOf(left) + count > MAX_BITS) tooLarge();
  }
  function shiftLeft(left, right) {
    if (typeof left === 'number' && typeof right === 'number') return left << right;
    left = toNumeric(left);
    right = toNumeric(right);
    if (lengthens(left, right)) checkShift(left, NumberCtor(right));
    return left << right;
  }
  function shiftRight(left, right) {
    if (typeof left === 'number' && typeof right === 'number') return left >> right;
    left = toNumeric(left);
    right = toNumeric(right);
    // (To the right by a negative count is to the left)
    if (lengthens(left, right)) checkShift(left, -NumberCtor(right));
    return left >> right;
  }

  // An array literal with spreads: [a, ...b, ...c] is compiled to
  //   __safe_array(__safe_arrayStart(), [a, ...__safe_spread(b), ...__safe_spread(c)])
  // so that each source is seen before it is spread and the result when it exists. One without
  // spreads, [a, b], is compiled to __safe_array(0, [a, b]): it has no frame, and its slots are
  // checked and charged like those of any array.
  var frames = [];
  var nextId = 1;

  function arrayStart() {
    // A literal that threw before it was finished leaves its frame; they are small, and gone
    // with the next literal that finishes below them or once there are too many.
    if (frames.length > 1024) frames.length = 0;
    var frame = { id: nextId++, total: 0, largest: 0 };
    frames[frames.length] = frame;
    return frame.id;
  }

  function spread(source) {
    if (!limited) return source;
    var frame = frames.length > 0 ? frames[frames.length - 1] : null;
    if (typeof source === 'string') {
      hasItems(frame, itemsOf(source, frame ? frame.total : 0), false);
      return source;
    }
    if (isPlainList(source)) {
      hasItems(frame, source.length, true);
      return source;
    }
    // Anything else that is iterated yields as many items as it likes: it is spread through an
    // iterator that counts them as they come, so the literal is stopped at the limit and not
    // measured when it exists.
    return countedItems(source, function () {
      if (!frame) return;
      frame.total += 1;
      checkLength(frame.total, 'Array spread');
    }, function (length) { hasItems(frame, length, true); });
  }

  /** Counts a source of a known size in the frame of its literal. */
  function hasItems(frame, length, isList) {
    checkLength(length, 'Array spread');
    if (!frame) return;
    frame.total += length;
    if (isList && length > frame.largest) frame.largest = length;
    checkLength(frame.total, 'Array spread');
  }

  /** Closes the frame of a literal, and the ones left above it; answers with its largest source. */
  function closeFrame(id) {
    for (var i = id === 0 ? -1 : frames.length - 1; i >= 0; i--) {
      if (frames[i].id === id) {
        var largest = frames[i].largest;
        frames.length = i;
        return largest;
      }
    }
    return 0;
  }

  function arrayFinish(id, array) {
    var largest = closeFrame(id);
    if (isArray(array)) {
      checkLength(array.length, id === 0 ? 'Array literal' : 'Array spread');
      charge(array.length - largest);
    }
    return array;
  }

  // A call that spreads: f(a, ...b) is compiled to f(a, ...__safe_args(b, 1)), with the number of the
  // arguments before it, and one with more than one source, or with arguments after it, to
  //   f(...__safe_argList(__safe_arrayStart(), [a, ...__safe_spread(b), ...__safe_spread(c)]))
  // The list of arguments is bounded like any other. It is gone with the call, so it is not charged.
  function callSpread(source, before) {
    return collected(source, 'Argument spread', before);
  }
  function callList(id, list) {
    closeFrame(id);
    checkLength(list.length, 'Argument spread');
    return list;
  }
  /** What a pattern with a rest element, [a, ...rest], is given. */
  function restSource(source) {
    return collected(source, 'Rest element');
  }

  var helpers = ${helperTable([
    [ARRAY_START_FN, 'arrayStart'],
    [ARRAY_SPREAD_FN, 'spread'],
    [ARRAY_FINISH_FN, 'arrayFinish'],
    [ARRAY_SET_FN, 'guardedSet'],
    [ARRAY_SLOT_FN, 'slot'],
    [CALL_SPREAD_FN, 'callSpread'],
    [CALL_LIST_FN, 'callList'],
    [REST_SOURCE_FN, 'restSource'],
    ['__safe_times', 'times'],
    ['__safe_power', 'power'],
    ['__safe_shiftLeft', 'shiftLeft'],
    ['__safe_shiftRight', 'shiftRight'],
  ])};
  for (var h = 0; h < helpers.length; h++) {
    defineProperty(globalThis, helpers[h][0], {
      value: helpers[h][1],
      writable: false,
      configurable: false,
      enumerable: false
    });
  }

  /**
   * Counts the set \`method\` makes of a set of the host and of the keys it is told, one after the other. Which
   * of them the set has already is asked only once their number alone does not fit: then for all so far. What
   * is asked is what the method makes of the set alone, a plain set: one of a class can answer as it likes.
   */
  function sizeOfSet(method, isUnion, label) {
    var set = apply(method, undefined, [nothing]);
    var size = set.size;
    var keys = [];
    var seen = null;
    function count(key) {
      if (apply(setHas, seen, [key])) return;
      apply(setAdd, seen, [key]);
      if (!set.has(key)) size++;
      else if (!isUnion) size--;
    }
    return function (key) {
      if (seen === null) {
        if ((size + keys.length + 1) * BYTES + pending <= memoryLimit) {
          keys[keys.length] = key;
          return;
        }
        seen = construct(SetCtor, []);
        for (var i = 0; i < keys.length; i++) count(keys[i]);
        keys = null;
      }
      count(key);
      checkLength(size, label);
    };
  }

  /** A set without keys, as far as a method of a set asks */
  var nothing = objectCreate(null, {
    size: { value: 0 },
    has: { value: function () { return false; } },
    keys: { value: function () { return { next: function () { return { done: true, value: undefined }; } }; } }
  });

  /** A method for the membrane to hand out. (Written as a member: like the built-in it stands for it is no constructor) */
  function methodOf(name, arity, run) {
    var method = { method() { return run(arguments); } }.method;
    defineProperty(method, 'name', { value: name, configurable: true });
    defineProperty(method, 'length', { value: arity, configurable: true });
    return method;
  }

  // For the host: the charge of what is pending at the end of a run, and the note that the tracker refused an allocation
  return {
    chargePending: function () {
      if (!limited || pending === 0) return;
      var bytes = pending;
      pending = 0;
      track(bytes);
    },
    noteRefusal: function (count) {
      refusals = count;
    },
    // For the membrane, which knows the lists of another realm. With a limit, \`onCopy\` answers for
    // a method that makes a longer list or a text: this realm's method of the name, on a copy of
    // \`list\`. \`fill\` puts the items into the copy, each as the script may hold it, when the method
    // is called; for flatMap one item, and \`fillNext\` the next one from an index on; for a text the items
    // up to the first object, and \`fillNext\` the one at an index; for flat \`fillNext\` copies a list inside
    // the list, given as the script holds it, or answers false. \`handOver\`, if given, answers with the
    // list the script gets for the one that was made.
    onCopy: !limited ? null : function (name, arity, list, fill, fillNext, handOver) {
      return methodOf(name, arity, function (given) {
        var copy = [];
        fill(copy, 0);
        var made = applied(name, copy, given, list, fillNext);
        return handOver && isObject(made) ? handOver(made) : made;
      });
    },
    // The same for a text of the host: this realm's method of the name, on \`text\`, or on what it answers
    // for a String object
    onText: !limited ? null : function (name, arity, text) {
      return methodOf(name, arity, function (given) {
        return apply(ofText[name], typeof text === 'function' ? text() : text, given);
      });
    },
    // \`union\` and \`symmetricDifference\` of a Set of the host, \`set\` as the script holds it: \`method\`, given
    // a stand-in for the other set. That is asked for what the method reads (its size, \`has\` and \`keys\`)
    // when the method reads it, and the set that is made is counted by its keys (see \`sizeOfSet\`).
    onSet: !limited ? null : function (name, arity, set, method) {
      return methodOf(name, arity, function (given) {
        var other = given[0];
        if (!isObject(other)) return apply(method, undefined, [other]);
        var another = sizeOfSet(method, name === 'union', 'Set.' + name);
        return apply(method, undefined, [objectCreate(null, {
          size: { get: function () { return other.size; } },
          has: { get: function () {
            var has = other.has;
            return typeof has !== 'function' ? has : function (value) { return apply(has, other, [value]); };
          } },
          keys: { get: function () {
            var keys = other.keys;
            return typeof keys !== 'function' ? keys : function () { return countedSteps(apply(keys, other, []), another); };
          } }
        })]);
      });
    },
    // And Symbol.iterator of an iterator helper of another realm, \`helper\` as the script holds it
    onHelper: !limited ? null : function (helper) {
      var items = methodOf('[Symbol.iterator]', 0, function () { return countedSteps(helper, oneList('Iterator')); });
      apply(addTo, foreignHelperItems, [items]);
      return items;
    },
    // \`apply\` of a function of another realm, \`callee\` as the script holds it
    onApply: !limited ? null : function (callee) {
      return methodOf('apply', 2, function (given) {
        // (Without a list: no arguments. Reflect.apply asks for one.)
        var list = given[1] === undefined || given[1] === null ? [] : given[1];
        return apply(callee, given[0], argumentList(list, 'Function.apply'));
      });
    },
    // What a for...of goes through. It holds one item at a time, so an iterator helper is asked for
    // them directly, and may have more than a list
    oneByOne: function (iterable) {
      if (!limited || !isObject(iterable) || isArray(iterable)) return iterable;
      var iterate = iterable[iteratorSymbol];
      if (typeof iterate !== 'function') return iterable;
      var items = {};
      items[iteratorSymbol] = { value: function () {
        return iterate === helperItems || apply(isIn, foreignHelperItems, [iterate]) ? iterable : apply(iterate, iterable, []);
      } };
      return objectCreate(null, items);
    },
    argumentList: argumentList,
    checkEntries: checkEntries,
    // What was added to such a list, what a method of the host made of one of its own, and each
    // item an iterator of another realm yields
    charge: charge,
    makes: makes,
    anotherItem: anotherItem,
    mostSlots: limited ? Math.floor(memoryLimit / BYTES) : MAX_SAFE_INTEGER
  };
})(${numericLiteral('memoryLimit', memoryLimit)}, ${booleanLiteral('setConstructor', setConstructor)}, (typeof __host_memory_track__ === 'function') ? __host_memory_track__ : null, (typeof ${REALM_TICK_FN} === 'function') ? ${REALM_TICK_FN} : null);
`.trim();
}
