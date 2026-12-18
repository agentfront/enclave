/** The built-in constructors whose prototypes are frozen in the script's realm, in both VMs. */
const FROZEN_PROTOTYPE_CONSTRUCTORS = [
  'Object',
  'Array',
  'Function',
  'String',
  'Number',
  'Boolean',
  'Date',
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'URIError',
  'EvalError',
  'Promise',
];

/**
 * Source of an expression evaluated in a pristine realm. Its value is a function that freezes the
 * realm's built-in prototypes, taken when the expression is evaluated, so whatever setup puts
 * under those global names afterwards does not change what is frozen.
 */
export const REALM_PROTOTYPE_FREEZER_SOURCE = `(function () {
  'use strict';
  var freeze = Object.freeze;
  var prototypes = [${FROZEN_PROTOTYPE_CONSTRUCTORS.map((name) => `${name}.prototype`).join(', ')}];
  return function freezePrototypes() {
    for (var i = 0; i < prototypes.length; i++) freeze(prototypes[i]);
  };
})()`;
