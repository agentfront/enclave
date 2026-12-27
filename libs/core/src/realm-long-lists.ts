/**
 * Lists that state a length, in a script's realm
 *
 * The methods of an array go through their receiver by its `length`. For a list whose slots are there that takes about
 * as long as making them did, and the engine does it. A list can also state a length without having the slots, and so
 * can any object with a `length`. The methods here go through those themselves, by the steps of the language
 * specification, with a deadline check on the way.
 *
 * The length of a receiver is read once. The engine is given a receiver only where reading it again runs no code
 * and gives the same: a text, an array, an object that holds its length as a value; none of them a proxy.
 *
 * Other built-ins are given such a list: languages (`toLocaleString`, `Intl`), what a typed array is made from, the
 * pieces of `String.raw`, the arguments of `Reflect.apply`, the groups that an `exec` of the script's own found. They get one that was
 * read here instead (`listed`), which nothing of the script can reach while the engine goes through it.
 *
 * An iterator states nothing, and its steps can be the engine's own. Where the script runs without a watchdog, the
 * built-ins that go through an iterator are given one that makes the check at each step (`stepping`), and so is what the
 * script spreads (see ./deadline-guard).
 *
 * And a few built-ins take the product of two sizes for one call: `lastIndexOf` with a long text, `Object.assign` with
 * many large sources, a search or a sort among long texts. Large ones of these are done in steps, or get a compare
 * function. What normalizes a text takes no run of more than `MOST_MARKS` combining marks, and `Intl.ListFormat` no list
 * of more than `MOST_LISTED` characters.
 *
 * @packageDocumentation
 */

import { IS_CONSTRUCTOR_SOURCE, REALM_FROM_ASYNC_SOURCE } from './realm-from-async';

/** No stack has room for so many arguments */
const MOST_ARGUMENTS = 10_000_000;

/** Up to this many slots a list is the engine's, whatever is in them: it is through them in some milliseconds */
export const FEW_SLOTS = 1_000_000;

/** From this many items on a call that goes through a list takes long enough to look at the clock each time */
const LONG_LIST = 1_000;

/** Up to this many items `Promise.all` and `allSettled` are the engine's: less than a millisecond of what they do can be in vain */
const SHORT_LIST = 1_000;

/**
 * The most combining marks in a row that `normalize`, `localeCompare` and `Intl.Collator` take. (Unicode's Stream-Safe
 * Text Format has 30.) A run of 500 is sorted in about 0.1 ms, and a text of 500,000 characters that is made of such runs
 * is normalized in less than a second. The time grows with the square of the length of a run.
 *
 * A longer run covers an index that is a multiple of this number. So only the characters there are looked at, and where
 * one is a mark, the marks on both sides of it: about 10 ms for the text above, and next to nothing for one without marks.
 */
export const MOST_MARKS = 500;

/**
 * The most characters in the texts of a list that `Intl.ListFormat` takes: some 40 ms. The 500 million a text can have take
 * seconds, and a list that holds one text many times gets there with next to no memory.
 */
export const MOST_LISTED = 10_000_000;

/** Name of the function a realm without a watchdog has for what a script spreads */
export const REALM_STEPS_FN = '__safe_steps';

/**
 * Source of a function evaluated in a realm before the accounting (./realm-memory), which then works with these methods:
 * `(tick, isProxy, unwatched)`, with the deadline check, `util.types.isProxy` and whether the script runs without a
 * watchdog. The second is a function of the host: it is called here only, and nothing it throws goes further. It returns a function that does the same for what calls a
 * function with a list of arguments, to be called after the other scripts of the runtime.
 */
