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
 * A copy, the arguments of a call, parsed JSON, objects and functions are not charged to the limit (the entries of a
 * Set or Map are: see ./realm-safe-globals, and `countCollections` for the engine's own). They are added to a second total by `hand`, which may reach a multiple of
 * the limit (see ./handed-over). With no limit (0) none of the rules applies, the fourth included.
 * The limit is an estimate, not the engine's: where the host must survive whatever a script
 * allocates, the script belongs in a worker or a process of its own.
 *
 * @packageDocumentation
 */

import { REALM_TICK_FN } from './deadline-guard';
import { booleanLiteral, numericLiteral } from './enclave-options';
import { handedOverLimit, MANY_MEMBERS, PRICES } from './handed-over';
import { COLLECTION_ENTRY_BYTES, MAX_BIGINT_BITS } from './memory-tracker';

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

/** Characters of a name, or of the text of an error, from which on it is counted: a short one is part of the price of what it is in. */
export const LONG_TEXT = 100;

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
 * Source of an expression: a function that patches the realm's array built-ins, defines what the transformed code
 * calls, and answers with what the host asks for (see `RealmAccounting` in ./memory-tracker). The text is the same
 * for every run, so that an engine that may share compiled code compiles it once (see ./sandbox-script).
 *
 * Evaluate and call it in the sandbox realm before any script code and before the realm's prototypes are
 * frozen, where `__host_memory_track__` is the realm-side function that charges the execution's
 * memory tracker. With `memoryLimit` 0 the helpers are defined and count nothing. With a limit,
 * it throws where a part of the accounting cannot be put in place (a global or a
 * method of the realm that cannot be replaced any more): the realm is then not set up, and no
 * script runs in it with a part of the checks off.
 *
 * With `setConstructor`, `constructor` of the realm's arrays names the stand-in for `Array` that
 * a script has. It is a switch of its own because it has a price. The built-ins read that property
 * for the kind of their result, and the engine leaves the read out as long as no realm of the
 * thread has written the property. Once one has, `slice`, `map`, `filter` and `splice` take the
 * engine's general path for every array of the thread, the host's included, for as long as the
 * thread lives, and `concat`, `flat` and `flatMap` do the read (about 50 ns a call). Without a
 * limit it has no effect. It is set where a script can reach symbols, so `toString` of an object is
 * measured with it too. The same goes for the lists of bytes, which are counted with it: `slice` and
 * `subarray` of every such list of the thread take about 15 ns more.
 *
 * It is given the execution's memory limit in bytes (0 for none), what the second total may reach
 * (`handedOverLimit` in ./handed-over), and `setConstructor`.
 */
export const REALM_ACCOUNTING_SOURCE = `
(function (memoryLimit, handedMost, setConstructor) {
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
  var symbolText = Object.getOwnPropertyDescriptor(Symbol.prototype, 'description').get;
  var getPrototypeOf = Object.getPrototypeOf;
  var isPrototypeOf = Object.prototype.isPrototypeOf;
  var errorProto = Error.prototype;
  var parseJson = JSON.parse;
  var ProxyCtor = typeof Proxy === 'function' ? Proxy : undefined;
  var PromiseCtor = typeof Promise === 'function' ? Promise : undefined;
  var SetCtor = Set;
  var setProto = SetCtor.prototype;
  var mapProto = Map.prototype;
  var weakSetProto = WeakSet.prototype;
  var weakMapProto = WeakMap.prototype;
  var weakGet = weakMapProto.get;
  var weakSet = weakMapProto.set;
  var setHas = setProto.has;
  var setAdd = setProto.add;
  var setValues = setProto.values;
  var BigIntCtor = typeof BigInt === 'function' ? BigInt : undefined;
  var bigToString = BigIntCtor !== undefined ? BigIntCtor.prototype.toString : undefined;
  var RangeErrorCtor = RangeError;
  var TypeErrorCtor = TypeError;
  var StringCtor = String;
  var NumberCtor = Number;
  var arrayProto = Array.prototype;
  var arrayItems = arrayProto[Symbol.iterator];
  var iterators = { __proto__: null, values: arrayProto.values, keys: arrayProto.keys, entries: arrayProto.entries };
  var hasOwn = ObjectCtor.prototype.hasOwnProperty;
  var objectText = ObjectCtor.prototype.toString;
  var stringProto = String.prototype;
  var callOn = Function.prototype.call;
  var bindTo = Function.prototype.bind;
  var concatTo = apply(bindTo, callOn, [stringProto.concat]);
  var ArrayCtor = Array;
  var iteratorSymbol = Symbol.iterator;
  var speciesSymbol = Symbol.species;
  var primitiveSymbol = Symbol.toPrimitive;
  var ordinaryToPrimitive = Date.prototype[primitiveSymbol];
  var spreadableSymbol = Symbol.isConcatSpreadable;
  var asyncIteratorSymbol = Symbol.asyncIterator;
  var arrayIteratorProto = getPrototypeOf([][iteratorSymbol]());
  var arrayNext = arrayIteratorProto.next;
  var textIteratorProto = getPrototypeOf(''[iteratorSymbol]());
  var textNext = textIteratorProto.next;
  var iteratorProto = getPrototypeOf(arrayIteratorProto);
  var MAX_SAFE_INTEGER = 9007199254740991;
  var track = typeof __host_memory_track__ === 'function' ? __host_memory_track__ : null;
  var tick = typeof ${REALM_TICK_FN} === 'function' ? ${REALM_TICK_FN} : null;
  var limited = memoryLimit > 0 && track !== null;
  var BYTES = ${ARRAY_ELEMENT_BYTES};
  // Charged to the tracker in batches: a call into the host for every pushed element is not
  // affordable, and what is pending is at most this much.
  var BATCH = 4096;
  var pending = 0;
  // What an entry of a Set or a Map is charged, a group of a grouping too
  var ENTRY = ${COLLECTION_ENTRY_BYTES};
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

  // The second total: the size of what the script was handed (see ./handed-over). \`hand\` is the one
  // place that adds to it. Past its limit every addition is refused, the next one too.
  var PRICE = ${JSON.stringify(PRICES)};
  var handed = 0;

  function hand(bytes) {
    if (!limited) return;
    // (A script can call the helpers itself, with anything)
    if (typeof bytes === 'number' && bytes > 0) handed += bytes;
    if (handed > handedMost) {
      if (askAgain !== null) {
        askAgain();
        askAgain = null;
      }
      refuseHanded();
    }
  }
  function refuseHanded() {
    var before = refusals;
    try {
      track(0, true);
    } catch (refusal) {
      // The checks are told, and refuse from here on too: a script that catches the refusal does not go on for long.
      if (refusals !== before && tick !== null) tick(Infinity, refusal);
      throw refusal;
    }
    throw new RangeErrorCtor('The values a script made would exceed memory limit');
  }
  // At a full stack it is the call that fails, and no refusal. Where the script makes nothing more, no later one would
  // follow: the total is asked about again in a promise job, so that a run that only waits ends too. The host asks before
  // it starts a tool, and at the end (see \`askHandedOver\`). (The one call of \`askAgain\` takes no stack. Node.js is
  // told of a second one, which does)
  var askAgain = null;
  if (limited) {
    new Promise(function (resolve) { askAgain = resolve; }).then(function () {
      try { hand(0); } catch (refusal) { /* the run is over */ }
    });
  }

  /** What a built-in answers with, measured; \`each\` is what an item of a list takes besides its slot, or more for an object. */
  function handResult(result, each) {
    if (!limited) return result;
    if (typeof result === 'string') {
      hand(PRICE.text + result.length * 2);
      // (A text the engine put together from many pieces is made one: the pieces take far more)
      if (result.length > PRICE.text) apply(charCodeAt, result, [0]);
    } else if (typeof result === 'bigint') handBig(result);
    else if (isArray(result)) hand(PRICE.list + result.length * (BYTES + (each || 0)));
    else if (typeof result === 'symbol') hand(PRICE.other + (apply(symbolText, result, []) || '').length * 2);
    else if (isObject(result)) hand(PRICE.other + (each || 0));
    return result;
  }

  /** The match of a pattern: a list with a part of the text for each group, and three members more */
  function handMatch(match) {
    hand(PRICE.other + PRICE.list + match.length * PRICE.newMember);
    if (match.groups !== undefined) hand(PRICE.other + match.length * PRICE.newMember);
    return match;
  }

  /** A list of the names of members: they are there already, but for the numbers of slots. (Those come first) */
  function nameList(names) {
    if (!limited) return names;
    hand(PRICE.list + names.length * (names.length > 0 && arrayIndex(names[0]) >= 0 ? BYTES + PRICE.text : BYTES));
    return names;
  }

  /** A BigInt an operator made. (One of 64 bits takes what a member or a slot is charged) */
  function handBig(value) {
    if (limited && !fitsWord(value)) hand(PRICE.other + bitsOf(value) / 8);
  }

  function handMembers(keys) {
    hand(keys.length * (keys.length > ${MANY_MEMBERS} ? PRICE.copiedMember : PRICE.member));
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
    // (\`StringCtor\` of an object that cannot be converted would have its own name in the error)
    return isObject(value) ? concatTo('', value) : StringCtor(value);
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
      value: { revocable(target, handler) {
        var pair = apply(makeRevocable, ProxyCtor, [target, handler]);
        apply(remember, scriptProxies, [pair.proxy]);
        proxyMade = true;
        return pair;
      } }.revocable,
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
    if (type === 'string' || type === 'symbol' || type === 'number') return key;
    if (!isObject(key)) return StringCtor(asText(key));
    // (An object can answer with a symbol)
    var holder = objectCreate(null);
    holder[asText(key)] = 0;
    return ownKeys(holder)[0];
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
      if (arrayIndex(k) < 0 && k !== 'length' && !apply(hasOwn, target, [k])) hand(PRICE.newMember);
      target[k] = growing(target, k, value);
    } else {
      if (limited && isObject(target) && !apply(hasOwn, target, [k])) hand(PRICE.newMember);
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

  /** Whether an object holds a member itself, as a value: reading it runs no code. */
  function holdsValue(holder, key) {
    var held = getOwnPropertyDescriptor(holder, key);
    return held !== undefined && 'value' in held;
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
  // (An entry of a Map is a list the engine makes for the step. A list that was there is counted with it: from here
  // they look the same)
  function fresh(item) { if (isArray(item)) hand(PRICE.pair - BYTES); }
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
          fresh(value);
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
      throw new TypeErrorCtor((isObject(source) ? typeof source : StringCtor(asText(source))) + ' is not iterable');
    }
    var hasItsItems = iterate === arrayItems && ownArray(source) && stepsAsBuilt(arrayIteratorProto, arrayNext);
    if (hasItsItems) known(source.length);
    var counted = {};
    counted[iteratorSymbol] = { value: function () {
      var iterator = apply(iterate, source, []);
      return hasItsItems ? iterator : countedSteps(iterator, another);
    } };
    return objectCreate(null, counted);
  }

  /**
   * Whether an iterator has the step it was built with: the length of a list or a text then says how many items there are
   * at most.
   */
  function stepsAsBuilt(iterator, next) {
    var held = getOwnPropertyDescriptor(iterator, 'next');
    return held !== undefined && held.value === next;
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
    if (typeof source === 'string') return stepsAsBuilt(textIteratorProto, textNext);
    return hasArrayItems(source) && stepsAsBuilt(arrayIteratorProto, arrayNext);
  }

  /** An array that has its Symbol.iterator from Array.prototype */
  function hasArrayItems(source) {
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
  // What the iterators inherit from that can answer with a list of their own for each step, a key with its value
  var pairSteps = new WeakSet([[], new Map(), new SetCtor()].map(function (items) { return getPrototypeOf(items.entries()); }));
  function canMakePairs(iterator) {
    return isObject(iterator) && !isScriptProxy(iterator) && apply(isIn, pairSteps, [getPrototypeOf(iterator)]);
  }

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
    var listFrom;
    patch(ArrayCtor, 'from', function (original) {
      listFrom = function (self, items, iterate, mapFn, thisArg) {
        var source = items;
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
        var result = apply(original, self === guardedArray ? ArrayCtor : self, [source, function (value, index) {
          produced++;
          if (produced * BYTES > memoryLimit) refuse('Array.from', produced * BYTES);
          // A copy of an array is not counted; anything else is, and after a refusal it is refused before it is added
          if (!isArray(items)) {
            beforeAdding(produced, 'Array.from');
            fresh(value);
          }
          return mapped ? apply(mapFn, this, [value, index]) : value;
        }, thisArg]);
        checkLength(lengthOf(result), 'Array.from');
        if (!isArray(items)) charge(lengthOf(result));
        return result;
      };
      return function from(items, mapFn, thisArg) {
        // What the built-in refuses by itself, it refuses before it makes anything
        if (items === null || items === undefined) return apply(original, this, arguments);
        if (mapFn !== undefined && typeof mapFn !== 'function') return apply(original, this, arguments);
        return listFrom(this, items, items[iteratorSymbol], mapFn, thisArg);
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
          fresh(value);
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
      // (A proxy of the script does not: what stands behind it is not asked)
      if (!isObject(value) || isArray(value) || isScriptProxy(value)) return false;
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
        if (!isArray(target)) {
          var given = [target];
          for (var g = 1; g < arguments.length; g++) given[g] = members(arguments[g]);
          return apply(original, this, given);
        }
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
        if (!isArray(target)) return apply(original, this, [target, asText(key), descriptor]);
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
          if (!isArray(target)) return apply(original, this, [target, asText(key), descriptor]);
          return apply(original, this, definition(target, key, descriptor));
        };
      });
      patch(Reflect, 'set', function (original) {
        return function set(target, key, value, receiver) {
          // The write lands on the receiver, which is the target unless one is given
          var landing = arguments.length > 3 ? receiver : target;
          var k = isArray(landing) ? propertyKey(key) : asText(key);
          var written = isArray(landing) ? growing(landing, k, value) : value;
          return apply(original, this, arguments.length > 3 ? [target, k, written, receiver] : [target, k, written]);
        };
      });
    }
    var legacy = ['__defineGetter__', '__defineSetter__'];
    for (var l = 0; l < legacy.length; l++) {
      (function (name) {
        patch(ObjectCtor.prototype, name, function (original) {
          return function (key, accessor) {
            if (!isArray(this)) return apply(original, this, [asText(key), accessor]);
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
        // (It waits like an async generator)
        hand(PRICE.generator);
        var produced = 0;
        var mapped = mapFn !== undefined;
        return apply(original, this === guardedArray ? ArrayCtor : this, [source, function (value, index) {
          produced++;
          if (produced * BYTES > memoryLimit) refuse('Array.fromAsync', produced * BYTES);
          charge(1);
          fresh(value);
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

    // match, matchAll, replace and split of a pattern are methods of its own under a symbol, too, and a script can call
    // those. They are counted like the ones of a text, which know them and call the built-in.
    // (Each in a variable: they are compared in every call that takes a pattern)
    var countedSplit, countedMatch, countedReplace, countedMatchAll;
    function countPattern(symbol, make) {
      if (RegExpProto === undefined) return undefined;
      var original = RegExpProto[symbol];
      if (typeof original !== 'function') return undefined;
      var counted = make(original);
      try {
        defineProperty(RegExpProto, symbol, { value: counted, writable: true, enumerable: false, configurable: true });
      } catch (e) {
        cannotInstall('RegExp');
      }
      return counted;
    }

    // A method a search value has for the operation (GetMethod), or undefined
    function hookOf(value, symbol) {
      if (value === null || value === undefined) return undefined;
      var hook = value[symbol];
      if (hook === null || hook === undefined) return undefined;
      if (typeof hook !== 'function') throw new TypeErrorCtor(typeof hook + (typeof hook === 'object' ? '' : ' ' + StringCtor(hook)) + ' is not a function');
      return hook;
    }

    patch(stringProto, 'split', function (previous) {
      return function split(separator, limit) {
        if (this === null || this === undefined) return apply(previous, this, arguments);
        var splitter = hookOf(separator, splitSymbol);
        // A separator's own split method gets the receiver and the limit as they are
        if (splitter !== undefined && splitter !== countedSplit) return apply(splitter, separator, [this, limit]);
        return splitInto(textOf(this), limit, separator, splitter === undefined ? previous : undefined);
      };
    });
    /** How many pieces to ask for: one more than the limit of the memory holds is enough to refuse them */
    function piecesFor(limit) {
      var most = (memoryLimit - (memoryLimit % BYTES)) / BYTES;
      var wanted = limit === undefined ? 4294967295 : toUint32(limit);
      return wanted > most ? most + 1 : wanted;
    }
    function piecesLater(limit) {
      return { __proto__: null, [primitiveSymbol]() { return piecesFor(limit); } };
    }
    // The order of the built-in: the receiver, then the limit, then the separator
    function splitInto(text, limit, separator, ofText) {
      // (A pattern reads its constructor and its flags before the limit)
      var capped = ofText !== undefined || limit === undefined || typeof limit === 'number' ? piecesFor(limit) : piecesLater(limit);
      var pieces;
      if (ofText === undefined) pieces = apply(regExpSplit, separator, [text, capped]);
      else pieces = apply(ofText, text, [separator === undefined ? undefined : toText(separator), capped]);
      if (isArray(pieces)) {
        checkLength(pieces.length, 'String.split');
        charge(pieces.length);
      }
      return pieces;
    }
    countedSplit = countPattern(splitSymbol, function (original) {
      return { [splitSymbol](text, limit) {
        if (!isObject(this)) return apply(original, this, [text, limit]);
        return handResult(splitInto(toText(asText(text)), limit, this), PRICE.text);
      } }[splitSymbol];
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
    // Node.js 22 asks a pattern for \`global\`, \`unicode\` and \`unicodeSets\` here, later versions ask it for \`flags\`
    var asksForFlags = false;
    if (regExpMatch !== undefined) apply(regExpMatch, { get flags() { asksForFlags = true; return ''; }, exec() { return null; } }, ['']);
    function flagsOf(pattern) {
      if (asksForFlags) return toText(pattern.flags);
      return pattern.global ? (pattern.unicode || pattern.unicodeSets ? 'gu' : 'g') : '';
    }
    /** RegExpExec of the language: the \`exec\` of the pattern, or the built-in where that is no function */
    function execOnce(pattern, text) {
      var exec = pattern.exec;
      var match = apply(typeof exec === 'function' ? exec : regExpExec, pattern, [text]);
      if (match !== null && !isObject(match)) throw new TypeErrorCtor('RegExp exec method returned something other than an Object or null');
      return match;
    }
    function everyMatch(pattern, flags, text) {
      var unicode = apply(stringIndexOf, flags, ['u']) !== -1 || apply(stringIndexOf, flags, ['v']) !== -1;
      var found = [];
      pattern.lastIndex = 0;
      for (var count = 0; ; count++) {
        var match = execOnce(pattern, text);
        if (match === null) return count === 0 ? null : found;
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
        return { match(pattern) {
          if (this === null || this === undefined) return apply(previous, this, arguments);
          var matcher = hookOf(pattern, matchSymbol);
          // A pattern's own match method gets the receiver as it is
          if (matcher !== undefined && matcher !== countedMatch) return handResult(apply(matcher, pattern, [this]), PRICE.text);
          var text = textOf(this);
          // Without a pattern object the built-in makes one, which is not global
          // (Its text: the built-in would read the symbol of a pattern a second time. The method of that pattern counts)
          if (matcher === undefined) return apply(previous, text, [pattern === undefined ? pattern : toText(pattern)]);
          return handResult(matchesIn(text, pattern), PRICE.text);
        } }.match;
      });
    }
    function matchesIn(text, pattern) {
      var found;
      if ((text.length + 1) * BYTES > memoryLimit && isObject(pattern)) {
        // (Asked for once: the built-in would ask the pattern again)
        var flags = flagsOf(pattern);
        found = apply(stringIndexOf, flags, ['g']) !== -1 ? everyMatch(pattern, flags, text) : execOnce(pattern, text);
      } else found = apply(regExpMatch, pattern, [text]);
      if (isArray(found) && getOwnPropertyDescriptor(found, 'index') === undefined) {
        checkLength(found.length, 'String.match');
        charge(found.length);
      }
      return found;
    }
    countedMatch = countPattern(matchSymbol, function (original) {
      return { [matchSymbol](text) {
        if (!isObject(this)) return apply(original, this, [text]);
        return handResult(matchesIn(toText(asText(text)), this), PRICE.text);
      } }[matchSymbol];
    });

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

    // What goes through all of a text is refused a pattern that does not
    function needsGlobal(pattern, name, withoutFlags) {
      if (!isRegExp(pattern)) return;
      var flags = pattern.flags;
      if (flags === null || flags === undefined) throw new TypeErrorCtor(withoutFlags);
      if (apply(stringIndexOf, toText(flags), ['g']) === -1) throw new TypeErrorCtor('String.prototype.' + name + ' called with a non-global RegExp argument');
    }

    function replacing(name, all) {
      patch(stringProto, name, function (previous) {
        return function (searchValue, replaceValue) {
          if (this === null || this === undefined) return apply(previous, this, arguments);
          if (all) needsGlobal(searchValue, name, 'String.prototype.replaceAll called on null or undefined');
          var replacer = hookOf(searchValue, replaceSymbol);
          // A search value's own replace method gets the receiver and the replacement as they are; its own steps are counted where they run
          if (replacer !== undefined && replacer !== countedReplace) return apply(replacer, searchValue, [this, replaceValue]);
          // (A function of the script is given both texts, and a pattern can have an \`exec\` of the script)
          var text = replacer !== undefined || typeof replaceValue === 'function' ? textOf(this) : toText(this);
          return replacedIn(text, searchValue, replaceValue, 'String.' + name, all, replacer === undefined ? previous : undefined);
        };
      });
    }
    // The order of the built-in: the receiver, then the search value, then the replacement
    function replacedIn(text, searchValue, replaceValue, label, all, ofText) {
      var functional = typeof replaceValue === 'function';
      var search = ofText === undefined ? searchValue : toText(functional ? asText(searchValue) : searchValue);
      var template = functional ? undefined : toText(replaceValue);
      var builtIn = ofText === undefined ? regExpReplace : ofText;
      var receiver = ofText === undefined ? searchValue : text;
      var subject = ofText === undefined ? text : search;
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
      if (ofText !== undefined) {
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
    }
    replacing('replace', false);
    replacing('replaceAll', true);
    countedReplace = countPattern(replaceSymbol, function (original) {
      return { [replaceSymbol](text, replaceValue) {
        if (!isObject(this)) return apply(original, this, [text, replaceValue]);
        return handResult(replacedIn(toText(asText(text)), this, replaceValue, 'String.replace', false));
      } }[replaceSymbol];
    });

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
      apply(addTo, pairSteps, [helperProto]);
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
      return { parse(text, reviver) {
        var source = toText(text);
        // (A slot takes two characters, itself and its comma)
        if (source.length * (BYTES / 2) > memoryLimit) checkListsIn(source);
        // (What a text makes is estimated by its length and by the lists and objects in it)
        hand(source.length * 3 + (occurrences(source, '[') + occurrences(source, '{')) * (PRICE.list + BYTES));
        return apply(original, this, [source, reviver]);
      } }.parse;
    });

    // Promise.all and the functions like it keep something for every item of their source, which is one
    // list like the arguments of a call. They answer every failure with a promise that is rejected, so
    // the source is read, or refused, when they read it: its Symbol.iterator once, and what that answers is
    // theirs to judge. Until they are settled, each item takes about as much as \`new\` of something.
    var together = PromiseCtor === undefined ? [] : ['all', 'allSettled', 'any', 'race'];
    for (var w = 0; w < together.length; w++) {
      (function (name) {
        var label = 'Promise.' + name;
        patch(PromiseCtor, name, function (original) {
          return { method(items) {
            var refusal = null;
            var plain = false;
            try {
              // (The engine reads \`resolve\` before the list: a getter there, or another class, can be code of the script)
              plain = isPlainList(items) && this === PromiseCtor && holdsValue(PromiseCtor, 'resolve');
              if (plain) {
                var length = itemsOf(items, 0);
                checkLength(length, label);
                hand(length * PRICE.made);
              }
            } catch (error) {
              // (What can't be asked whether it is a list fails when its Symbol.iterator is read)
              if (plain) refusal = { error: error };
            }
            if (refusal !== null || (!plain && items !== null && items !== undefined)) {
              var counted = {};
              counted[iteratorSymbol] = { get: function () {
                if (refusal !== null) throw refusal.error;
                var iterate = items[iteratorSymbol];
                if (typeof iterate !== 'function') {
                  if (isObject(items)) return iterate;
                  throw new TypeErrorCtor(labelOf(items) + ' is not iterable (cannot read property Symbol(Symbol.iterator))');
                }
                return function () {
                  var another = oneList(label);
                  return countedSteps(apply(iterate, items, []), function () {
                    another();
                    hand(PRICE.made);
                  });
                };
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

    patch(Function.prototype, 'bind', function (original) {
      return { bind() {
        hand(PRICE.function + arguments.length * BYTES);
        return apply(original, this, arguments);
      } }.bind;
    });

    // String(value) can be the text of a BigInt, and BigInt(text) as long as the text. Both answer behind a
    // proxy, like the global Array
    function measuredCalls(Ctor, holder) {
      var traps = objectCreate(null);
      traps.apply = function (target, self, given) {
        var result = apply(target, self, given);
        return result === given[0] ? result : handResult(result);
      };
      // (\`new String(value)\` makes the same text, for an object)
      traps.construct = function (target, given, newTarget) {
        return construct(target, given.length > 0 ? [asText(given[0])] : given, newTarget);
      };
      standsFor(Ctor, traps, holder);
    }
    function standsFor(Ctor, traps, holder) {
      var standIn = new ProxyCtor(Ctor, traps);
      try {
        if (holder !== undefined) defineProperty(holder, Ctor.name, { value: standIn, writable: true, enumerable: false, configurable: true });
        defineProperty(Ctor.prototype, 'constructor', { value: standIn, writable: true, enumerable: false, configurable: true });
      } catch (e) {
        cannotInstall(Ctor.name);
      }
      return standIn;
    }
    // The errors an AggregateError is given are copied into one list, held to the limit like that of \`Array.from\`. The
    // engine reads their Symbol.iterator after the message, the options and \`prototype\`, each of which can be code of
    // the script: what they are goes through is only known then, for a list and a text too. (\`another\`: see countedSteps)
    function askedLate(items, another) {
      if (items === null || items === undefined) return items;
      var counted = {};
      counted[iteratorSymbol] = { get: function () {
        var iterate = items[iteratorSymbol];
        if (typeof iterate !== 'function') throw new TypeErrorCtor(labelOf(items) + ' is not iterable (cannot read property Symbol(Symbol.iterator))');
        return function () { return countedSteps(apply(iterate, items, []), another); };
      } };
      return objectCreate(null, counted);
    }
    // An error is paid for where it is made, whoever calls its constructor. (Its message can be the text of a BigInt)
    function measuredError(name) {
      var Ctor = globalThis[name];
      if (typeof Ctor !== 'function') return;
      var message = name === 'AggregateError' ? 1 : name === 'SuppressedError' ? 2 : 0;
      var ofError = function (given) {
        hand(PRICE.error);
        var list = [];
        for (var i = 0; i < given.length; i++) list[i] = i === message ? asText(given[i]) : given[i];
        if (name === 'AggregateError' && list.length > 0) list[0] = askedLate(list[0], oneList(name));
        return list;
      };
      // (That list is new, and counts toward the second total)
      var made = function (error) {
        if (name === 'AggregateError') handResult(error.errors);
        return error;
      };
      var traps = objectCreate(null);
      traps.apply = function (target, self, given) { return made(apply(target, self, ofError(given))); };
      traps.construct = function (target, given, newTarget) { return made(construct(target, ofError(given), newTarget)); };
      var standIn = standsFor(Ctor, traps, globalThis);
      // (The others derive from the Error a script has)
      if (getPrototypeOf(Ctor) === ErrorCtor) ObjectCtor.setPrototypeOf(Ctor, ErrorStandIn);
      else if (Ctor === ErrorCtor) ErrorStandIn = standIn;
    }
    var ErrorCtor = Error;
    var ErrorStandIn = ErrorCtor;
    var errors = ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError', 'URIError', 'AggregateError', 'SuppressedError'];
    for (var x = 0; x < errors.length; x++) measuredError(errors[x]);
    var ofWebAssembly = typeof WebAssembly === 'object' ? ObjectCtor.getOwnPropertyNames(WebAssembly) : [];
    for (var y = 0; y < ofWebAssembly.length; y++) {
      var member = WebAssembly[ofWebAssembly[y]];
      if (typeof member === 'function' && getPrototypeOf(member) === ErrorCtor) ObjectCtor.setPrototypeOf(member, ErrorStandIn);
    }
    measuredCalls(StringCtor, globalThis);
    if (BigIntCtor !== undefined) measuredCalls(BigIntCtor, globalThis);
    measuredCalls(Symbol, globalThis);

    var growingTexts = ${JSON.stringify(GROWING_TEXT_METHODS)};
    for (var t = 0; t < growingTexts.length; t++) ofText[growingTexts[t]] = stringProto[growingTexts[t]];

    // The second total: what the built-ins answer with is measured, whichever they are, but for the ones
    // named here. Those answer with something of a fixed size, a part of a text (which shares its
    // characters), or what was there before; or they are measured where they are patched. A method a later
    // engine brings is measured.
    var pieces = objectCreate(null);
    pieces.split = PRICE.text;
    pieces.entries = PRICE.pair - BYTES;
    // (The engine gives each object that becomes a prototype a layout of its own)
    pieces.create = PRICE.made;
    function measureAnswers(holder, unmeasured, each) {
      var names = ObjectCtor.getOwnPropertyNames(holder);
      for (var n = 0; n < names.length; n++) {
        if (names[n] === 'constructor' || apply(stringProto.includes, ' ' + unmeasured + ' ', [' ' + names[n] + ' '])) continue;
        measureAnswer(holder, names[n], pieces[names[n]] || each);
      }
    }
    function measureAnswer(holder, name, each) {
      var held = getOwnPropertyDescriptor(holder, name);
      if (held === undefined || typeof held.value !== 'function') return;
      patch(holder, name, function (original) {
        return { method() {
          var result = apply(original, this, arguments);
          // (The engine has every single character once)
          return handResult(result, name === 'split' && arguments[0] === '' ? 0 : each);
        } }.method;
      });
    }
    var ofNames = ['keys', 'getOwnPropertyNames'];
    for (var k = 0; k < ofNames.length; k++) {
      patch(ObjectCtor, ofNames[k], function (original) {
        return { method() { return nameList(apply(original, this, arguments)); } }.method;
      });
    }
    measureAnswers(ObjectCtor, 'keys getOwnPropertyNames assign defineProperties defineProperty freeze fromEntries getOwnPropertyDescriptor ' +
      'getOwnPropertyDescriptors getPrototypeOf groupBy hasOwn is isExtensible isFrozen isSealed preventExtensions seal setPrototypeOf');
    measureAnswers(ArrayCtor, 'isArray');
    measureAnswers(arrayProto, 'at copyWithin every fill find findIndex findLast findLastIndex forEach includes ' +
      'indexOf lastIndexOf pop push reduce reduceRight reverse shift some sort toString unshift');
    var ofItems = ['entries', 'keys', 'values'];
    for (var m = 0; m < ofItems.length; m++) measureAnswer(mapProto, ofItems[m]);
    // (The engine has one function under both names)
    defineProperty(mapProto, iteratorSymbol, { value: mapProto.entries, writable: true, enumerable: false, configurable: true });
    // \`keys\` and \`values\` of a Set are one with its iterator method, and that stays the engine's: replaced in one realm,
    // Sets are gone through more slowly in the whole process. What keeps their iterators, a list or an object, is counted
    measureAnswer(setProto, 'entries');
    measureAnswers(StringCtor, '');
    measureAnswers(stringProto, 'at charAt charCodeAt codePointAt endsWith includes indexOf isWellFormed lastIndexOf ' +
      'localeCompare match matchAll search slice startsWith substr substring toString trim trimEnd trimLeft trimRight ' +
      'trimStart valueOf');
    // (A part of the text of a BigInt keeps that text, which is new)
    var ofParts = ['slice', 'substring', 'substr', 'trim', 'trimStart', 'trimEnd'];
    for (var q = 0; q < ofParts.length; q++) {
      patch(stringProto, ofParts[q], function (original) {
        var partOf = apply(bindTo, callOn, [original]);
        if (original.length === 0) return { method() { return partOf(typeof this === 'string' ? this : asText(this)); } }.method;
        return { method(from, to) { return partOf(typeof this === 'string' ? this : asText(this), from, to); } }.method;
      });
    }
    // (One function under both names)
    defineProperty(stringProto, 'trimLeft', { value: stringProto.trimStart, writable: true, enumerable: false, configurable: true });
    defineProperty(stringProto, 'trimRight', { value: stringProto.trimEnd, writable: true, enumerable: false, configurable: true });
    measureAnswers(NumberCtor.prototype, 'valueOf');
    measureAnswers(Error.prototype, '');
    measureAnswers(Symbol.prototype, 'valueOf');
    measureAnswers(iteratorProto, 'every find forEach reduce some');
    measureAnswers(JSON, 'isRawJSON parse rawJSON');
    patch(JSON, 'rawJSON', function (original) {
      return { rawJSON() {
        var result = apply(original, this, arguments);
        handResult(result.rawJSON);
        return result;
      } }.rawJSON;
    });
    measureAnswers(Date.prototype, 'valueOf');
    // (One function under both names, too)
    defineProperty(Date.prototype, 'toGMTString', { value: Date.prototype.toUTCString, writable: true, enumerable: false, configurable: true });
    if (BigIntCtor !== undefined) {
      measureAnswers(BigIntCtor, '');
      measureAnswers(BigIntCtor.prototype, 'valueOf');
    }
    // (With the functions that settle one, or the error it is rejected with. Not \`resolve\`, nor \`then\` of a promise: a
    // realm that replaces one of them slows down the promises of the whole thread, those of the host included)
    if (PromiseCtor !== undefined) measureAnswers(PromiseCtor, 'resolve', PRICE.other);
    if (typeof Iterator === 'function') measureAnswers(Iterator, '');
    if (RegExpProto !== undefined) {
      // (Not \`exec\`: see measureExec)
      measureAnswer(RegExpProto, 'toString');
      measureAnswer(RegExp, 'escape');
      var matchAllSymbol = Symbol.matchAll;
      var regExpMatchAll = RegExpProto[matchAllSymbol];
      patch(stringProto, 'matchAll', function (original) {
        return { matchAll(pattern) {
          if (this === null || this === undefined) return apply(original, this, arguments);
          needsGlobal(pattern, 'matchAll', 'The .flags property of the argument to String.prototype.matchAll cannot be null or undefined');
          var matcher = hookOf(pattern, matchAllSymbol);
          // (Its text, as in \`match\`)
          if (matcher === undefined) return apply(original, textOf(this), [pattern === undefined ? pattern : toText(asText(pattern))]);
          // (A pattern's own method gets the receiver as it is)
          if (matcher !== countedMatchAll) return handResult(apply(matcher, pattern, [this]));
          return handResult(apply(regExpMatchAll, pattern, [textOf(this)]));
        } }.matchAll;
      });
      countedMatchAll = countPattern(matchAllSymbol, function (original) {
        return { [matchAllSymbol](text) {
          return handResult(apply(original, this, [isObject(this) ? toText(asText(text)) : text]));
        } }[matchAllSymbol];
      });
      // \`test\` and \`search\` give their text to \`exec\`, which can be a function of the script
      patch(RegExpProto, 'test', function (original) {
        var testOn = apply(bindTo, callOn, [original]);
        return { test(text) { return testOn(this, typeof text === 'string' ? text : asText(text)); } }.test;
      });
      var searchSymbol = Symbol.search;
      var regExpSearch = RegExpProto[searchSymbol];
      var searchBy = apply(bindTo, callOn, [regExpSearch]);
      var countedSearch = countPattern(searchSymbol, function () {
        return { [searchSymbol](text) { return searchBy(this, typeof text === 'string' ? text : asText(text)); } }[searchSymbol];
      });
      patch(stringProto, 'search', function (original) {
        var searchOn = apply(bindTo, callOn, [original]);
        return { search(pattern) {
          if (this === null || this === undefined || (typeof this === 'string' && !isObject(pattern))) return searchOn(this, pattern);
          var searcher = pattern === null || pattern === undefined ? undefined : pattern[searchSymbol];
          if (searcher === countedSearch) return searchBy(pattern, textOf(this));
          if (searcher === null || searcher === undefined) return searchOn(textOf(this), pattern === undefined ? pattern : toText(pattern));
          // (The engine refuses what is no function)
          if (typeof searcher !== 'function') return searchOn(this, { __proto__: null, [searchSymbol]: searcher });
          return apply(searcher, pattern, [this]);
        } }.search;
      });
      var matches = getPrototypeOf(apply(regExpMatchAll, new RegExp('', 'g'), ['']));
      patch(matches, 'next', function (original) {
        return { next() {
          var step = apply(original, this, []);
          if (isObject(step.value)) handMatch(step.value);
          return step;
        } }.next;
      });
    }
    // (An object of a script has a long name for this only where the script can reach a symbol. Elsewhere it stays the
    // engine's, which writes \`#<Object>\` into the text of an error only while it does)
    if (setConstructor) measureAnswer(ObjectCtor.prototype, 'toString');
    var texts = ['decodeURI', 'decodeURIComponent', 'encodeURI', 'encodeURIComponent', 'escape', 'unescape'];
    for (var u = 0; u < texts.length; u++) measureAnswer(globalThis, texts[u]);

    // Lists of bytes, whose items lie outside of the engine's own memory. A script reaches them where its globals keep
    // their names. (The methods that make another one ask \`constructor\` for it: see \`setConstructor\`)
    if (setConstructor && typeof ArrayBuffer === 'function') measureBytes();
    function measureBytes() {
      var isView = ArrayBuffer.isView;
      var bufferSize = getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get;
      var Bytes = getPrototypeOf(Uint8Array);
      var viewSize = getOwnPropertyDescriptor(Bytes.prototype, 'byteLength').get;
      var bytesItems = Bytes.prototype[iteratorSymbol];
      function isBuffer(value) {
        try {
          return apply(bufferSize, value, []) >= 0;
        } catch (e) {
          return false;
        }
      }
      function checkBytes(amount, label) {
        if (amount > memoryLimit) refuse(label, amount);
      }
      /** What a list is made of: anything that says itself how much it is goes through \`listed\` */
      function known(source) {
        return !isObject(source) || isPlainList(source) || isBytes(source) || isBuffer(source) ? source : listed(source);
      }
      /**
       * What has an iterator becomes a list first, as in the engine. Without one it is read by its length, which is
       * read once: each slot when its turn comes, right before it is converted.
       */
      function listed(source) {
        var iterate = source[iteratorSymbol];
        if (iterate === undefined || iterate === null) {
          var length = toLength(source.length);
          checkLength(length, 'TypedArray.from');
          return slotsOf(source, length);
        }
        // (An iterator that cannot be called is for the engine to refuse)
        if (typeof iterate !== 'function') return { __proto__: null, [iteratorSymbol]: iterate };
        // (Read by its length, the number that was counted)
        return defineProperty(listFrom(ArrayCtor, source, iterate), iteratorSymbol, { value: undefined });
      }
      function isBytes(value) {
        try {
          return isView(value) && apply(viewSize, value, []) >= 0;
        } catch (e) {
          return false;
        }
      }
      /** The same for \`from\`, which iterates whatever has an iterator: texts and lists of bytes too */
      function iterated(source) {
        if (source === null || source === undefined || isPlainList(source) || yieldsItsBytes(source)) return source;
        return listed(source);
      }
      function yieldsItsBytes(source) {
        if (!isBytes(source)) return false;
        for (var holder = source; holder !== null && !isScriptProxy(holder); holder = getPrototypeOf(holder)) {
          var held = getOwnPropertyDescriptor(holder, iteratorSymbol);
          if (held !== undefined) return held.value === bytesItems && stepsAsBuilt(arrayIteratorProto, arrayNext);
        }
        return false;
      }
      ObjectCtor.getOwnPropertyNames(globalThis).forEach(function (name) {
        var Ctor = globalThis[name];
        var isList = typeof Ctor === 'function' && getPrototypeOf(Ctor) === Bytes;
        if (!isList && Ctor !== ArrayBuffer) return;
        var traps = objectCreate(null);
        traps.construct = function (target, given, newTarget) {
          var source = isList ? known(given[0]) : toInteger(given[0]);
          var rest = [source];
          for (var i = 1; i < given.length; i++) rest[i] = given[i];
          if (!isObject(source)) checkBytes(toInteger(source) * (isList ? target.BYTES_PER_ELEMENT : 1), name);
          // (A buffer that can grow has the memory for all of it from the start)
          var most = 0;
          if (!isList && isObject(given[1])) {
            most = given[1].maxByteLength;
            if (most !== undefined) most = toInteger(most);
            rest[1] = { maxByteLength: most };
            checkBytes(most, name);
          }
          var made = construct(target, rest, newTarget);
          var bytes = isList ? (isBuffer(source) ? 0 : apply(viewSize, made, [])) : apply(bufferSize, made, []);
          hand(PRICE.made + (most > bytes ? most : bytes));
          return made;
        };
        standsFor(Ctor, traps, globalThis);
      });
      patch(Bytes, 'from', function (original) {
        return { from(source, mapper, self) {
          // (On what is no constructor, or with a mapper that is no function, it is refused before the source is read)
          var asked = typeof this === 'function' && (mapper === undefined || typeof mapper === 'function');
          var items = asked ? iterated(source) : source;
          return apply(original, this, [items, mapper, self]);
        } }.from;
      });
      // Their text: each item is converted once, and the text is checked as it grows
      var itemsIn = getOwnPropertyDescriptor(Bytes.prototype, 'length').get;
      ['join', 'toLocaleString'].forEach(function (name) {
        patch(Bytes.prototype, name, function (original) {
          return { method(first, second) {
            var length = 0;
            try {
              length = apply(itemsIn, this, []);
            } catch (e) { /* no such list: the built-in says so */ }
            if (length === 0) return apply(original, this, arguments);
            var between = name === 'join' && first !== undefined ? toText(first) : ',';
            var text = '';
            for (var i = 0; i < length; i++) {
              // (The conversions can make the list shorter)
              var item = this[i];
              if (i > 0) text += between;
              if (item !== undefined) text += toText(name === 'join' ? item : item.toLocaleString(first, second));
              checkText(text.length, 'TypedArray.' + name);
            }
            return handResult(text);
          } }.method;
        });
      });
      measureAnswer(Uint8Array.prototype, 'toHex');
      measureAnswer(Uint8Array.prototype, 'toBase64');
      ['toReversed', 'toSorted', 'with', 'fromHex', 'fromBase64'].forEach(function (name) {
        patch(name in Uint8Array ? Uint8Array : Bytes.prototype, name, function (original) {
          return { method() {
            var made = apply(original, this, arguments);
            hand(PRICE.made + apply(viewSize, made, []));
            return made;
          } }.method;
        });
      });
      ['transfer', 'transferToFixedLength'].forEach(function (name) {
        patch(ArrayBuffer.prototype, name, function (original) {
          return { method(length) {
            var size = length === undefined ? undefined : toInteger(length);
            if (size !== undefined) checkBytes(size, 'ArrayBuffer.' + name);
            var made = apply(original, this, [size]);
            hand(PRICE.made + apply(bufferSize, made, []));
            return made;
          } }.method;
        });
      });
    }

    // Languages: how long a text is, or a list of its parts, is up to what the script gives. A script reaches Intl where
    // its globals keep their names, too. (Not measured: \`select\` and \`compare\`, whose answers were there before)
    if (setConstructor && typeof Intl === 'object') measureLanguages();
    function measureLanguages() {
      // A part is an object of up to four members, one of them a new text
      var PART = PRICE.object + 4 * PRICE.member + PRICE.text;
      function handParts(result, label) {
        if (!isArray(result)) return handResult(result, PRICE.other);
        checkLength(result.length, label);
        var bytes = 0;
        for (var i = 0; i < result.length; i++) {
          var part = isObject(result[i]);
          var text = part ? result[i].value : result[i];
          bytes += (part ? PART : PRICE.text) + (typeof text === 'string' ? text.length * 2 : 0);
        }
        hand(bytes);
        return handResult(result);
      }
      function measureMethods(holder, of) {
        ObjectCtor.getOwnPropertyNames(holder).forEach(function (name) {
          var held = getOwnPropertyDescriptor(holder, name);
          var label = of + '.' + name;
          if (typeof held.get === 'function' && name === 'format') measureFormat(holder, held, label);
          else if (typeof held.get === 'function' && name !== 'compare') measureMember(holder, name, held, label);
          else if (typeof held.value === 'function' && held.value.prototype === undefined && name !== 'select' && name !== 'selectRange') {
            patch(holder, name, function (original) {
              return { method() { return handParts(apply(original, this, arguments), label); } }.method;
            });
          }
        });
      }
      // A member of a Locale is a text or a list, made anew each time it is read
      function measureMember(holder, name, held, label) {
        var read = held.get;
        held.get = getOwnPropertyDescriptor({ get [name]() { return handParts(apply(read, this, []), label); } }, name).get;
        defineProperty(holder, name, held);
      }
      // For a number or a date \`format\` is read, and each formatter has one function of its own for it
      function measureFormat(holder, held, label) {
        var read = held.get;
        var formats = new WeakMap();
        held.get = getOwnPropertyDescriptor({ get format() {
          var format = apply(read, this, []);
          var own = apply(weakGet, formats, [format]);
          if (own === undefined) {
            own = { ''(value) { return handParts(apply(format, undefined, arguments), label); } }[''];
            apply(weakSet, formats, [format, own]);
          }
          return own;
        } }, 'format').get;
        defineProperty(holder, 'format', held);
      }
      // The texts of a list are gone through once and checked as they come, and one text of them is charged like that of
      // \`join\`. (Between two parts there is one more. What a language puts between two items has at most 7 characters, as
      // far as ICU knows them; only before the last item and after it there can be a few more)
      var BETWEEN = 8;
      function measureList(name, slots) {
        var label = 'ListFormat.' + name;
        patch(Intl.ListFormat.prototype, name, function (original) {
          return { method(list) {
            var count = 0;
            var characters = 0;
            var result = apply(original, this, [askedLate(list, function (item) {
              checkLength(++count * slots, label);
              if (typeof item === 'string') checkText(characters += item.length + BETWEEN, label);
            })]);
            if (typeof result === 'string') chargeBytes(result.length * 2);
            return result;
          } }.method;
        });
      }
      measureMethods(Intl, 'Intl');
      ObjectCtor.getOwnPropertyNames(Intl).forEach(function (name) {
        var Kind = Intl[name];
        if (typeof Kind !== 'function' || Kind.prototype === undefined) return;
        measureMethods(Kind, name);
        if (name !== 'Segmenter') measureMethods(Kind.prototype, name);
      });
      if (typeof Intl.ListFormat === 'function') {
        measureList('format', 1);
        measureList('formatToParts', 2);
      }
      if (typeof Intl.Segmenter === 'function') measureSegments(Intl.Segmenter.prototype);
      // Segments, and each iterator of them, hold a copy of the text outside of the engine's own memory
      function measureSegments(segmenterProto) {
        var lengths = new WeakMap();
        var segmentsProto = getPrototypeOf(new Intl.Segmenter().segment(''));
        var segmentsItems = segmentsProto[iteratorSymbol];
        patch(segmenterProto, 'segment', function (original) {
          return { segment(input) {
            var text = input;
            // (Any other value is made a text when the engine asks for it, once)
            var segments = apply(original, this, [typeof input === 'string' ? input : objectCreate(null, {
              toString: { value: function () { return text = toText(input); } }
            })]);
            apply(weakSet, lengths, [segments, text.length]);
            hand(PRICE.other + text.length * 2);
            return segments;
          } }.segment;
        });
        function handSegment(segment) {
          if (segment !== undefined) hand(PART + segment.segment.length * 2);
        }
        patch(segmentsProto, 'containing', function (original) {
          return { containing() {
            var segment = apply(original, this, arguments);
            handSegment(segment);
            return segment;
          } }.containing;
        });
        patch(getPrototypeOf(apply(segmentsItems, new Intl.Segmenter().segment(''), [])), 'next', function (original) {
          return { next() {
            var step = apply(original, this, []);
            handSegment(step.value);
            return step;
          } }.next;
        });
        defineProperty(segmentsProto, iteratorSymbol, { value: { [iteratorSymbol]() {
          var iterator = apply(segmentsItems, this, []);
          hand(PRICE.other + apply(weakGet, lengths, [this]) * 2);
          return iterator;
        } }[iteratorSymbol], writable: true, enumerable: false, configurable: true });
      }
    }

    // An object with a member for each pair, and the lists of a grouping. (A long name can be the text of a BigInt)
    function handNames(object) {
      var keys = ownKeys(object);
      var bytes = keys.length * PRICE.newMember;
      for (var i = 0; i < keys.length; i++) {
        if (typeof keys[i] === 'string' && keys[i].length > ${LONG_TEXT}) bytes += keys[i].length * 2;
      }
      hand(bytes);
    }
    patch(ObjectCtor, 'fromEntries', function (original) {
      return { fromEntries() {
        var result = apply(original, this, arguments);
        hand(PRICE.object);
        handNames(result);
        return result;
      } }.fromEntries;
    });
    var mapSize = getOwnPropertyDescriptor(mapProto, 'size').get;
    function grouping(holder) {
      patch(holder, 'groupBy', function (original) {
        return { groupBy(items, callback) {
          var result = apply(original, this, [items, typeof callback !== 'function' ? callback : function (item, index) {
            hand(BYTES * 2);
            charge(1);
            return callback(item, index);
          }]);
          if (holder === ObjectCtor) handNames(result);
          var groups = holder === ObjectCtor ? ownKeys(result).length : apply(mapSize, result, []);
          hand((holder === ObjectCtor ? groups : groups * 2) * PRICE.list);
          chargeBytes(groups * ENTRY);
          return result;
        } }.groupBy;
      });
    }
    grouping(ObjectCtor);
    grouping(Map);
    var ofSets = ['union', 'intersection', 'difference', 'symmetricDifference'];
    var setSize = getOwnPropertyDescriptor(setProto, 'size').get;
    var setIteratorProto = getPrototypeOf(apply(setValues, new SetCtor(), []));
    var setNext = setIteratorProto.next;
    // Whether a method of a set reads of \`other\` what the engine keeps for it: as many keys as its size says
    function isPlainSet(other) {
      try { apply(setSize, other, []); } catch (e) { return false; }
      if (getPrototypeOf(other) !== setProto || !stepsAsBuilt(setIteratorProto, setNext)) return false;
      var keys = getOwnPropertyDescriptor(setProto, 'keys');
      return keys !== undefined && keys.value === setValues && getOwnPropertyDescriptor(other, 'keys') === undefined;
    }
    function countSets(name, addsKeys, copiesSet) {
      patch(setProto, name, function (original) {
        return { method(other) {
          var set = this;
          var counted = 0;
          var given = arguments;
          if (addsKeys && isObject(other) && !isPlainSet(other)) {
            // One that only looks like a set has as many keys as its iterator yields: each new one is counted before it is added
            var seen = new SetCtor();
            given = [standInFor(other, function (key) {
              if (apply(setHas, set, [key]) || apply(setHas, seen, [key])) return;
              chargeBytes(ENTRY);
              counted++;
              apply(setAdd, seen, [key]);
            })];
          }
          var made = apply(original, set, given);
          var size = apply(setSize, made, []);
          // (\`difference\` and \`symmetricDifference\` take keys out of a copy of the set, which keeps the room for them)
          var room = copiesSet ? apply(setSize, set, []) : 0;
          hand(PRICE.made + (room > size ? room : size) * BYTES * 2);
          if (size > counted) chargeBytes((size - counted) * ENTRY);
          return made;
        } }.method;
      });
    }
    for (var f = 0; f < ofSets.length; f++) countSets(ofSets[f], f === 0 || f === 3, f >= 2);
  }

  // \`exec\` of a pattern is paid for where the script calls it by its name. With a function of its own in the
  // place of the built-in every method that takes a pattern leaves the engine's fast path, so it gets one only
  // when a script reads it in another way (see ./handed-over.transform). The same goes for \`constructor\`,
  // which makes the text of a pattern out of a BigInt: with another one there, \`split\` leaves that path in every realm
  // of the thread, the host's included.
  // That is after the set-up, when STRICT and SECURE have no \`globalThis\` any more: all it needs is taken here.
  var realm = globalThis;
  var PatternCtor = typeof RegExp === 'function' ? RegExp : undefined;
  var regExpProto = PatternCtor === undefined ? undefined : PatternCtor.prototype;
  var exec = regExpProto === undefined ? undefined : regExpProto.exec;
  // The last match that was counted, by the function in the place of \`exec\` or where \`exec\` was called
  var lastCounted;
  var PatternStandIn;
  if (limited && PatternCtor !== undefined) {
    if (ProxyCtor === undefined) cannotInstall('RegExp');
    var ofPattern = objectCreate(null);
    ofPattern.apply = function (target, self, given) {
      var pattern = given[0];
      // (Called without \`new\`, it answers with a pattern of its own as it is)
      if (given[1] === undefined && isObject(pattern)) {
        var matcher = pattern[matchSymbol];
        if ((matcher === undefined ? isPattern(pattern) : matcher) && pattern.constructor === PatternStandIn) return pattern;
      }
      return withSource(apply(target, self, [sourceOfPattern(pattern), given[1]]), pattern);
    };
    ofPattern.construct = function (target, given, newTarget) {
      return withSource(construct(target, [sourceOfPattern(given[0]), given[1]], newTarget), given[0]);
    };
    PatternStandIn = new ProxyCtor(PatternCtor, ofPattern);
    patch(regExpProto, 'compile', function (original) {
      return { compile(pattern, flags) { return withSource(apply(original, this, [sourceOfPattern(pattern), flags]), pattern); } }.compile;
    });
    // (An object that is no pattern can answer with the text of a BigInt, and not for its text alone: what was made of it
    // is counted. Nothing was where \`RegExp\` answers with the object itself)
    function sourceOfPattern(given) { return isObject(given) ? given : asText(given); }
    function withSource(pattern, given) {
      if (pattern !== given && isObject(given) && !isPattern(given)) handResult(apply(regExpSource, pattern, []));
      return pattern;
    }
    function isPattern(value) {
      // (The prototype of patterns has a source and is none)
      if (value === regExpProto) return false;
      try {
        apply(regExpSource, value, []);
        return true;
      } catch (e) {
        return false;
      }
    }
  }
  var patternsLeft = PatternStandIn !== undefined;
  /**
   * Puts a function that counts every match in the place of \`exec\`. Calls of the built-in can be running by then, one
   * inside the other: those are counted where they were called (see \`matched\`).
   */
  function measureExec() {
    if (!patternsLeft) return;
    // (Whole or not at all: where a step fails, it fails at the next read too)
    try {
      constructsPatterns(regExpProto, 'constructor');
      constructsPatterns(realm, 'RegExp');
    } catch (e) {
      cannotInstall('RegExp');
    }
    var held = getOwnPropertyDescriptor(regExpProto, 'exec');
    if (held !== undefined && held.value === exec) {
      patch(regExpProto, 'exec', function (original) {
        return { exec(text) {
          var result = apply(original, this, [text]);
          if (result === null) return result;
          lastCounted = result;
          return isNew(text) ? handInput(handMatch(result)) : handMatch(result);
        } }.exec;
      });
    }
    patternsLeft = false;
  }
  /** (What a script has put in that place stays) */
  function constructsPatterns(holder, name) {
    var held = getOwnPropertyDescriptor(holder, name);
    if (held === undefined || held.value !== PatternCtor) return;
    defineProperty(holder, name, { value: PatternStandIn, writable: true, enumerable: false, configurable: true });
  }
  /** A key that is only known at run time */
  function named(key) {
    if (typeof key === 'number') return key;
    var k = propertyKey(key);
    if (k === 'exec' || k === 'constructor' || k === 'RegExp' || k === 'getOwnPropertyDescriptor' || k === 'getOwnPropertyDescriptors' || k === 'Reflect') measureExec();
    return k;
  }

  // \`*\`, \`**\`, \`<<\` and \`>>\` can make a BigInt far longer than their operands, and are compiled
  // to these functions. A value is held to the size the interpreter holds it to: by its operands
  // where they say that it is larger, otherwise when it is there.
  var MAX_BITS = ${MAX_BIGINT_BITS};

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
    if (fitsWord(value)) return value;
    var bits = bitsOf(value);
    if (bits > MAX_BITS) tooLarge();
    hand(PRICE.other + bits / 8);
    return value;
  }
  /** The result of any other operator that can be a BigInt */
  function made(value) {
    if (typeof value === 'bigint') handBig(value);
    return value;
  }
  /**
   * What is given where the text of a BigInt stays: as a key, as the message of an error, with a part of it. That text is
   * counted, also where an object answers with the BigInt. (The engine asks such an object itself, when it is its turn.)
   * A text that is made for the length of a call alone is not counted: \`'abc'.indexOf(big)\`, \`big in object\`. It has
   * about 315,000 characters at most.
   */
  function asText(value) {
    if (typeof value === 'bigint') return limited ? handResult(StringCtor(value)) : value;
    if (!limited || !isObject(value)) return value;
    return {
      __proto__: null,
      get [primitiveSymbol]() {
        var convert = value[primitiveSymbol];
        if (convert === undefined || convert === null) convert = ordinaryToPrimitive;
        if (typeof convert !== 'function') return convert;
        return function (hint) { return asText(apply(convert, value, [hint])); };
      }
    };
  }
  /** The text a method is called on. (Null and undefined are the engine's to refuse) */
  function textOf(self) {
    return typeof self === 'string' || self === null || self === undefined ? self : toText(asText(self));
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
    if (!lengthens(left, right)) return left << right;
    checkShift(left, NumberCtor(right));
    return made(left << right);
  }
  function shiftRight(left, right) {
    if (typeof left === 'number' && typeof right === 'number') return left >> right;
    left = toNumeric(left);
    right = toNumeric(right);
    // (To the right by a negative count is to the left)
    if (!lengthens(left, right)) return left >> right;
    checkShift(left, -NumberCtor(right));
    return made(left >> right);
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
    if (isPlainList(source)) {
      if (typeof source === 'string') hasItems(frame, itemsOf(source, frame ? frame.total : 0), false);
      else hasItems(frame, source.length, true);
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
      // (What is written out, the first total has)
      if (id !== 0) hand(array.length * BYTES);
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
  // What syntax copies: the members of \`{...source}\`, and what the rest element of a pattern collects. The pattern is
  // the engine's, and what it is given makes no difference to the program: the source itself, whose size is known, or
  // something that hands on what the source answers, each read when the pattern makes it, and counts what is collected.
  // The \`shape\` of a pattern says what each of its parts is given to (see Shape in ./handed-over.transform).
  var MEMBERS = { list: false, rest: true, parts: [] };
  var ITEMS = { list: true, rest: true, parts: [] };
  var shapes = objectCreate(null);
  function shapeFrom(text) {
    if (typeof text !== 'string') text = StringCtor(text);
    return shapes[text] || (shapes[text] = parseJson(text));
  }
  var standsForSource = new WeakMap();
  var setSource = WeakMap.prototype.set;
  var getSource = WeakMap.prototype.get;
  function standIn(made, source) {
    apply(setSource, standsForSource, [made, source]);
    return made;
  }
  /** The value of an assignment to a pattern */
  function sourceOf(value) {
    var source = isObject(value) ? apply(getSource, standsForSource, [value]) : undefined;
    return source === undefined ? value : source;
  }
  function partFor(shape, index) {
    return index < shape.parts.length ? shape.parts[index] : null;
  }

  /** What a pattern of that shape is given for a value. (For \`undefined\` it takes its default; members of nothing are the engine's error) */
  function given(value, shape) {
    if (!limited || shape === null || (value === undefined && shape.orElse === true)) return value;
    if (shape.list) return itemsFor(value, shape);
    return value === undefined || value === null ? value : membersFor(value, shape);
  }

  function membersFor(source, shape) {
    if (shape.parts.length === 0 && !isScriptProxy(source)) {
      handMembers(ownKeys(isObject(source) ? source : ObjectCtor(source)));
      return source;
    }
    // The pattern reads one member for each of its parts, in their order. What it reads after them is collected
    var reads = 0;
    var handler = objectCreate(null);
    handler.get = function (target, key) {
      var value = source[key];
      return given(value, partFor(shape, reads++));
    };
    handler.ownKeys = function () {
      var keys = ownKeys(ObjectCtor(source));
      handMembers(keys);
      return keys;
    };
    handler.getOwnPropertyDescriptor = function (target, key) {
      var own = getOwnPropertyDescriptor(ObjectCtor(source), key);
      if (own !== undefined) own.configurable = true;
      return own;
    };
    return standIn(new ProxyCtor(objectCreate(null), handler), source);
  }

  function itemsFor(source, shape) {
    if (shape.parts.length === 0 && isPlainList(source)) {
      collected(source, 'Rest element');
      hand(PRICE.list + source.length * BYTES);
      return source;
    }
    var items = {};
    items[iteratorSymbol] = { value: function () { return stepsOf(source, shape); } };
    return standIn(objectCreate(null, items), source);
  }

  /** The iterator of a source, for a pattern. */
  function stepsOf(source, shape) {
    var iterate = source === undefined || source === null ? undefined : source[iteratorSymbol];
    if (typeof iterate !== 'function') throw new TypeErrorCtor(labelOf(source) + ' is not iterable');
    var another = shape.rest ? oneList('Rest element') : null;
    if (another !== null) {
      hand(PRICE.list);
      if (iterate === arrayItems && ownArray(source) && stepsAsBuilt(arrayIteratorProto, arrayNext)) {
        checkLength(source.length, 'Rest element');
        hand(source.length * BYTES);
        another = null;
      }
    }
    var iterator = apply(iterate, source, []);
    if (!isObject(iterator)) throw new TypeErrorCtor('Result of the Symbol.iterator method is not an object');
    var next = iterator.next;
    var count = another === null ? null : function (item) {
      try {
        another();
        hand(BYTES);
        fresh(item);
      } catch (refusal) {
        // (The pattern does not close an iterator that throws)
        try {
          var close = iterator.return;
          if (typeof close === 'function') apply(close, iterator, []);
        } catch (e) { /* the refusal is the answer */ }
        throw refusal;
      }
    };
    var reads = 0;
    return objectCreate(null, {
      next: { value: function () {
        var step = apply(next, iterator, []);
        var part = partFor(shape, reads++);
        return (part === null && count === null) || !isObject(step) ? step : new Step(step, part, count);
      } },
      return: { get: function () {
        var close = iterator.return;
        return typeof close !== 'function' ? close : function () { return apply(close, iterator, []); };
      } }
    });
  }
  /** One step of it: \`done\` and \`value\` are read when the pattern reads them */
  function Step(step, part, count) {
    this.step = step;
    this.part = part;
    this.count = count;
  }
  Step.prototype = ObjectCtor.freeze(objectCreate(null, {
    done: { get: function () { return this.step.done; } },
    value: { get: function () {
      var value = this.step.value;
      if (this.count !== null) apply(this.count, undefined, [value]);
      return given(value, this.part);
    } }
  }));
  function labelOf(value) {
    var type = typeof value;
    // (The text of a BigInt is a new one, and the error can end in a promise)
    return isObject(value) || type === 'symbol' || value === undefined ? type : value === null ? 'null' : type + ' ' + asText(value);
  }

  function restSource(source) {
    return given(source, ITEMS);
  }
  function membersOf(source) {
    if (source === undefined || source === null) {
      throw new TypeErrorCtor("Cannot destructure '" + source + "' as it is " + source + '.');
    }
    return given(source, MEMBERS);
  }
  function from(source, text) {
    var shape = shapeFrom(text);
    return !shape.list && (source === undefined || source === null) ? membersOf(source) : given(source, shape);
  }
  function members(source) {
    if (typeof source === 'string') {
      hand(source.length * PRICE.newMember);
      return source;
    }
    return isObject(source) ? given(source, MEMBERS) : source;
  }

  // For a parameter with such a pattern there is a rest parameter: see ./handed-over.transform. The list of that
  // parameter has no name, and only a getter that is read from it sees it. Where a script can reach symbols it is the one
  // every object has, \`__proto__\`, so that the script finds nothing of the runtime on its lists. It answers as ever, and
  // notes the last list it was read from: the call that comes next in the program takes that list. Elsewhere it is one
  // that no script can name or replace. What the parameters are given they read from an object of the runtime.
  var objectProto = ObjectCtor.prototype;
  // (A process can do without it: node --disable-proto=delete)
  var builtProto = setConstructor ? getOwnPropertyDescriptor(objectProto, '__proto__') : undefined;
  var noting = builtProto === undefined ? Symbol('itself') : '__proto__';
  // (Nothing has a value under it, so that a pattern takes its default)
  var noneSymbol = Symbol('none');
  var emptyAnswer = ObjectCtor.freeze(objectCreate(null));
  var notedList;
  var protoGetter = getOwnPropertyDescriptor({ get __proto__() {
    if (!isArray(this)) return builtProto === undefined ? emptyAnswer : apply(builtProto.get, this, []);
    var answer = builtProto === undefined ? emptyAnswer : getPrototypeOf(this);
    notedList = this;
    return answer;
  } }, '__proto__').get;
  var toldShape;
  var toldValue;
  // Whether what a list inherits from stays as it was found: it is frozen, or a name no script has is read
  var settled = builtProto === undefined;
  var hasOwnKey = ObjectCtor.hasOwn;
  var isFrozen = ObjectCtor.isFrozen;
  if (limited) {
    defineProperty(builtProto === undefined ? arrayProto : objectProto, noting, {
      get: protoGetter,
      set: builtProto === undefined ? undefined : builtProto.set,
      enumerable: false,
      configurable: builtProto !== undefined
    });
    // (Looked for no further than here)
    if (builtProto === undefined) defineProperty(arrayProto, noneSymbol, { value: undefined, writable: false, enumerable: false, configurable: false });
    // (Its text is the engine's)
    if (builtProto !== undefined) patch(Function.prototype, 'toString', function (original) {
      var replacement = { toString() {
        return apply(original, this === protoGetter ? builtProto.get : this === replacement ? original : this, []);
      } }.toString;
      return replacement;
    });
  }
  function settle() {
    // A script that could put something of its own in the way would get the list instead
    if (hasOwnKey(arrayProto, noting) || getPrototypeOf(arrayProto) !== objectProto ||
        getOwnPropertyDescriptor(objectProto, noting).get !== protoGetter) {
      throw new TypeErrorCtor('A parameter that collects needs the built-in __proto__ of a list');
    }
    settled = isFrozen(arrayProto) && isFrozen(objectProto);
  }
  /** The name of that getter. Nothing of the script runs between this call, the read of it and the call of \`parts\` */
  function noted() {
    if (!settled) settle();
    return noting;
  }
  /** The name nothing has */
  function none() {
    if (!settled) settle();
    return noneSymbol;
  }
  /** What the parameters of a call are read from: the list, and what they are given */
  function Parts(list) {
    this.list = list;
  }
  Parts.prototype = ObjectCtor.freeze({
    __proto__: null,
    get value() {
      var value = toldValue;
      toldValue = undefined;
      return value;
    },
    get shaped() {
      return given(this.list, toldShape);
    }
  });
  var withoutList = ObjectCtor.freeze(new Parts(undefined));
  /** Without one. (A function, as each of these: the double VM gives no script an object that is fixed on its global) */
  function values() {
    return withoutList;
  }
  /** The name nothing has, for a list of that length that has no name: the engine keeps it as long as the call, which can wait */
  function counted(length) {
    hand(PRICE.list + length * BYTES);
    return none();
  }
  /** With the list noted last */
  function parts() {
    var list = notedList;
    notedList = undefined;
    hand(PRICE.list + list.length * BYTES);
    return new Parts(list);
  }
  /** The list of a rest element whose pattern collects, by the shape of that */
  function rested(text) {
    toldShape = shapeFrom(text);
    return 'shaped';
  }
  /** A parameter, with the shape of its pattern */
  function parameter(value, text) {
    toldValue = text === undefined ? value : given(value, shapeFrom(text));
    return 'value';
  }
  /** (A generator exists before its body runs, so its parameters pay for it, and for the lists of arguments that long) */
  function started(bytes, lists, length) {
    hand(bytes + (lists > 0 ? lists * (PRICE.list + length * BYTES) : 0));
    return 'length';
  }
  function argumentsOf(list) {
    hand(PRICE.list + list.length * BYTES);
    return list;
  }

  // The engine writes names into the text of an error, however long they are. What a script gets of one, in a
  // \`catch\` or from a promise, is counted once.
  var countedErrors = new WeakSet();
  function caught(error) {
    if (!limited || !isObject(error) || isScriptProxy(error)) return;
    var text;
    try {
      if (!apply(isPrototypeOf, errorProto, [error])) return;
      var held = getOwnPropertyDescriptor(error, 'message');
      text = held === undefined ? undefined : held.value;
    } catch (e) {
      // (The stack is full, or it is an object of the host that does not tell)
      if (e instanceof RangeErrorCtor) throw e;
      return;
    }
    if (typeof text !== 'string' || text.length <= ${LONG_TEXT} || apply(isIn, countedErrors, [error])) return;
    hand(text.length * 2);
    apply(addTo, countedErrors, [error]);
  }

  /**
   * The match keeps the text it was found in. That is one of the script, but where \`exec\` is given a BigInt, or an object
   * that answers with one: from the first of them on, a match in a long text of digits alone is counted with that text.
   */
  var newInputs = false;
  function asked(text) {
    if (isNew(text)) newInputs = true;
    return text;
  }
  function isNew(text) { return typeof text === 'bigint' || isObject(text); }
  function handInput(match) {
    if (holdsValue(match, 'input') && isTextOfBigInt(match.input)) handResult(match.input);
    return match;
  }
  function isTextOfBigInt(text) {
    if (typeof text !== 'string' || text.length <= 20) return false;
    for (var i = text[0] === '-' ? 1 : 0; i < text.length; i++) {
      if (text[i] < '0' || text[i] > '9') return false;
    }
    return true;
  }
  /**
   * What a call of \`exec\` answered with, where it is the match of a pattern. Nothing of the script runs between the
   * function in the place of \`exec\` and this one: a match that function counted is the last one that was counted.
   */
  function matched(result, givenList) {
    if (givenList) newInputs = true;
    if (!limited || result === null || result === lastCounted) return result;
    if (!hasArrayItems(result) || !apply(hasOwn, result, ['index'])) return result;
    lastCounted = result;
    return newInputs ? handInput(handMatch(result)) : handMatch(result);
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
    ['__safe_members', 'members'],
    ['__safe_membersOf', 'membersOf'],
    ['__safe_from', 'from'],
    ['__safe_source', 'sourceOf'],
    ['__safe_noted', 'noted'],
    ['__safe_none', 'none'],
    ['__safe_parts', 'parts'],
    ['__safe_values', 'values'],
    ['__safe_counted', 'counted'],
    ['__safe_given', 'parameter'],
    ['__safe_rested', 'rested'],
    ['__safe_started', 'started'],
    ['__safe_arguments', 'argumentsOf'],
    ['__safe_caught', 'caught'],
    ['__safe_matched', 'matched'],
    ['__safe_asked', 'asked'],
    ['__safe_made', 'made'],
    ['__safe_asText', 'asText'],
    ['__safe_named', 'named'],
    ['__safe_measureExec', 'measureExec'],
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

  /** What a method of a set is given for \`other\`: it reads the same when it reads it, and \`another\` is told each key */
  function standInFor(other, another) {
    return objectCreate(null, {
      size: { get: function () { return other.size; } },
      has: { get: function () {
        var has = other.has;
        return typeof has !== 'function' ? has : function (value) { return apply(has, other, [value]); };
      } },
      keys: { get: function () {
        var keys = other.keys;
        return typeof keys !== 'function' ? keys : function () { return countedSteps(apply(keys, other, []), another); };
      } }
    });
  }

  /** The engine's own collections: each entry that is not there yet is charged before it is added. */
  function countEntries(proto, names) {
    var has = proto.has;
    for (var n = 0; n < names.length; n++) {
      patch(proto, names[n], function (original) {
        return { method(key) {
          var there = false;
          try { there = apply(has, this, [key]); } catch (e) { /* no such collection: the method says so */ }
          if (there) return apply(original, this, arguments);
          chargeBytes(ENTRY);
          try { return apply(original, this, arguments); } catch (e) {
            // (No such collection, or a key that a weak one does not take: nothing was added)
            pending -= ENTRY;
            throw e;
          }
        } }.method;
      });
    }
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

  /** An iterator: \`next\` puts an item, or a key and a value, into the list it is given, or answers false */
  function oneAfterAnother(next) {
    var done = false;
    // (One list for all steps: the membrane, which fills it, keeps something for every list it is given)
    var held = [];
    return objectCreate(iteratorProto, {
      next: { value: function () {
        held.length = 0;
        done = done || !next(held);
        if (held.length < 2) return { done: done, value: held[0] };
        hand(PRICE.list + 2 * BYTES);
        return { done: done, value: [held[0], held[1]] };
      } }
    });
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
    // What a script is given for \`RegExp\`, where it is given one (undefined without a limit)
    patterns: PatternStandIn,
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
        // (toString of a list is its \`join\`, and this one has another)
        if (fill(copy, 0) === false) {
          var join = list.join;
          return typeof join === 'function' ? apply(join, list, []) : apply(objectText, list, []);
        }
        var made = applied(name, copy, given, list, fillNext);
        handResult(made);
        return handOver && isObject(made) ? handOver(made) : made;
      });
    },
    // The same for a text of the host: this realm's method of the name, on \`text\`, or on what it answers
    // for a String object
    onText: !limited ? null : function (name, arity, text) {
      return methodOf(name, arity, function (given) {
        return handResult(apply(ofText[name], typeof text === 'function' ? text() : text, given), pieces[name]);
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
        return apply(method, undefined, [standInFor(other, another)]);
      });
    },
    // And Symbol.iterator of an iterator helper of another realm, \`helper\` as the script holds it
    onHelper: !limited ? null : function (helper) {
      var items = methodOf('[Symbol.iterator]', 0, function () { return countedSteps(helper, oneList('Iterator')); });
      apply(addTo, foreignHelperItems, [items]);
      return items;
    },
    // \`values\`, \`keys\` or \`entries\` of a list of another realm, \`list\` as the script holds it
    iterate: function (name, list) {
      return methodOf(name, 0, function () { return handResult(apply(iterators[name], list, [])); });
    },
    // The same of a Map, a Set or a list of bytes: \`start\` begins, and answers with a function that puts the next
    // item, or the key and the value, into a list of this realm (false: there is none)
    steps: function (name, start) {
      return methodOf(name, 0, function () {
        hand(PRICE.generator);
        return oneAfterAnother(start());
      });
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
    // them directly, and may have more than a list. A list that is made for a step (see \`fresh\`) is counted
    oneByOne: function (iterable) {
      if (!limited || !isObject(iterable) || isArray(iterable)) return iterable;
      var iterate = iterable[iteratorSymbol];
      if (typeof iterate !== 'function') return iterable;
      var items = {};
      items[iteratorSymbol] = { value: function () {
        if (apply(isIn, foreignHelperItems, [iterate])) return iterable;
        var iterator = iterate === helperItems ? iterable : apply(iterate, iterable, []);
        return iterate !== setValues && canMakePairs(iterator) ? countedSteps(iterator, function () {}) : iterator;
      } };
      return objectCreate(null, items);
    },
    // For a script that has the engine's own collections. (Those of the transform count their entries themselves,
    // and take the engine's methods before this: see ./realm-safe-globals)
    countCollections: function () {
      if (!limited) return;
      countEntries(setProto, ['add']);
      countEntries(mapProto, ['set', 'getOrInsert', 'getOrInsertComputed']);
      countEntries(weakSetProto, ['add']);
      countEntries(weakMapProto, ['set', 'getOrInsert', 'getOrInsertComputed']);
      // Where patterns do not run, their prototype is frozen by now (see ./realm-regex-backstop), and \`measureExec\` does
      // nothing there. It is not called before the freeze either: another \`constructor\` on that prototype ends what V8
      // assumes about patterns, for the whole thread, and \`split\` with a pattern is slower from then on, the host's too.
      if (exec !== undefined && regExpProto.exec !== exec) patternsLeft = false;
    },
    argumentList: argumentList,
    checkEntries: checkEntries,
    // The second total, and a list of names that goes into it
    hand: hand,
    nameList: nameList,
    // What was added to such a list, what a method of the host made of one of its own, and each
    // item an iterator of another realm yields
    charge: charge,
    makes: makes,
    anotherItem: anotherItem,
    mostSlots: limited ? Math.floor(memoryLimit / BYTES) : MAX_SAFE_INTEGER
  };
})
`.trim();

/**
 * Source of an expression that sets up the accounting of a realm (see {@link REALM_ACCOUNTING_SOURCE}).
 *
 * @param memoryLimit The execution's memory limit in bytes, 0 for none
 * @param setConstructor Whether `constructor` of an array names the stand-in for `Array`
 */
export function realmArrayAccountingSource(memoryLimit: number, setConstructor = false): string {
  const given = [
    numericLiteral('memoryLimit', memoryLimit),
    numericLiteral('handedOverLimit', handedOverLimit(memoryLimit)),
    booleanLiteral('setConstructor', setConstructor),
  ];
  return `${REALM_ACCOUNTING_SOURCE}(${given.join(', ')});`;
}
