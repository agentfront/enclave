import type { SecurityLevel } from './types';

/**
 * The `Reflect` methods a security level's realm does not get, comma-separated, or `undefined`
 * for STRICT, whose realm has no `Reflect` at all. Both VMs install the same namespace.
 */
export function realmReflectBlockedMethods(securityLevel: SecurityLevel): string | undefined {
  if (securityLevel === 'STRICT') return undefined;
  return securityLevel === 'SECURE' ? 'setPrototypeOf,apply,defineProperty' : 'setPrototypeOf';
}

/**
 * Source of an expression evaluated in a pristine sandbox realm. Its value is
 * `createSafeReflect(blocked)`: a frozen copy of the realm's own `Reflect` without the methods
 * named in `blocked` (comma-separated), whose `construct` refuses the realm's function
 * constructors. It captures the realm's intrinsics when it is evaluated.
 */
export const REALM_SAFE_REFLECT_SOURCE = `(function () {
  'use strict';
  var freeze = Object.freeze;
  var getOwnPropertyNames = Object.getOwnPropertyNames;
  var defineProperty = Object.defineProperty;
  var RealmReflect = Reflect;
  var realmConstruct = Reflect.construct;
  var RealmError = Error;
  var FunctionCtor = Function;
  var AsyncFunctionCtor = (async function () {}).constructor;
  var GeneratorFunctionCtor = (function* () {}).constructor;
  var AsyncGeneratorFunctionCtor = (async function* () {}).constructor;

  function securityError(message) {
    var error = new RealmError(message);
    defineProperty(error, 'name', { value: 'SecurityError', writable: true, configurable: true });
    return error;
  }

  return function createSafeReflect(blocked) {
    var safe = {};
    var names = getOwnPropertyNames(RealmReflect);
    for (var i = 0; i < names.length; i++) {
      if ((',' + blocked + ',').indexOf(',' + names[i] + ',') < 0) safe[names[i]] = RealmReflect[names[i]];
    }
    safe.construct = function construct(target, args) {
      if (
        target === FunctionCtor ||
        target === AsyncFunctionCtor ||
        target === GeneratorFunctionCtor ||
        target === AsyncGeneratorFunctionCtor
      ) {
        throw securityError('Reflect.construct with function constructors is blocked');
      }
      return arguments.length > 2 ? realmConstruct(target, args, arguments[2]) : realmConstruct(target, args);
    };
    return freeze(safe);
  };
})()`;
