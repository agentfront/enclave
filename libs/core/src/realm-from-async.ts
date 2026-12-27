/**
 * `Array.fromAsync` in a script's realm
 *
 * It runs in the enclave's own code, so that each of its steps is counted and checked: the deadline check is made at each
 * one, and with a memory limit what it makes is counted (./realm-memory).
 *
 * The iterator is asked for its steps, and closed, by a `for await` of the engine, and like one.
 *
 * @packageDocumentation
 */

/** Source of a function for a script's realm, where `ProxyCtor` is the engine's `Proxy`. Nothing of the value is read, and it is not called */
export const IS_CONSTRUCTOR_SOURCE = `function isConstructor(value) {
    if (typeof value !== 'function') return false;
    try {
      new (new ProxyCtor(value, { __proto__: null, construct: function () { return {}; } }))();
      return true;
    } catch (e) {
      return false;
    }
  }`;

/**
 * Source of a function evaluated in a pristine realm: `(tick, accounting)`, with the deadline check, and what counts where
 * there is a memory limit (`null` where there is none). It returns the method.
 *
 * - `accounting.begins()` is called once for each call, and `accounting.length(length)` with the length that an object
 *   without an iterator states. What these refuse ends the call, and is not an answer of the method.
 * - `accounting.item(value, count)` is called for each item, `count` with this one, before the script's function has it.
 * - `accounting.caught(error)` is given each error the method answers with.
 * - `accounting.define` is the engine's `Reflect.defineProperty`: the one of the realm counts what it adds to a list, and an
 *   item is counted already.
 * - `accounting.array` is the engine's `Array`, for the same reason: the one of the realm counts the length it is given.
 */
export const REALM_FROM_ASYNC_SOURCE = `(function (tick, accounting) {
  'use strict';
  // (Every name that a function in here uses later is taken now: a script can delete or replace it)
  var apply = Reflect.apply;
  var define = accounting !== null ? accounting.define : Reflect.defineProperty;
  var ArrayCtor = accounting !== null ? accounting.array : Array;
  var listFrom = Array.from;
  var ObjectCtor = Object;
  var ProxyCtor = Proxy;
  var TypeErrorCtor = TypeError;
  var iteratorSymbol = Symbol.iterator;
  var asyncSymbol = Symbol.asyncIterator;
  var MOST = 9007199254740991;

  function isObject(value) {
    return (typeof value === 'object' && value !== null) || typeof value === 'function';
  }
  function lengthOf(object) {
    var length = +object.length;
    return length > 0 ? (length > MOST ? MOST : length - (length % 1)) : 0;
  }
  ${IS_CONSTRUCTOR_SOURCE}
  function put(object, key, value) {
    if (!define(object, key, { __proto__: null, value: value, writable: true, enumerable: true, configurable: true })) {
      throw new TypeErrorCtor('Cannot define property ' + key + ', object is not extensible');
    }
  }
  function counted(value, count) {
    tick();
    if (accounting !== null) accounting.item(value, count);
  }
  function answered(error) {
    if (accounting !== null) accounting.caught(error);
    return error;
  }

  async function failed(error) {
    throw answered(error);
  }

  async function bySteps(Kind, source, isAsync, iterate, map, self) {
    var made;
    // (The result is made when there is an iterator, before its first step)
    var steps = { __proto__: null, [isAsync ? asyncSymbol : iteratorSymbol]: function () {
      var iterator = apply(iterate, source, []);
      if (!isObject(iterator)) return iterator;
      var next = iterator.next;
      made = isConstructor(Kind) ? new Kind() : [];
      return {
        __proto__: null,
        next: typeof next !== 'function' ? next : function () { return apply(next, iterator, []); },
        get return() {
          var close = iterator.return;
          return typeof close !== 'function' ? close : function () { return apply(close, iterator, []); };
        }
      };
    } };
    try {
      var at = 0;
      for await (var item of steps) {
        counted(item, at + 1);
        if (map !== undefined) item = await apply(map, self, [item, at]);
        put(made, at, item);
        at++;
      }
      made.length = at;
      return made;
    } catch (error) {
      throw answered(error);
    }
  }

  async function byIndex(Kind, source, length, map, self) {
    try {
      var made = isConstructor(Kind) ? new Kind(length) : new ArrayCtor(length);
      for (var at = 0; at < length; at++) {
        var item = await source[at];
        counted(item, at + 1);
        if (map !== undefined) item = await apply(map, self, [item, at]);
        put(made, at, item);
      }
      made.length = length;
      return made;
    } catch (error) {
      throw answered(error);
    }
  }

  return { fromAsync(source) {
    // (What is not given is read of the object behind \`arguments\`, and that can be the script's)
    var map = arguments.length > 1 ? arguments[1] : undefined;
    var self = arguments.length > 2 ? arguments[2] : undefined;
    if (accounting !== null) accounting.begins();
    var isAsync = true;
    var iterate;
    var list;
    var length;
    try {
      // (The error for what is no function: \`Array.from\` has the same one, and comes to nothing else here)
      if (map !== undefined && typeof map !== 'function') apply(listFrom, ArrayCtor, [[], map]);
      iterate = source[asyncSymbol];
      if (iterate === undefined || iterate === null) {
        isAsync = false;
        iterate = source[iteratorSymbol];
      }
      if (iterate === undefined || iterate === null) {
        list = ObjectCtor(source);
        length = lengthOf(list);
      } else if (typeof iterate !== 'function') {
        throw new TypeErrorCtor('Array.fromAsync requires that the property of the first argument, items[Symbol.' +
          (isAsync ? 'asyncIterator' : 'iterator') + '], when exists, be a function');
      }
    } catch (error) {
      return failed(error);
    }
    if (list === undefined) return bySteps(this, source, isAsync, iterate, map, self);
    if (accounting !== null) accounting.length(length);
    return byIndex(this, list, length, map, self);
  } }.fromAsync;
})`;