export const REALM_LONG_LISTS_SOURCE = `(function (tick, isProxy, unwatched) {
  'use strict';
  var FEW = ${FEW_SLOTS};
  var MOST = 9007199254740991;
  // (Every name that a function in here uses later is taken now: a script can delete or replace it)
  var realmReflect = Reflect;
  var apply = Reflect.apply;
  var construct = Reflect.construct;
  var define = Reflect.defineProperty;
  var describe = Reflect.getOwnPropertyDescriptor;
  var prototypeOf = Reflect.getPrototypeOf;
  var isArray = Array.isArray;
  var random = Math.random;
  var ArrayCtor = Array;
  var listFrom = Array.from;
  var ObjectCtor = Object;
  var ProxyCtor = Proxy;
  var RangeErrorCtor = RangeError;
  var TypeErrorCtor = TypeError;
  var textProto = String.prototype;
  var functionProto = Function.prototype;
  var concatText = textProto.concat;
  var hasOwn = Object.prototype.hasOwnProperty;
  var ownKeys = Reflect.ownKeys;
  var arrayProto = Array.prototype;
  var bytesProto = prototypeOf(Uint8Array.prototype);
  var bytesLength = describe(bytesProto, 'length').get;
  var iteratorSymbol = Symbol.iterator;
  var speciesSymbol = Symbol.species;
  var spreadSymbol = Symbol.isConcatSpreadable;
  // The engine's own, by name
  var engine = Object.create(null);

  function step(index) {
    if (index % 256 === 0) tick(true);
  }

  // How many characters the engine compares without a check: about a tenth of a second, and some milliseconds
  var MANY_CHARACTERS = 1000000000;
  var SOME_CHARACTERS = 10000000;
  /** A step of a search for an item: comparing two long texts takes its time */
  function searchStep(index, item) {
    if (typeof item === 'string' && item.length > 100000) tick(true);
    else step(index);
  }

  function isObject(value) {
    return (typeof value === 'object' && value !== null) || typeof value === 'function';
  }
  function isBehindProxy(value) {
    try { return isProxy(value); } catch (e) { return true; }
  }

  /** Whether the slots of an array are there: looked at in places nobody can tell beforehand */
  function isFilled(list, length) {
    for (var i = 0; i < 64; i++) {
      if (!apply(hasOwn, list, [(random() * length) >>> 0])) return false;
    }
    return true;
  }

  /** Whether the engine can go through a value: in a time that its size in memory answers for, and reading its length again */
  function isForEngine(value) {
    // (Of nothing there is no length: the engine throws)
    if (value === null || value === undefined) return true;
    if (typeof value === 'string') return value.length <= FEW;
    if (!isObject(value) || isBehindProxy(value)) return false;
    if (isArray(value)) {
      // (What the engine does with that many items can take long: the check after it looks at the clock)
      if (value.length > ${LONG_LIST}) tick(true);
      return value.length <= FEW || isFilled(value, value.length);
    }
    var held = describe(value, 'length');
    return held !== undefined && typeof held.value === 'number' && !(held.value > FEW);
  }

  // The conversions of the language

  function toInteger(value) {
    var number = +value;
    if (number !== number) return 0;
    if (number === Infinity || number === -Infinity) return number;
    // (And no negative zero)
    return number - (number % 1) + 0;
  }
  function lengthOf(object) {
    var length = toInteger(object.length);
    return length <= 0 ? 0 : length > MOST ? MOST : length;
  }
  /** A place counted from the start, or from the end where it is negative */
  function placeOf(value, length, missing) {
    if (value === undefined) return missing;
    var place = toInteger(value);
    if (place < 0) return length + place > 0 ? length + place : 0;
    return place < length ? place : length;
  }
  function toText(value) {
    return apply(concatText, '', [value]);
  }

  // The iterators of the engine that end by themselves: with the slots of a list, the characters of a text, the entries
  var ownSteps = [arrayProto, textProto, Map.prototype, Set.prototype].map(function (proto) {
    var iterate = proto[iteratorSymbol];
    var steps = prototypeOf(apply(iterate, proto === arrayProto || proto === textProto ? [] : new proto.constructor(), []));
    return { proto: proto, iterate: iterate, steps: steps, next: steps.next };
  });
  function endsByItself(source) {
    var isText = typeof source === 'string';
    if (!isText && (isBehindProxy(source) || apply(hasOwn, source, [iteratorSymbol]))) return false;
    var proto = isText ? textProto : prototypeOf(source);
    for (var i = 0; i < 4; i++) {
      var own = ownSteps[i];
      if (own.proto !== proto) continue;
      if (i === 0 && (!isArray(source) || (source.length > FEW && !isFilled(source, source.length)))) return false;
      // (One without a value is an accessor, and none of the engine)
      var iterate = describe(proto, iteratorSymbol);
      var next = describe(own.steps, 'next');
      return iterate !== undefined && iterate.value === own.iterate && next !== undefined && next.value === own.next;
    }
    return false;
  }
  /** An iterator with a check at each step */
  function checkedSteps(iterator) {
    if (!isObject(iterator)) return iterator;
    // (Read when the engine reads them)
    return {
      __proto__: null,
      get next() {
        var next = iterator.next;
        return typeof next !== 'function' ? next : function () {
          tick();
          return apply(next, iterator, arguments);
        };
      },
      get return() {
        var close = iterator.return;
        return typeof close !== 'function' ? close : function () { return apply(close, iterator, arguments); };
      }
    };
  }
  function iterating(source, iterate) {
    return typeof iterate !== 'function' ? iterate : function () {
      var iterator = apply(iterate, source, []);
      return unwatched ? checkedSteps(iterator) : iterator;
    };
  }
  function iterableWith(source, iterate) {
    return { __proto__: null, [iteratorSymbol]: iterating(source, iterate) };
  }
  /**
   * What the engine is given to iterate: the source, or something that has its iterator with such steps, and that reads it
   * when the engine does: what fails there is the answer of a promise for some. \`isLater\`: code of the script can run
   * before that, and make another source of it.
   */
  function stepping(source, isLater) {
    if (!unwatched || source === null || source === undefined) return source;
    var canBePlain = isObject(source) || typeof source === 'string';
    if (canBePlain ? isLater !== true && endsByItself(source) : typeof source[iteratorSymbol] !== 'function') return source;
    return { __proto__: null, get [iteratorSymbol]() { return iterating(source, source[iteratorSymbol]); } };
  }

  /** The texts of a list, for the engine to make one of them */
  function fewTexts(source) {
    if (source === null || source === undefined) return source;
    var iterate = source[iteratorSymbol];
    if (typeof iterate !== 'function') return source;
    var texts = [];
    var length = 0;
    for (var item of iterableWith(source, iterate)) {
      put(texts, texts.length, item);
      // (The engine refuses it)
      if (typeof item !== 'string') break;
      length += item.length;
      if (length > ${MOST_LISTED}) {
        throw new RangeErrorCtor('A list with more than ${MOST_LISTED} characters cannot be formatted by language');
      }
    }
    return texts;
  }

  function put(object, key, value) {
    if (!define(object, key, { __proto__: null, value: value, writable: true, enumerable: true, configurable: true })) {
      throw new TypeErrorCtor('Cannot add property ' + key + ', object is not extensible');
    }
  }
  function listOf(length) {
    if (length > 4294967295) throw new RangeErrorCtor('Invalid array length');
    return new ArrayCtor(length);
  }
  /** What a method makes its result with: the class of an array says it */
  function resultFor(object, length) {
    if (!isArray(object)) return listOf(length);
    var Kind = object.constructor;
    if (isObject(Kind)) {
      Kind = Kind[speciesSymbol];
      if (Kind === null) Kind = undefined;
    }
    return Kind === undefined ? listOf(length) : new Kind(length);
  }
  ${IS_CONSTRUCTOR_SOURCE}
  /** Throws what the engine throws for a callback that is none */
  function needsFunction(name, value) {
    if (typeof value !== 'function') apply(engine[name], [], [value]);
  }
  function tooLong() {
    return new TypeErrorCtor('The length of the result is larger than 2^53 - 1');
  }

  /** The lists that are being joined: one that holds itself is an empty text there */
  var joining = [];
  function joined(object, length, between, write) {
    for (var i = 0; i < joining.length; i++) if (joining[i] === object) return '';
    joining[joining.length] = object;
    try {
      var text = '';
      var piece = '';
      for (var k = 0; k < length; k++) {
        step(k);
        if (k > 0) piece += between;
        var item = object[k];
        if (item !== undefined && item !== null) piece += write(item);
        // (In pieces: a text that is added to keeps all it was made of)
        if (k % 4096 === 4095) {
          text = apply(engine.join, [text, piece], ['']);
          piece = '';
        }
      }
      return text + piece;
    } finally {
      joining.length--;
    }
  }

  function flatten(target, source, length, start, depth, callback, self) {
    for (var k = 0; k < length; k++) {
      step(k);
      if (!(k in source)) continue;
      var item = source[k];
      if (callback !== undefined) item = apply(callback, self, [item, k, source]);
      if (depth > 0 && isArray(item)) {
        start = flatten(target, item, lengthOf(item), start, depth - 1);
      } else {
        if (start >= MOST) throw tooLong();
        put(target, start++, item);
      }
    }
    return start;
  }

  var walks = {
    forEach: function (callback, self) {
      var object = ObjectCtor(this);
      var length = lengthOf(object);
      needsFunction('forEach', callback);
      for (var k = 0; k < length; k++) {
        step(k);
        if (k in object) apply(callback, self, [object[k], k, object]);
      }
    },
    map: function (callback, self) {
      var object = ObjectCtor(this);
      var length = lengthOf(object);
      needsFunction('map', callback);
      var made = resultFor(object, length);
      for (var k = 0; k < length; k++) {
        step(k);
        if (k in object) put(made, k, apply(callback, self, [object[k], k, object]));
      }
      return made;
    },
    filter: function (callback, self) {
      var object = ObjectCtor(this);
      var length = lengthOf(object);
      needsFunction('filter', callback);
      var made = resultFor(object, 0);
      var to = 0;
      for (var k = 0; k < length; k++) {
        step(k);
        if (!(k in object)) continue;
        var item = object[k];
        if (apply(callback, self, [item, k, object])) put(made, to++, item);
      }
      return made;
    },
    some: function (callback, self) {
      var object = ObjectCtor(this);
      var length = lengthOf(object);
      needsFunction('some', callback);
      for (var k = 0; k < length; k++) {
        step(k);
        if (k in object && apply(callback, self, [object[k], k, object])) return true;
      }
      return false;
    },
    every: function (callback, self) {
      var object = ObjectCtor(this);
      var length = lengthOf(object);
      needsFunction('every', callback);
      for (var k = 0; k < length; k++) {
        step(k);
        if (k in object && !apply(callback, self, [object[k], k, object])) return false;
      }
      return true;
    },
    reduce: function (callback, first) {
      var object = ObjectCtor(this);
      var length = lengthOf(object);
      needsFunction('reduce', callback);
      var k = 0;
      var result = first;
      if (arguments.length < 2) {
        for (; k < length && !(k in object); k++) step(k);
        if (k >= length) throw new TypeErrorCtor('Reduce of empty array with no initial value');
        result = object[k++];
      }
      for (; k < length; k++) {
        step(k);
        if (k in object) result = callback(result, object[k], k, object);
      }
      return result;
    },
    reduceRight: function (callback, first) {
      var object = ObjectCtor(this);
      var k = lengthOf(object) - 1;
      needsFunction('reduceRight', callback);
      var result = first;
      if (arguments.length < 2) {
        for (; k >= 0 && !(k in object); k--) step(k);
        if (k < 0) throw new TypeErrorCtor('Reduce of empty array with no initial value');
        result = object[k--];
      }
      for (; k >= 0; k--) {
        step(k);
        if (k in object) result = callback(result, object[k], k, object);
      }
      return result;
    },
    indexOf: function (item, from) {
      var object = ObjectCtor(this);
      var length = lengthOf(object);
      if (length === 0) return -1;
      for (var k = placeOf(from, length, 0); k < length; k++) {
        searchStep(k, item);
        if (k in object && object[k] === item) return k;
      }
      return -1;
    },
    lastIndexOf: function (item, from) {
      var object = ObjectCtor(this);
      var length = lengthOf(object);
      if (length === 0) return -1;
      var place = arguments.length > 1 ? toInteger(from) : length - 1;
      for (var k = place < 0 ? length + place : place < length ? place : length - 1; k >= 0; k--) {
        searchStep(k, item);
        if (k in object && object[k] === item) return k;
      }
      return -1;
    },
    includes: function (item, from) {
      var object = ObjectCtor(this);
      var length = lengthOf(object);
      if (length === 0) return false;
      for (var k = placeOf(from, length, 0); k < length; k++) {
        searchStep(k, item);
        var held = object[k];
        if (held === item || (held !== held && item !== item)) return true;
      }
      return false;
    },
    join: function (separator) {
      var object = ObjectCtor(this);
      var length = lengthOf(object);
      return joined(object, length, separator === undefined ? ',' : toText(separator), toText);
    },
    toLocaleString: function (locales, options) {
      var object = ObjectCtor(this);
      return joined(object, lengthOf(object), ',', function (item) { return toText(item.toLocaleString(locales, options)); });
    },
    reverse: function () {
      var object = ObjectCtor(this);
      var length = lengthOf(object);
      var middle = (length - (length % 2)) / 2;
      for (var lower = 0; lower < middle; lower++) {
        step(lower);
        var upper = length - lower - 1;
        var hasLower = lower in object;
        var low = hasLower ? object[lower] : undefined;
        var hasUpper = upper in object;
        var high = hasUpper ? object[upper] : undefined;
        if (hasUpper) object[lower] = high;
        else if (hasLower) delete object[lower];
        if (hasLower) object[upper] = low;
        else if (hasUpper) delete object[upper];
      }
      return object;
    },
    fill: function (value, start, end) {
      var object = ObjectCtor(this);
      var length = lengthOf(object);
      var k = placeOf(start, length, 0);
      var last = placeOf(end, length, length);
      for (; k < last; k++) {
        step(k);
        object[k] = value;
      }
      return object;
    },
    copyWithin: function (target, start, end) {
      var object = ObjectCtor(this);
      var length = lengthOf(object);
      var to = placeOf(target, length, 0);
      var from = placeOf(start, length, 0);
      var last = placeOf(end, length, length);
      var count = last - from < length - to ? last - from : length - to;
      var by = 1;
      if (from < to && to < from + count) {
        by = -1;
        from += count - 1;
        to += count - 1;
      }
      for (; count > 0; count--, from += by, to += by) {
        step(count);
        if (from in object) object[to] = object[from];
        else delete object[to];
      }
      return object;
    },
    slice: function (start, end) {
      var object = ObjectCtor(this);
      var length = lengthOf(object);
      var k = placeOf(start, length, 0);
      var last = placeOf(end, length, length);
      var made = resultFor(object, last > k ? last - k : 0);
      var to = 0;
      for (; k < last; k++, to++) {
        step(k);
        if (k in object) put(made, to, object[k]);
      }
      made.length = to;
      return made;
    },
    splice: function (start, skip) {
      var object = ObjectCtor(this);
      var length = lengthOf(object);
      var from = placeOf(start, length, 0);
      var added = arguments.length > 2 ? arguments.length - 2 : 0;
      var gone = arguments.length === 0 ? 0 : length - from;
      if (arguments.length > 1) {
        var count = toInteger(skip);
        gone = count < 0 ? 0 : count < gone ? count : gone;
      }
      if (length + added - gone > MOST) throw tooLong();
      var made = resultFor(object, gone);
      var k;
      for (k = 0; k < gone; k++) {
        step(k);
        if (from + k in object) put(made, k, object[from + k]);
      }
      made.length = gone;
      if (added < gone) {
        for (k = from; k < length - gone; k++) {
          step(k);
          if (k + gone in object) object[k + added] = object[k + gone];
          else delete object[k + added];
        }
        for (k = length; k > length - gone + added; k--) {
          step(k);
          delete object[k - 1];
        }
      } else if (added > gone) {
        for (k = length - gone; k > from; k--) {
          step(k);
          if (k + gone - 1 in object) object[k + added - 1] = object[k + gone - 1];
          else delete object[k + added - 1];
        }
      }
      for (k = 0; k < added; k++) object[from + k] = arguments[k + 2];
      object.length = length - gone + added;
      return made;
    },
    shift: function () {
      var object = ObjectCtor(this);
      var length = lengthOf(object);
      if (length === 0) {
        object.length = 0;
        return undefined;
      }
      var first = object[0];
      for (var k = 1; k < length; k++) {
        step(k);
        if (k in object) object[k - 1] = object[k];
        else delete object[k - 1];
      }
      delete object[length - 1];
      object.length = length - 1;
      return first;
    },
    unshift: function () {
      var object = ObjectCtor(this);
      var length = lengthOf(object);
      var added = arguments.length;
      if (added > 0) {
        if (length + added > MOST) throw tooLong();
        for (var k = length; k > 0; k--) {
          step(k);
          if (k - 1 in object) object[k + added - 1] = object[k - 1];
          else delete object[k + added - 1];
        }
        for (var i = 0; i < added; i++) object[i] = arguments[i];
      }
      object.length = length + added;
      return length + added;
    },
    sort: function (compare) {
      if (compare !== undefined) needsFunction('sort', compare);
      var object = ObjectCtor(this);
      var length = lengthOf(object);
      // (As the engine does it)
      if (length < 2) return object;
      var items = [];
      var k;
      for (k = 0; k < length; k++) {
        step(k);
        if (k in object) put(items, items.length, object[k]);
      }
      apply(engine.sort, items, [compare === undefined && isLongSort(items) ? byText : compare]);
      for (k = 0; k < items.length; k++) object[k] = items[k];
      for (; k < length; k++) {
        step(k);
        delete object[k];
      }
      return object;
    },
    flat: function (depth) {
      var object = ObjectCtor(this);
      var length = lengthOf(object);
      var levels = depth === undefined ? 1 : toInteger(depth);
      var made = resultFor(object, 0);
      flatten(made, object, length, 0, levels);
      return made;
    },
    flatMap: function (callback, self) {
      var object = ObjectCtor(this);
      var length = lengthOf(object);
      needsFunction('flatMap', callback);
      var made = resultFor(object, 0);
      flatten(made, object, length, 0, 1, callback, self);
      return made;
    },
    concat: function () {
      var object = ObjectCtor(this);
      var made = resultFor(object, 0);
      var to = 0;
      for (var i = -1; i < arguments.length; i++) {
        var item = i < 0 ? object : arguments[i];
        var spreads = false;
        if (isObject(item)) {
          spreads = item[spreadSymbol];
          spreads = spreads === undefined ? isArray(item) : !!spreads;
        }
        var length = spreads ? lengthOf(item) : 1;
        if (to + length > MOST) throw tooLong();
        if (!spreads) put(made, to, item);
        else {
          for (var k = 0; k < length; k++) {
            step(k);
            if (k in item) put(made, to + k, item[k]);
          }
        }
        to += length;
      }
      made.length = to;
      return made;
    },
    toReversed: function () {
      var object = ObjectCtor(this);
      var length = lengthOf(object);
      var made = listOf(length);
      for (var k = 0; k < length; k++) {
        step(k);
        put(made, k, object[length - k - 1]);
      }
      return made;
    },
    toSorted: function (compare) {
      if (compare !== undefined) needsFunction('toSorted', compare);
      var object = ObjectCtor(this);
      var length = lengthOf(object);
      var made = listOf(length);
      for (var k = 0; k < length; k++) {
        step(k);
        put(made, k, object[k]);
      }
      return apply(engine.sort, made, [compare === undefined && isLongSort(made) ? byText : compare]);
    },
    toSpliced: function (start, skip) {
      var object = ObjectCtor(this);
      var length = lengthOf(object);
      var from = placeOf(start, length, 0);
      var added = arguments.length > 2 ? arguments.length - 2 : 0;
      var gone = arguments.length === 0 ? 0 : length - from;
      if (arguments.length > 1) {
        var count = toInteger(skip);
        gone = count < 0 ? 0 : count < gone ? count : gone;
      }
      if (length + added - gone > MOST) throw tooLong();
      var made = listOf(length + added - gone);
      var k;
      for (k = 0; k < from; k++) {
        step(k);
        put(made, k, object[k]);
      }
      for (var i = 0; i < added; i++) put(made, k++, arguments[i + 2]);
      for (; k < length + added - gone; k++) {
        step(k);
        put(made, k, object[k + gone - added]);
      }
      return made;
    },
    with: function (index, value) {
      var object = ObjectCtor(this);
      var length = lengthOf(object);
      var place = toInteger(index);
      if (place < 0) place += length;
      if (!(place >= 0 && place < length)) throw new RangeErrorCtor('Invalid index : ' + place);
      var made = listOf(length);
      for (var k = 0; k < length; k++) {
        step(k);
        put(made, k, k === place ? value : object[k]);
      }
      return made;
    }
  };
  ['find', 'findIndex', 'findLast', 'findLastIndex'].forEach(function (name) {
    var last = name.length > 9 || name === 'findLast';
    var index = name === 'findIndex' || name === 'findLastIndex';
    walks[name] = function (callback, self) {
      var object = ObjectCtor(this);
      var length = lengthOf(object);
      needsFunction(name, callback);
      for (var k = last ? length - 1 : 0; last ? k >= 0 : k < length; last ? k-- : k++) {
        step(k);
        var item = object[k];
        if (apply(callback, self, [item, k, object])) return index ? k : item;
      }
      return index ? -1 : undefined;
    };
  });

  function replace(holder, name, make) {
    var original = holder[name];
    if (typeof original !== 'function') return;
    var replacement = make(original);
    define(replacement, 'length', { __proto__: null, value: original.length, configurable: true });
    define(holder, name, { __proto__: null, value: replacement, writable: true, enumerable: false, configurable: true });
  }

  /** Whether no code runs before the length of a list that concat is given is read */
  function isPlainList(value) {
    return isArray(value) && !isBehindProxy(value) && value.length <= FEW && prototypeOf(value) === arrayProto
      && !(spreadSymbol in value) && !apply(hasOwn, value, ['constructor']);
  }

  /** What flatMap of the engine adds for an item that is a list: a list of its own, with the lists in it up to a depth */
  function flattened(depth) {
    var below;
    return function (item, at) {
      step(at);
      if (!isArray(item)) return item;
      if (!isPlainList(item)) {
        var copy = [];
        flatten(copy, item, lengthOf(item), 0, depth - 1);
        return copy;
      }
      if (item.length > ${LONG_LIST}) tick(true);
      if (depth === 1) return apply(engine.slice, item, []);
      if (below === undefined) below = flattened(depth - 1);
      return apply(engine.flatMap, item, [below]);
    };
  }

  Object.keys(walks).forEach(function (name) {
    var walk = walks[name];
    engine[name] = arrayProto[name];
    replace(arrayProto, name, function (original) {
      // One list can have a getter that changes another. So each is copied in its turn, before the next one is looked at,
      // and the engine gets the copies
      if (name === 'concat') {
        return { concat() {
          if (this === null || this === undefined) return apply(original, this, arguments);
          if (!isPlainList(this)) return apply(walk, this, arguments);
          var first = this;
          var given = [];
          for (var i = 0; i < arguments.length; i++) {
            var item = arguments[i];
            if (isObject(item)) {
              if (first === this) first = apply(engine.slice, this, []);
              if (!isPlainList(item)) return apply(walk, apply(original, first, given), apply(engine.slice, arguments, [i]));
              item = apply(engine.slice, item, []);
            }
            put(given, i, item);
          }
          return apply(original, first, given);
        } }.concat;
      }
      // What a list holds can be a long list, and so can what a callback answers with
      if (name === 'flat') {
        return { flat(depth) {
          if (this === null || this === undefined) return apply(original, this, arguments);
          var isPlain = (depth === undefined || (typeof depth === 'number' && depth >= 1)) && isPlainList(this);
          return isPlain ? apply(engine.flatMap, this, [flattened(depth === undefined ? 1 : toInteger(depth))]) : apply(walk, this, arguments);
        } }.flat;
      }
      if (name === 'flatMap') {
        return { flatMap(callback, self) {
          if (this === null || this === undefined) return apply(original, this, arguments);
          if (typeof callback !== 'function' || !isPlainList(this)) return apply(walk, this, arguments);
          var one = flattened(1);
          return apply(engine.flatMap, this, [function (item, at, list) { return one(apply(callback, self, [item, at, list]), at); }]);
        } }.flatMap;
      }
      if (name === 'indexOf' || name === 'lastIndexOf' || name === 'includes') {
        return { [name](item) {
          var isShort = isForEngine(this) && !(typeof item === 'string' && isArray(this) && this.length * item.length > MANY_CHARACTERS);
          return isShort ? apply(original, this, arguments) : apply(walk, this, arguments);
        } }[name];
      }
      if (name === 'sort' || name === 'toSorted') {
        return { [name](compare) {
          if (!isForEngine(this)) return apply(walk, this, arguments);
          return apply(original, this, compare === undefined && isLongSort(this) ? [byText] : arguments);
        } }[name];
      }
      return { [name]() {
        return isForEngine(this) ? apply(original, this, arguments) : apply(walk, this, arguments);
      } }[name];
    });
  });

  /** Whether a sort takes long enough to need checks: the engine makes them where it calls a function */
  function isLongSort(list) {
    if (!isArray(list)) return false;
    var length = list.length;
    if (length > FEW) return true;
    var characters = 0;
    for (var k = 0; k < length; k++) {
      step(k);
      // (Without a call of a getter, which can make the list another one: the sort reads each item once)
      var held = describe(list, k);
      if (held === undefined) continue;
      if (!('value' in held)) return true;
      if (typeof held.value === 'string') characters += held.value.length;
    }
    return characters > MANY_CHARACTERS;
  }
  /** The order of the engine where it is given none */
  function byText(a, b) {
    tick(true);
    if (typeof a !== 'string') a = toText(a);
    if (typeof b !== 'string') b = toText(b);
    return a < b ? -1 : b < a ? 1 : 0;
  }

  // The engine compares the text at each place, from the last one on
  var piece = String.prototype.slice;
  replace(String.prototype, 'lastIndexOf', function (original) {
    return { lastIndexOf(wanted, from) {
      if (typeof this === 'string' && typeof wanted === 'string' && this.length * wanted.length <= SOME_CHARACTERS) {
        return apply(original, this, arguments);
      }
      if (this === null || this === undefined) return apply(original, this, arguments);
      var text = toText(this);
      wanted = toText(wanted);
      from = +from;
      var last = text.length - wanted.length;
      if (from === from) last = from < 0 ? (last < 0 ? last : 0) : from < last ? toInteger(from) : last;
      var places = toInteger(SOME_CHARACTERS / (wanted.length + 1)) + 1;
      for (; last >= 0; last -= places) {
        tick(true);
        var first = last < places ? 0 : last - places + 1;
        var found = apply(original, apply(piece, text, [first, last + wanted.length]), [wanted]);
        if (found >= 0) return first + found;
      }
      return -1;
    } }.lastIndexOf;
  });

  replace(Object, 'assign', function (original) {
    return { assign(target) {
      if (arguments.length < 3) return apply(original, this, arguments);
      target = ObjectCtor(apply(original, this, [target]));
      for (var i = 1; i < arguments.length; i++) {
        tick(true);
        apply(original, this, [target, arguments[i]]);
      }
      return target;
    } }.assign;
  });

  // An array is iterated, and the engine looks at the time there. Anything else can state a length
  replace(Array, 'from', function (original) {
    return { from(source, map, self) {
      if (!isObject(source)) return apply(original, this, [stepping(source), map, self]);
      if (isArray(source) && !isBehindProxy(source) && stepping(source) === source) return apply(original, this, arguments);
      if (map !== undefined && typeof map !== 'function') return apply(original, this, [[], map]);
      var iterate = source[iteratorSymbol];
      if (iterate !== undefined && iterate !== null) {
        return apply(original, this, [iterableWith(source, iterate), map, self]);
      }
      var length = lengthOf(source);
      var made = isConstructor(this) ? new this(length) : listOf(length);
      for (var k = 0; k < length; k++) {
        step(k);
        var item = source[k];
        put(made, k, map === undefined ? item : apply(map, self, [item, k]));
      }
      made.length = length;
      return made;
    } }.from;
  });

  /** A list of the script's as one of its own, which the engine can have: its length is read once, and each item at its step */
  function listed(source, check) {
    if (!isObject(source)) return source;
    var length = lengthOf(source);
    if (check !== undefined) check(length);
    if (length <= FEW) {
      return apply(listFrom, ArrayCtor, [{ __proto__: null, length: length }, function (item, k) {
        step(k);
        return source[k];
      }]);
    }
    var list = [];
    for (var k = 0; k < length; k++) {
      step(k);
      put(list, k, source[k]);
    }
    return list;
  }
  /** The same list, read by the engine in its own order, with a check at each slot */
  function slots(source) {
    if (!isObject(source)) return source;
    var k = 0;
    return new ProxyCtor({ __proto__: null }, {
      __proto__: null,
      get: function (target, key) {
        if (typeof key !== 'string') return undefined;
        step(k++);
        return source[key];
      },
      has: function (target, key) {
        step(k++);
        return key in source;
      }
    });
  }
  /** Replaces a function that is given a list at one place of its arguments */
  function takesList(holder, name, place, read) {
    replace(holder, name, function (original) {
      return { [name]() { return apply(original, this, withList(arguments, place, read)); } }[name];
    });
  }
  // The same for what calls something with the list. The engine refuses what cannot be called before it reads the list
  function callsWithList(holder, name, place, read, canCall) {
    replace(holder, name, function (original) {
      return { [name]() {
        return apply(original, this, canCall(this, arguments) ? withList(arguments, place, read) : arguments);
      } }[name];
    });
  }
  /** Arguments with another list at one place; the same ones where the engine can have what is there */
  function withList(given, place, read, isLater) {
    if (!isObject(given[place]) && read !== stepping && read !== fewTexts) return given;
    var source = read(given[place], isLater);
    if (source === given[place]) return given;
    var list = [];
    for (var i = 0; i < given.length; i++) put(list, i, i === place ? source : given[i]);
    return list;
  }
  /** Puts a function in the place of a constructor that reads its first argument as a list */
  function constructsFromList(holder, name, read) {
    var Ctor = holder[name];
    var standIn = new ProxyCtor(Ctor, {
      __proto__: null,
      // (Before the list the engine reads the \`prototype\` of a class, and the message and the options of an error)
      construct: function (target, given, newTarget) {
        return construct(target, withList(given, 0, read, newTarget !== standIn || given.length > 1), newTarget);
      },
      apply: function (target, self, given) { return apply(target, self, withList(given, 0, read, given.length > 1)); }
    });
    define(holder, name, { __proto__: null, value: standIn, writable: true, enumerable: false, configurable: true });
    define(Ctor.prototype, 'constructor', { __proto__: null, value: standIn, writable: true, enumerable: false, configurable: true });
  }
  function namesOf(holder) { return holder === undefined ? [] : ownKeys(holder); }

  // Languages. (One that is an Intl.Locale is no list)
  var localeText = typeof Intl === 'object' ? Intl.Locale.prototype.toString : undefined;
  function languages(given) {
    if (localeText !== undefined && isObject(given)) {
      try {
        apply(localeText, given, []);
        return given;
      } catch (e) { /* a list */ }
    }
    return slots(given);
  }
  var temporal = typeof Temporal === 'object' ? Temporal : undefined;
  [Number, BigInt, Date, String].concat(namesOf(temporal).map(function (name) { return temporal[name]; })).forEach(function (Kind) {
    if (typeof Kind !== 'function') return;
    namesOf(Kind.prototype).forEach(function (name) {
      if (typeof name !== 'string') return;
      if (name.slice(0, 8) === 'toLocale') takesList(Kind.prototype, name, 0, languages);
    });
  });
  if (typeof Intl === 'object') {
    takesList(Intl, 'getCanonicalLocales', 0, languages);
    namesOf(Intl).forEach(function (name) {
      var Kind = Intl[name];
      if (typeof Kind !== 'function' || !apply(hasOwn, Kind, ['supportedLocalesOf'])) return;
      takesList(Kind, 'supportedLocalesOf', 0, languages);
      constructsFromList(Intl, name, languages);
    });
  }

  // What sorts the combining marks of a text
  // (In this mode an index between the two halves of a character is the start of that character)
  var marksAround = /(?<=(\\p{M}{0,${MOST_MARKS + 1}}))\\p{M}{0,${MOST_MARKS + 1}}/uy;
  var tooMany = /^\\p{M}{${MOST_MARKS + 1}}/u;
  var FIRST_MARK = 0x300;
  var findIn = RegExp.prototype.exec;
  var codeAt = String.prototype.charCodeAt;
  function hasLongRun(text) {
    for (var at = ${MOST_MARKS}, k = 1; at < text.length; at += ${MOST_MARKS}, k++) {
      step(k);
      if (apply(codeAt, text, [at]) < FIRST_MARK) continue;
      marksAround.lastIndex = at;
      var found = apply(findIn, marksAround, [text]);
      // (Some marks have two characters)
      if (found[0].length + found[1].length > ${MOST_MARKS} && apply(findIn, tooMany, [found[1] + found[0]]) !== null) return true;
    }
    return false;
  }
  /** A value as a text that the engine can normalize */
  function normalizable(value) {
    var text = typeof value === 'string' ? value : toText(value);
    if (hasLongRun(text)) {
      throw new RangeErrorCtor('A text with more than ${MOST_MARKS} combining marks in a row cannot be normalized or compared by language');
    }
    return text;
  }
  replace(String.prototype, 'normalize', function (original) {
    return { normalize() {
      return apply(original, this === null || this === undefined ? this : normalizable(this), arguments);
    } }.normalize;
  });
  replace(String.prototype, 'localeCompare', function (original) {
    return { localeCompare(other, locales, options) {
      if (this === null || this === undefined) return apply(original, this, arguments);
      return apply(original, normalizable(this), [normalizable(other), languages(locales), options]);
    } }.localeCompare;
  });
  if (typeof Intl === 'object') {
    var collatorProto = Intl.Collator.prototype;
    var comparing = describe(collatorProto, 'compare');
    var comparers = new WeakMap();
    var comparerOf = comparers.get;
    var keepComparer = comparers.set;
    var ofCollator = comparing.get;
    comparing.get = describe({ get compare() {
      var own = apply(ofCollator, this, []);
      var comparer = apply(comparerOf, comparers, [own]);
      if (comparer === undefined) {
        comparer = [function (a, b) { return apply(own, undefined, [normalizable(a), normalizable(b)]); }][0];
        apply(keepComparer, comparers, [own, comparer]);
      }
      return comparer;
    } }, 'compare').get;
    define(collatorProto, 'compare', comparing);
  }

  // What a typed array is made from: the engine has a plain array of the script's, a typed array and a buffer
  var Bytes = prototypeOf(Uint8Array);
  var isView = ArrayBuffer.isView;
  var arrayItems = arrayProto[iteratorSymbol];
  var bufferSizes = [ArrayBuffer, typeof SharedArrayBuffer === 'function' ? SharedArrayBuffer : ArrayBuffer].map(function (Buffer) {
    return describe(Buffer.prototype, 'byteLength').get;
  });
  function isBuffer(value) {
    for (var i = 0; i < 2; i++) {
      try {
        apply(bufferSizes[i], value, []);
        return true;
      } catch (e) { /* not this kind */ }
    }
    return false;
  }
  function isPlainItems(value) {
    return isArray(value) && endsByItself(value);
  }
  function numbers(source) {
    if (!isObject(source) || isPlainItems(source) || isView(source) || isBuffer(source)) return source;
    var iterate = source[iteratorSymbol];
    if (iterate === undefined || iterate === null) return slots(source);
    // (What has an iterator is read to its end before the first slot is converted)
    if (iterate === arrayItems && isArray(source)) return slots(listed(source));
    return iterableWith(source, iterate);
  }
  namesOf(globalThis).forEach(function (name) {
    var Kind = typeof name === 'string' && /Array$/.test(name) ? globalThis[name] : undefined;
    if (typeof Kind === 'function' && prototypeOf(Kind) === Bytes) constructsFromList(globalThis, name, numbers);
  });
  replace(Bytes, 'from', function (original) {
    return { from(source, mapper) {
      // (What it refuses, it refuses before it reads the list)
      var isRefused = typeof this !== 'function' || (mapper !== undefined && typeof mapper !== 'function');
      return apply(original, this, isRefused ? arguments : withList(arguments, 0, numbers));
    } }.from;
  });
  replace(bytesProto, 'set', function (original) {
    return { set(source, offset) {
      if (!isObject(source) || isView(source)) return apply(original, this, arguments);
      // (Reading the place can run code that changes the list)
      var place = toInteger(offset);
      return apply(original, this, [isPlainItems(source) ? source : slots(source), place]);
    } }.set;
  });

  takesList(String, 'raw', 0, function (template) { return { __proto__: null, raw: slots(template.raw) }; });

  // Patterns. What 'exec' answers with says how many groups there are, and it can be one of the script's
  var Pattern = RegExp;
  var patternProto = Pattern.prototype;
  var execute = patternProto.exec;
  var flagNames = ['flags', 'global', 'unicode', 'unicodeSets', 'sticky', 'hasIndices', 'ignoreCase', 'multiline', 'dotAll'];
  var flagGetters = flagNames.map(getterOfPatterns);
  function getterOfPatterns(name) {
    var held = describe(patternProto, name);
    return held === undefined ? undefined : held.get;
  }
  /** Whether nothing that the engine reads of a pattern can run code of the script */
  function isPlainPattern(value) {
    if (isBehindProxy(value) || prototypeOf(value) !== patternProto || ownKeys(value).length !== 1) return false;
    if (typeof value.lastIndex !== 'number') return false;
    var held = describe(patternProto, 'exec');
    if (held === undefined || held.value !== execute) return false;
    for (var i = 0; i < flagNames.length; i++) if (getterOfPatterns(flagNames[i]) !== flagGetters[i]) return false;
    return true;
  }
  /** What the engine is given for any other: the same pattern, and what its 'exec' answers with goes through \`read\` */
  function answering(pattern, read) {
    // (Not a proxy of the pattern: of a frozen one it would have to answer with what the pattern has)
    return new ProxyCtor({ __proto__: null }, {
      __proto__: null,
      get: function (target, key) {
        var value = pattern[key];
        if (key === 'constructor') return { __proto__: null, [speciesSymbol]: splitterOf(pattern, value === undefined ? {} : value, read) };
        if (key !== 'exec') return value;
        return function (text) {
          return read(apply(typeof value === 'function' ? value : execute, pattern, [text]));
        };
      },
      set: function (target, key, value) {
        pattern[key] = value;
        return true;
      }
    });
  }
  /** What split makes the pattern with that it goes on with */
  function splitterOf(pattern, Kind, read) {
    if (!isObject(Kind)) throw new TypeErrorCtor('The .constructor property is not an object');
    var Species = Kind[speciesSymbol];
    if (Species === undefined || Species === null) Species = Pattern;
    return function (given, flags) { return answering(new Species(pattern, flags), read); };
  }
  [Symbol.replace, Symbol.split].forEach(function (name, isSplit) {
    replace(patternProto, name, function (original) {
      return { [name](text, other) {
        if (!isObject(this)) return apply(original, this, arguments);
        // (In the order of the language; the conversions can run code that changes the pattern)
        text = toText(text);
        if (isSplit ? other !== undefined : typeof other !== 'function') other = isSplit ? +other >>> 0 : toText(other);
        return apply(original, isPlainPattern(this) ? this : answering(this, slots), [text, other]);
      } }[name];
    });
  });
  // (One that says it is global goes on for as long as its 'exec' finds something)
  replace(patternProto, Symbol.match, function (original) {
    return { [Symbol.match](text) {
      if (!isObject(this)) return apply(original, this, arguments);
      text = toText(text);
      return apply(original, isPlainPattern(this) ? this : answering(this, function (answer) {
        tick();
        return answer;
      }), [text]);
    } }[Symbol.match];
  });

  // \`Promise.all\` and \`allSettled\`. Where the loop over the source ends early, V8 makes their list of results longer by one
  // for each result. So only a short list is the engine's, and it stays short.
  function shortList(list) {
    return { __proto__: null, [iteratorSymbol]: function () {
      var at = 0;
      return { __proto__: null, next: function () {
        if (at >= list.length) {
          at = Infinity;
          return { done: true, value: undefined };
        }
        if (at >= ${SHORT_LIST}) throw new RangeErrorCtor('The list became too long while it was read');
        return { done: false, value: list[at++] };
      } };
    } };
  }
  function asItIs(value) { return value; }
  function fulfilled(value) { return { status: 'fulfilled', value: value }; }
  function rejected(reason) { return { status: 'rejected', reason: reason }; }
  var PromiseCtor = Promise;
  ['all', 'allSettled'].forEach(function (name) {
    replace(PromiseCtor, name, function (original) {
      return { [name](source) {
        var Kind = this;
        if (Kind !== PromiseCtor && !isConstructor(Kind)) return apply(original, Kind, [source]);
        // (What has no iterator is refused there)
        if (source === null || source === undefined || (!isObject(source) && typeof source[iteratorSymbol] !== 'function')) return apply(original, Kind, [source]);
        // (The \`resolve\` of a class is read before the iterator, and a getter there can change the list: that is for below)
        if (Kind === PromiseCtor && describe(Kind, 'resolve')?.value !== undefined && isPlainItems(source) && source.length <= ${SHORT_LIST}) {
          return apply(original, Kind, [shortList(source)]);
        }
        var settle;
        var refuse;
        var answer = new Kind(function (resolve, reject) {
          if (settle !== undefined || refuse !== undefined) throw new TypeErrorCtor('Promise executor has already been invoked with non-undefined arguments');
          settle = resolve;
          refuse = reject;
        });
        if (typeof settle !== 'function' || typeof refuse !== 'function') throw new TypeErrorCtor('Promise resolve or reject function is not callable');
        var values = [];
        var left = 1;
        function placeFor(at) {
          var isTaken = false;
          put(values, at, undefined);
          left++;
          return function (made) {
            return (value) => {
              if (isTaken) return;
              isTaken = true;
              values[at] = made(value);
              if (--left === 0) settle(values);
            };
          };
        }
        try {
          var resolve = Kind.resolve;
          if (typeof resolve !== 'function') throw new TypeErrorCtor('Promise resolve or reject function is not callable');
          var iterate = source[iteratorSymbol];
          if (typeof iterate !== 'function') throw new TypeErrorCtor('object is not iterable (cannot read property Symbol(Symbol.iterator))');
          for (var item of iterableWith(source, iterate)) {
            var place = placeFor(values.length);
            apply(resolve, Kind, [item]).then(place(name === 'all' ? asItIs : fulfilled), name === 'all' ? refuse : place(rejected));
          }
          if (--left === 0) settle(values);
        } catch (error) {
          refuse(error);
        }
        return answer;
      } }[name];
    });
  });

  replace(ArrayCtor, 'fromAsync', function () { return ${REALM_FROM_ASYNC_SOURCE}(tick, null); });

  if (typeof Intl === 'object') {
    ['format', 'formatToParts'].forEach(function (name) { takesList(Intl.ListFormat.prototype, name, 0, fewTexts); });
  }

  if (unwatched) {
    ['fromEntries', 'groupBy'].forEach(function (name) { takesList(Object, name, 0, stepping); });
    takesList(Map, 'groupBy', 0, stepping);
    takesList(Math, 'sumPrecise', 0, stepping);
    ['any', 'race'].forEach(function (name) { takesList(Promise, name, 0, stepping); });
    // The methods of an iterator go through the one they are called on
    var iteratorProto = prototypeOf(ownSteps[0].steps);
    namesOf(iteratorProto).forEach(function (name) {
      if (typeof name !== 'string' || typeof describe(iteratorProto, name).value !== 'function' || name === 'constructor') return;
      replace(iteratorProto, name, function (original) {
        return { [name]() { return apply(original, checkedSteps(this), arguments); } }[name];
      });
    });
    // The methods of a set go through the keys of another one, which can be any object
    var setProto = Set.prototype;
    ['union', 'intersection', 'difference', 'symmetricDifference', 'isSubsetOf', 'isSupersetOf', 'isDisjointFrom'].forEach(function (name) {
      takesList(setProto, name, 0, function (other) {
        if (endsByItself(other) && ownKeys(other).length === 0) return other;
        return {
          __proto__: null,
          get size() { return other.size; },
          get has() {
            var has = other.has;
            return typeof has !== 'function' ? has : function (value) { return apply(has, other, [value]); };
          },
          get keys() {
            var keys = other.keys;
            return typeof keys !== 'function' ? keys : function () { return checkedSteps(apply(keys, other, [])); };
          }
        };
      });
    });
    ['Set', 'Map', 'WeakSet', 'WeakMap', 'AggregateError'].forEach(function (name) { constructsFromList(globalThis, name, stepping); });
    define(globalThis, ${JSON.stringify(REALM_STEPS_FN)}, { __proto__: null, value: stepping });
  }

  // For the end, as the scripts of the runtime take these for themselves when they start.
  // (More arguments than the stack has room for: the engine makes a list of them before it finds that out)
  return function putIntoCalls(checkLength) {
    // (What the accounting refuses, and what no stack has room for, is refused before there is a list)
    function check(length) {
      checkLength(length, 'Function.apply');
      if (length > ${MOST_ARGUMENTS}) throw new RangeErrorCtor('Invalid array length');
    }
    function argumentList(given) { return isPlainItems(given) && given.length <= FEW ? given : listed(given, check); }
    callsWithList(realmReflect, 'apply', 2, argumentList, function (self, given) { return typeof given[0] === 'function'; });
    callsWithList(realmReflect, 'construct', 1, argumentList, function (self, given) {
      return isConstructor(given[0]) && (given.length < 3 || isConstructor(given[2]));
    });
    callsWithList(functionProto, 'apply', 1, argumentList, function (self) { return typeof self === 'function'; });
  };
})`;
