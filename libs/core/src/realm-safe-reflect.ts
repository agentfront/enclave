import { IS_CONSTRUCTOR_SOURCE } from './realm-from-async';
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
 * `createSafeReflect(blocked, argumentList)`: a frozen copy of the realm's own `Reflect` without the
 * methods named in `blocked` (comma-separated), whose `construct` refuses the realm's function
 * constructors. `apply` and `construct` read their list of arguments with `argumentList` (see
 * ./realm-memory). It captures the realm's intrinsics when it is evaluated, and the methods of `Reflect` when it is
 * called: after the deadline check was put into them (see ./realm-checked-built-ins).
 */
export const REALM_SAFE_REFLECT_SOURCE = `(function () {
  'use strict';
  var freeze = Object.freeze;
  var getOwnPropertyNames = Object.getOwnPropertyNames;
  var defineProperty = Object.defineProperty;
  var RealmReflect = Reflect;
  var RealmError = Error;
  var ProxyCtor = Proxy;
  var FunctionCtor = Function;
  var AsyncFunctionCtor = (async function () {}).constructor;
  var GeneratorFunctionCtor = (function* () {}).constructor;
  var AsyncGeneratorFunctionCtor = (async function* () {}).constructor;

  ${IS_CONSTRUCTOR_SOURCE}
  function securityError(message) {
    var error = new RealmError(message);
    defineProperty(error, 'name', { value: 'SecurityError', writable: true, configurable: true });
    return error;
  }

  return function createSafeReflect(blocked, accounting) {
    var argumentList = accounting.argumentList;
    var realmApply = RealmReflect.apply;
    var realmConstruct = RealmReflect.construct;
    var realmOwnKeys = RealmReflect.ownKeys;
    var safe = {};
    var names = getOwnPropertyNames(RealmReflect);
    for (var i = 0; i < names.length; i++) {
      if ((',' + blocked + ',').indexOf(',' + names[i] + ',') < 0) safe[names[i]] = RealmReflect[names[i]];
    }
    if (safe.apply) {
      // (Written as members: like the built-ins they have no prototype)
      safe.apply = { apply(target, self, args) {
        return realmApply(target, self, typeof target === 'function' ? argumentList(args, 'Reflect.apply') : args);
      } }.apply;
    }
    if (safe.ownKeys) {
      safe.ownKeys = { ownKeys(target) {
        return accounting.nameList(realmOwnKeys(target));
      } }.ownKeys;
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
      // (The engine refuses what is no constructor before it reads the list)
      var isMade = isConstructor(target) && (arguments.length < 3 || isConstructor(arguments[2]));
      var list = isMade ? argumentList(args, 'Reflect.construct') : args;
      return arguments.length > 2 ? realmConstruct(target, list, arguments[2]) : realmConstruct(target, list);
    };
    return freeze(safe);
  };
})()`;
