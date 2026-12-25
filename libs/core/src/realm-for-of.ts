/**
 * The `for...of` of a sandbox realm
 *
 * `for (const x of list)` is compiled to a loop over `__safe_forOf(list)`, a generator that counts the
 * iterations. It is a function of the realm the script runs in, in both VM adapters: one of another
 * realm would hand over each item in an object of its own that needs a proxy.
 *
 * @packageDocumentation
 */

/**
 * Source of an expression, evaluated in the realm before any script code: a function that makes the
 * generator. `startLoop`, called when a loop starts, answers with a function that counts one iteration and
 * throws at the limit; `oneByOne` answers with what the loop reads its items from (see ./realm-memory).
 */
export const REALM_FOR_OF_SOURCE = `
(function (startLoop, oneByOne) {
  'use strict';
  function* __safe_forOf(iterable) {
    var countIteration = startLoop();
    iterable = oneByOne(iterable);
    for (var item of iterable) {
      countIteration();
      yield item;
    }
  }
  // What the loop calls is its own. Every other generator of the realm inherits these, and where the script can
  // reach the object they are on it can put something else there
  var steps = __safe_forOf.prototype;
  ['next', 'return', 'throw'].forEach(function (name) {
    Object.defineProperty(steps, name, { value: steps[name] });
  });
  Object.defineProperty(steps, Symbol.iterator, { value: { itself() { return this; } }.itself });
  Object.freeze(steps);
  return Object.freeze(__safe_forOf);
})
`.trim();
