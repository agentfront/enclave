/**
 * The `then` of a script's realm
 *
 * A promise of a subclass makes the result of `then` with that class, and the engine calls the two functions that settle
 * it from a job, where no code is left to take what they throw. Here a promise of a subclass settles in the enclave's own
 * code: the result is made with the class, in the same order, and what the two functions throw ends there. `catch`,
 * `finally`, `await`, `Promise.all` and the like all come to a promise by its `then`.
 *
 * @packageDocumentation
 */

/**
 * Source of an expression evaluated in a pristine realm. Its value is a function `(then, isPromise, isProxy)`, with the
 * engine's `then`, which can be called when the application's `globals` are in place. It returns the `then` of the realm, and
 * `handled`, which takes note of a promise as one that somebody waits for.
 */
export const REALM_THEN_SOURCE = `(function () {
  'use strict';
  var apply = Reflect.apply;
  var define = Reflect.defineProperty;
  var remove = Reflect.deleteProperty;
  var describe = Reflect.getOwnPropertyDescriptor;
  var prototypeOf = Reflect.getPrototypeOf;
  var PromiseCtor = Promise;
  var promiseProto = Promise.prototype;
  var speciesSymbol = Symbol.species;
  var TypeErrorCtor = TypeError;

  return function (original, isPromise, isProxy) {
    // (The class of a plain promise. Its prototype is frozen, and this would be left for the script to replace)
    define(PromiseCtor, speciesSymbol, { __proto__: null, configurable: false });

    function isObject(value) {
      return (typeof value === 'object' && value !== null) || typeof value === 'function';
    }
    // The class of the promise's results, null for the realm's own. Each part is read once, as the engine does it: a getter
    // can answer something else the second time
    function classOf(promise) {
      var Kind = promise.constructor;
      if (Kind === undefined) return null;
      if (!isObject(Kind)) throw new TypeErrorCtor('The .constructor property is not an object');
      Kind = Kind[speciesSymbol];
      return Kind === undefined || Kind === null || Kind === PromiseCtor ? null : Kind;
    }
    // A result of such a class, as a class for the engine: what it gets are two functions that do not throw
    function settling(Kind) {
      var resolve;
      var reject;
      var made = new Kind(function (whenDone, whenFailed) {
        if (resolve !== undefined || reject !== undefined) {
          throw new TypeErrorCtor('Promise executor has already been invoked with non-undefined arguments');
        }
        resolve = whenDone;
        reject = whenFailed;
      });
      if (typeof resolve !== 'function' || typeof reject !== 'function') {
        throw new TypeErrorCtor('Promise resolve or reject function is not callable');
      }
      function refuse(reason) {
        try {
          apply(reject, undefined, [reason]);
        } catch (e) { /* (it would belong to no promise) */ }
      }
      function settle(value) {
        try {
          apply(resolve, undefined, [value]);
        } catch (error) {
          refuse(error);
        }
      }
      return function (executor) {
        executor(settle, refuse);
        return made;
      };
    }
    // The engine's \`then\`, which finds \`Kind\` for the class of the results. No code of the script runs while it is there
    function thenWith(Kind, promise, onFulfilled, onRejected) {
      var Answer = { __proto__: null };
      Answer[speciesSymbol] = Kind;
      // (On the promise itself, or where one that cannot be extended has it from)
      for (var holder = promise; holder !== null && !isProxy(holder); holder = prototypeOf(holder)) {
        var own = describe(holder, 'constructor');
        if (define(holder, 'constructor', own === undefined ? { __proto__: null, value: Answer, configurable: true } : { __proto__: null, value: Answer })) {
          try {
            return apply(original, promise, [onFulfilled, onRejected]);
          } finally {
            if (own === undefined) remove(holder, 'constructor');
            else define(holder, 'constructor', own);
          }
        }
        if (own !== undefined) break;
      }
      throw new TypeErrorCtor('Cannot wait for a promise whose class is frozen with it');
    }
    function isPlain(promise) {
      return !isPromise(promise) || (prototypeOf(promise) === promiseProto && describe(promise, 'constructor') === undefined);
    }
    function nothing() {}

    return {
      then: { then(onFulfilled, onRejected) {
        if (isPlain(this)) return apply(original, this, [onFulfilled, onRejected]);
        var Kind = classOf(this);
        return thenWith(Kind === null ? PromiseCtor : settling(Kind), this, onFulfilled, onRejected);
      } }.then,
      handled: function (promise) {
        if (isPlain(promise)) apply(original, promise, [nothing, nothing]);
        else thenWith(PromiseCtor, promise, nothing, nothing);
      }
    };
  };
})()`;
