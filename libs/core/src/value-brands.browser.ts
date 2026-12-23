import type { ValueBrands } from './value-brands';

const ReflectApply = Reflect.apply;
const ObjectGetPrototypeOf = Object.getPrototypeOf;
const isPrototypeOf = Object.prototype.isPrototypeOf;
const getterOf = (prototype: object, key: PropertyKey) =>
  Reflect.getOwnPropertyDescriptor(prototype, key)?.get as (this: unknown) => unknown;

// A method that throws a TypeError for a receiver without the internal slot, and has no side effect.
function brandCheck(method: (this: unknown, ...args: never[]) => unknown, ...args: unknown[]) {
  return (value: unknown): boolean => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false;
    try {
      ReflectApply(method, value, args);
      return true;
    } catch {
      return false;
    }
  };
}

// Where no side-effect-free brand check exists, the prototype chain decides.
function inheritsFrom(prototype: object) {
  return (value: unknown): boolean =>
    value !== null && typeof value === 'object' && ReflectApply(isPrototypeOf, prototype, [value]);
}

const objectToString = Object.prototype.toString;
const isError = (Error as { isError?: (value: unknown) => boolean }).isError;

// An error of any realm. Without Error.isError the tag tells, or the text of `stack` where the value has a
// tag of its own. Both are asked of the value, which may throw.
function isNativeError(value: unknown): boolean {
  if (isError) return isError(value);
  if (value === null || typeof value !== 'object') return false;
  try {
    if (ReflectApply(objectToString, value, []) === '[object Error]') return true;
    return Symbol.toStringTag in value && typeof (value as { stack?: unknown }).stack === 'string';
  } catch {
    return false;
  }
}

const TypedArrayPrototype: object = ObjectGetPrototypeOf(Uint8Array.prototype);
const typedArrayTag = getterOf(TypedArrayPrototype, Symbol.toStringTag);
const isArrayBuffer = brandCheck(getterOf(ArrayBuffer.prototype, 'byteLength'));
const isSharedArrayBuffer =
  typeof SharedArrayBuffer === 'function'
    ? brandCheck(getterOf(SharedArrayBuffer.prototype, 'byteLength'))
    : () => false;
const regExpSource = getterOf(RegExp.prototype, 'source');
const GeneratorPrototype: object = ObjectGetPrototypeOf(
  function* () {
    yield;
  }.prototype,
);
const AsyncGeneratorPrototype: object = ObjectGetPrototypeOf(
  async function* () {
    yield;
  }.prototype,
);

export const types: ValueBrands = {
  isAnyArrayBuffer: (value: unknown) => isArrayBuffer(value) || isSharedArrayBuffer(value),
  isArrayBufferView: ArrayBuffer.isView,
  isDate: brandCheck(Date.prototype.getTime),
  isGeneratorObject: (value: unknown) =>
    inheritsFrom(GeneratorPrototype)(value) || inheritsFrom(AsyncGeneratorPrototype)(value),
  isMap: brandCheck(getterOf(Map.prototype, 'size')),
  isNativeError,
  isMapIterator: inheritsFrom(ObjectGetPrototypeOf(new Map().entries())),
  isPromise: inheritsFrom(Promise.prototype),
  isProxy: () => false,
  isRegExp: (value: unknown) => value !== RegExp.prototype && brandCheck(regExpSource)(value),
  isSet: brandCheck(getterOf(Set.prototype, 'size')),
  isSetIterator: inheritsFrom(ObjectGetPrototypeOf(new Set().values())),
  isTypedArray: (value: unknown) =>
    value !== null && typeof value === 'object' && ReflectApply(typedArrayTag, value, []) !== undefined,
  isWeakMap: brandCheck(WeakMap.prototype.has, {}),
};
