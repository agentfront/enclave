/**
 * The `Proxy` a script gets, where its realm has one
 *
 * The constructor is a stand-in for the built-in one. The handler of a proxy it makes is an object of
 * the runtime, which the script never holds. Its traps are ordinary functions of the script's realm:
 * each calls the trap of the script's own handler.
 *
 * To a script it is `Proxy`: every trap, `Proxy.revocable`, a handler whose traps are added, changed
 * or removed later, and the engine's checks of what a trap answers. Where the script's handler has no
 * trap the runtime's has none either, so the engine goes straight to the target as it always does.
 *
 * @packageDocumentation
 */

/**
 * Source of an expression evaluated in the script's realm while its intrinsics are pristine. Its
 * value is `install()`, which puts the stand-in in the place of the realm's `Proxy`. Call it when
 * the scripts of the runtime have taken the constructor they use, and before any script code runs:
 * it wraps the constructor it finds, so the proxies are still known to the array accounting (see
 * ./realm-memory). It throws where the constructor cannot be replaced.
 */
export const REALM_PROXY_GUARD_SOURCE = `(function () {
  'use strict';
  var apply = Reflect.apply;
  var defineProperty = Reflect.defineProperty;
  var getPrototypeOf = Reflect.getPrototypeOf;
  var hasOwnProperty = Object.prototype.hasOwnProperty;
  var freeze = Object.freeze;
  var ArrayPrototype = Array.prototype;
  var RealmTypeError = TypeError;
  var fields = ['value', 'writable', 'get', 'set', 'enumerable', 'configurable'];

  // The arguments of a call as an array of this realm. The engine made the list, so its length and its
  // slots are plain data
  function ownList(list) {
    if (getPrototypeOf(list) === ArrayPrototype) return list;
    var own = [];
    for (var i = 0; i < list.length; i++) own[i] = list[i];
    return own;
  }

  // The same for a descriptor: only the fields it has
  function ownDescriptor(descriptor) {
    var own = {};
    for (var i = 0; i < fields.length; i++) {
      if (apply(hasOwnProperty, descriptor, [fields[i]])) own[fields[i]] = descriptor[fields[i]];
    }
    return own;
  }

  // How a trap of the script's handler is called: with the arguments of the operation
  function call(trap, handler) {
    return function () {
      return apply(trap, handler, arguments);
    };
  }
  function callWithDescriptor(trap, handler) {
    return function (target, key, descriptor) {
      return apply(trap, handler, [target, key, ownDescriptor(descriptor)]);
    };
  }
  function callWithList(trap, handler) {
    return function (target, self, list) {
      return apply(trap, handler, [target, self, ownList(list)]);
    };
  }
  function callToConstruct(trap, handler) {
    return function (target, list, newTarget) {
      return apply(trap, handler, [target, ownList(list), newTarget]);
    };
  }

  // The engine looks a trap up at every operation, on the handler it knows: 'this', whose 'h' is the
  // script's. What is there and is not a function is for the engine to judge
  var traps = { __proto__: null };
  function forward(name, caller) {
    defineProperty(traps, name, {
      get: function () {
        var trap = this.h[name];
        return typeof trap === 'function' ? caller(trap, this.h) : trap;
      },
      set: undefined,
      enumerable: true,
      configurable: false
    });
  }
  forward('get', call);
  forward('set', call);
  forward('has', call);
  forward('deleteProperty', call);
  forward('getOwnPropertyDescriptor', call);
  forward('ownKeys', call);
  forward('getPrototypeOf', call);
  forward('setPrototypeOf', call);
  forward('isExtensible', call);
  forward('preventExtensions', call);
  forward('defineProperty', callWithDescriptor);
  forward('apply', callWithList);
  forward('construct', callToConstruct);
  freeze(traps);

  function guarded(handler) {
    if (handler === null || (typeof handler !== 'object' && typeof handler !== 'function')) {
      throw new RealmTypeError('Cannot create proxy with a non-object as target or handler');
    }
    return { __proto__: traps, h: handler };
  }

  return function install() {
    var ProxyCtor = globalThis.Proxy;
    if (typeof ProxyCtor !== 'function') return;
    var makeRevocable = ProxyCtor.revocable;
    var ProxyStandIn = function Proxy(target, handler) {
      if (new.target === undefined) throw new RealmTypeError("Constructor Proxy requires 'new'");
      return new ProxyCtor(target, guarded(handler));
    };
    // Like the built-in, it has no prototype of its own to give
    ProxyStandIn.prototype = undefined;
    defineProperty(ProxyStandIn, 'revocable', {
      value: { revocable(target, handler) {
        return apply(makeRevocable, ProxyCtor, [target, guarded(handler)]);
      } }.revocable,
      writable: true,
      enumerable: false,
      configurable: true
    });
    defineProperty(globalThis, 'Proxy', { value: ProxyStandIn, writable: true, enumerable: false, configurable: true });
    if (globalThis.Proxy !== ProxyStandIn) throw new RealmTypeError('Proxy of the realm cannot be replaced');
  };
})()`;
