/**
 * Host-Function Gate
 *
 * With `allowFunctionsInGlobals`, the host can hand the script functions through `globals`.
 * Those calls cross the same boundary as `callTool()`, so they get the same treatment:
 * - refused once the execution is aborted, and capped by `maxGlobalFunctionCalls`
 *   (the double VM also applies its operation rate limit, shared with tool calls);
 * - the return value is sanitized exactly like a tool result (`sanitizeValue` with the security
 *   level's limits, then serialized) and re-created inside the sandbox realm, so no host object,
 *   function or prototype crosses; values that cannot be sanitized are refused;
 * - a host error becomes a plain error (name and message only, no host stack).
 *
 * Which calls are gated is fail-closed: every host function reachable through `globals` (a
 * function passed directly, a method of a passed object or class instance, and
 * `Function.prototype.call`/`apply`/`bind`, which invoke their receiver) is gated, except the
 * built-in prototype methods of the data itself ({@link isBuiltinMethod}: `Array.prototype.map`,
 * iterators, `Date.prototype.toISOString`, ...), which keep working on data globals as before.
 *
 * The double VM applies the count and rate limit in its parent VM and uses
 * {@link createHostGlobalFunctionInvoker} for the host side; the single-VM adapter uses
 * {@link createGlobalFunctionGate} through the secure proxy's `callGate` hook.
 *
 * @packageDocumentation
 */

import { PRICES } from './handed-over';
import type { ExecutionContext } from './types';
import { sanitizeValue } from './value-sanitizer';
import { createSafeError } from './safe-error';
import { globalFunctionLimitMessage } from './tool-bridge';
import { GROWING_TEXT_METHODS } from './realm-memory';
import { hasHostStackReserve, STACK_EXHAUSTED_MESSAGE } from './stack-reserve';
import { refuseWhenOver } from './execution-deadline';

const ReflectApply = Reflect.apply;
const ReflectOwnKeys = Reflect.ownKeys;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectGetPrototypeOf = Object.getPrototypeOf;
const ArrayIsArray = Array.isArray;
const JsonStringify = JSON.stringify;

/** The host's functions that compile source text: the sandbox never calls them. */
const SOURCE_COMPILERS: ReadonlySet<unknown> = new Set<unknown>([
  Function,
  ObjectGetPrototypeOf(async () => undefined).constructor,
  ObjectGetPrototypeOf(function* () {
    yield undefined;
  }).constructor,
  ObjectGetPrototypeOf(async function* () {
    yield undefined;
  }).constructor,
  globalThis.eval,
]);

/** What a script is told when it calls a host function that compiles source text */
export const SOURCE_COMPILER_MESSAGE = 'A host function that compiles code cannot be called';

const HostObjectPrototype: object = Object.prototype;

/**
 * Whether an object or function is known to be of the host's realm: its prototype chain leads to the
 * host's `Object.prototype`. Any other value, one of the host without that chain included, is
 * answered with no.
 */
export function isMadeByHost(value: object): boolean {
  let current: object | null = value;
  for (let depth = 0; depth < 64; depth++) {
    try {
      current = ObjectGetPrototypeOf(current) as object | null;
    } catch {
      return false;
    }
    if (current === null) return false;
    if (current === HostObjectPrototype) return true;
  }
  return false;
}

/** What a script is told when it calls a function through a value of the host that is not known to be the host's */
export const NOT_PROVIDED_MESSAGE = 'Only a function that the host provided can be called here';

const FunctionPrototypeToString = Function.prototype.toString;
const NATIVE_TEXT_START = 'function ';
const NATIVE_TEXT_END = '() { [native code] }';

/** The name the engine gives a function without source, in the text it has for it; undefined for any other function. */
function nativeName(fn: object): string | undefined {
  let text: string;
  try {
    text = ReflectApply(FunctionPrototypeToString, fn, []) as string;
  } catch {
    return undefined;
  }
  return text.startsWith(NATIVE_TEXT_START) && text.endsWith(NATIVE_TEXT_END)
    ? text.slice(NATIVE_TEXT_START.length, -NATIVE_TEXT_END.length)
    : undefined;
}

/**
 * The name of a built-in function of another realm of the host, undefined for any other value.
 *
 * The built-in functions of the host's own realm are known by identity. A host also passes values it
 * made in another realm (a `vm` context, a test environment), and those have the same methods as other
 * functions. The engine's text for such a function names it, and no code can change that text.
 */
function builtinNameElsewhere(fn: unknown): string | undefined {
  return typeof fn === 'function' && !isMadeByHost(fn) ? nativeName(fn) : undefined;
}

/** Whether a function is a built-in of another realm of the host with one of these names. */
function isBuiltinElsewhere(fn: unknown, names: ReadonlySet<string>): boolean {
  const name = builtinNameElsewhere(fn);
  return name !== undefined && names.has(name);
}

const SOURCE_COMPILER_NAMES: ReadonlySet<string> = new Set([
  'Function',
  'AsyncFunction',
  'GeneratorFunction',
  'AsyncGeneratorFunction',
  'eval',
]);

/** Whether a value is one of the host's functions that compile source text (Function, eval, ...) */
export function isSourceCompiler(value: unknown): boolean {
  return SOURCE_COMPILERS.has(value) || isBuiltinElsewhere(value, SOURCE_COMPILER_NAMES);
}

/**
 * The methods of this realm's built-in prototypes (arrays, strings, numbers, dates, maps, sets,
 * promises, typed arrays, errors, iterators, and `Object.prototype`). `Function.prototype` is
 * deliberately excluded: `call`, `apply` and `bind` invoke their receiver, so a call through
 * them is a call into the host function itself.
 */
const BUILTIN_PROTOTYPES: readonly object[] = (() => {
  const typedArrays = [
    Int8Array,
    Uint8Array,
    Uint8ClampedArray,
    Int16Array,
    Uint16Array,
    Int32Array,
    Uint32Array,
    Float32Array,
    Float64Array,
    BigInt64Array,
    BigUint64Array,
  ];
  const arrayIteratorPrototype = ObjectGetPrototypeOf([][Symbol.iterator]());
  const prototypes: unknown[] = [
    Object.prototype,
    Array.prototype,
    String.prototype,
    Number.prototype,
    Boolean.prototype,
    Symbol.prototype,
    BigInt.prototype,
    Date.prototype,
    RegExp.prototype,
    Error.prototype,
    EvalError.prototype,
    RangeError.prototype,
    ReferenceError.prototype,
    SyntaxError.prototype,
    TypeError.prototype,
    URIError.prototype,
    Map.prototype,
    Set.prototype,
    WeakMap.prototype,
    WeakSet.prototype,
    Promise.prototype,
    ArrayBuffer.prototype,
    DataView.prototype,
    ObjectGetPrototypeOf(Uint8Array.prototype), // %TypedArray%.prototype
    ...typedArrays.map((TypedArray) => TypedArray.prototype),
    arrayIteratorPrototype,
    ObjectGetPrototypeOf(arrayIteratorPrototype), // %IteratorPrototype%
    ObjectGetPrototypeOf(new Map()[Symbol.iterator]()),
    ObjectGetPrototypeOf(new Set()[Symbol.iterator]()),
    ObjectGetPrototypeOf(''[Symbol.iterator]()),
  ];
  return prototypes.filter((prototype): prototype is object => prototype !== null && typeof prototype === 'object');
})();

const BUILTIN_PROTOTYPE_SET: WeakSet<object> = new WeakSet(BUILTIN_PROTOTYPES);

/**
 * Whether `prototype` is one of the built-in prototypes whose methods are not gated. The
 * validation of `globals` stops there when it walks the classes of a value: what lies beyond is
 * the language's own.
 */
export function isBuiltinPrototype(prototype: unknown): boolean {
  return typeof prototype === 'object' && prototype !== null && BUILTIN_PROTOTYPE_SET.has(prototype);
}

/**
 * Each built-in method with the prototypes it is an own property of: one as a rule, two for a
 * function the language shares (`toString` of arrays and of typed arrays is one function).
 */
const BUILTIN_METHOD_HOMES: WeakMap<object, object[]> = (() => {
  const homes = new WeakMap<object, object[]>();
  for (const prototype of BUILTIN_PROTOTYPES) {
    for (const key of ReflectOwnKeys(prototype)) {
      if (key === 'constructor') continue;
      const descriptor = ObjectGetOwnPropertyDescriptor(prototype, key);
      if (descriptor && typeof descriptor.value === 'function') {
        const known = homes.get(descriptor.value);
        if (!known) {
          homes.set(descriptor.value, [prototype]);
        } else if (!known.includes(prototype)) {
          known.push(prototype);
        }
      }
    }
  }
  return homes;
})();

/**
 * Whether `fn` is a method of a built-in prototype (see the module description). Such calls
 * operate on data and are not gated; every other host function is.
 */
export function isBuiltinMethod(fn: unknown): boolean {
  return (
    (typeof fn === 'function' || (typeof fn === 'object' && fn !== null)) && BUILTIN_METHOD_HOMES.has(fn as object)
  );
}

/** A built-in method that can make far more than it is called on, and what it is called on. */
export interface GrowingBuiltinMethod {
  readonly name: string;
  readonly of: 'list' | 'iterator' | 'helper' | 'text' | 'set' | 'function';
}

/** The methods of a list that make a longer list or a text. */
export const GROWING_LIST_METHODS = [
  'concat',
  'flat',
  'flatMap',
  'toSpliced',
  'join',
  'toString',
  'toLocaleString',
] as const;

/**
 * The built-in methods that make a longer list or a text (of a list, of a `String` object, `toArray`
 * of an iterator), the ones that add what another set yields to a copy of a `Set`, the items an
 * iterator helper has for whoever collects them, and `apply`. Read off
 * a value from `globals`, the sandbox realm's own does the work (see what `realmArrayAccountingSource`
 * in ./realm-memory answers with), so what is made is measured before it is made and counts toward
 * the memory limit of the script that asks for it.
 */
const GROWING_BUILTIN_METHODS: ReadonlyMap<unknown, GrowingBuiltinMethod> = (() => {
  const lists = Array.prototype as unknown as Record<string, unknown>;
  const typedArrays = ObjectGetPrototypeOf(Uint8Array.prototype) as Record<string, unknown>;
  const iterators = ObjectGetPrototypeOf(ObjectGetPrototypeOf([][Symbol.iterator]())) as Record<
    string | symbol,
    unknown
  >;
  const texts = String.prototype as unknown as Record<string, unknown>;
  const methods = new Map<unknown, GrowingBuiltinMethod>();
  const add = (prototype: Record<string, unknown>, of: GrowingBuiltinMethod['of'], names: readonly string[]): void => {
    for (const name of names) {
      if (typeof prototype[name] === 'function') methods.set(prototype[name], { name, of });
    }
  };
  add(lists, 'list', GROWING_LIST_METHODS);
  add(typedArrays, 'list', ['join', 'toLocaleString']);
  add(iterators, 'iterator', ['toArray']);
  methods.set(iterators[Symbol.iterator], { name: 'items', of: 'helper' });
  add(texts, 'text', GROWING_TEXT_METHODS);
  add(Set.prototype as unknown as Record<string, unknown>, 'set', ['union', 'symmetricDifference']);
  add(Function.prototype as unknown as Record<string, unknown>, 'function', ['apply']);
  return methods;
})();

const StringValueOf = String.prototype.valueOf;
const ArrayPrototypeJoin = Array.prototype.join;
const TypedArrayPrototypeJoin = (ObjectGetPrototypeOf(Uint8Array.prototype) as Uint8Array).join;
const SetSize = ObjectGetOwnPropertyDescriptor(Set.prototype, 'size')?.get as () => number;
/** The prototype of what `map`, `filter`, `flatMap`, `take` and `drop` of an iterator make. */
const IteratorHelperPrototype: unknown = (() => {
  const iterator = [][Symbol.iterator]() as unknown as { map?: (each: () => void) => object };
  return typeof iterator.map === 'function' ? ObjectGetPrototypeOf(iterator.map(() => undefined)) : undefined;
})();

/** `fn` as one of those methods, where `receiver` is a value of the kind it works on; undefined otherwise. */
export function growingBuiltinMethod(fn: unknown, receiver: unknown): GrowingBuiltinMethod | undefined {
  const method = GROWING_BUILTIN_METHODS.get(fn);
  if (method === undefined || receiver === null) return undefined;
  if (method.of === 'function') return typeof receiver === 'function' ? method : undefined;
  if (typeof receiver === 'object') return isOfKind(receiver, method) ? method : undefined;
  // A method of a text works on every primitive value
  return method.of === 'text' && receiver !== undefined && typeof receiver !== 'function' ? method : undefined;
}

function isOfKind(receiver: object, method: GrowingBuiltinMethod): boolean {
  switch (method.of) {
    case 'list':
      // (concat adds the values of an array, and anything else as one value)
      if (!ArrayIsArray(receiver) && (method.name === 'concat' || !ArrayBuffer.isView(receiver))) return false;
      // toString of a list is its join, whichever that is
      return method.name !== 'toString' || isBuiltinJoin((receiver as { join?: unknown }).join);
    case 'text':
      return textOf(receiver) !== undefined;
    case 'set':
      return isSet(receiver);
    case 'helper':
      return IteratorHelperPrototype !== undefined && ObjectGetPrototypeOf(receiver) === IteratorHelperPrototype;
    default:
      return true;
  }
}

function isBuiltinJoin(join: unknown): boolean {
  return join === ArrayPrototypeJoin || join === TypedArrayPrototypeJoin;
}

function isSet(value: object): boolean {
  try {
    ReflectApply(SetSize, value, []);
    return true;
  } catch {
    return false;
  }
}

/** The text a `String` object stands for. */
function textOf(value: unknown): string | undefined {
  try {
    return ReflectApply(StringValueOf, value, []) as string;
  } catch {
    return undefined;
  }
}

/** The built-in methods that answer with what was there before, or with something that shares its content. */
const ANSWERS_WITH_WHAT_IS_THERE: ReadonlySet<string> = new Set(
  (
    'at buffer charAt charCodeAt codePointAt find findLast get next pop reduce reduceRight reverse shift sort subarray ' +
    'substr substring toString trim trimEnd trimLeft trimRight trimStart valueOf'
  ).split(' '),
);
/** The getters of `byteLength`: asked in place of the value, so that no code of the host runs for a count */
const BYTE_LENGTHS = [ObjectGetPrototypeOf(Uint8Array.prototype) as object, ArrayBuffer.prototype].map(
  (prototype) => ObjectGetOwnPropertyDescriptor(prototype, 'byteLength')?.get as () => number,
);

function byteLengthOf(value: object): number {
  for (const byteLength of BYTE_LENGTHS) {
    try {
      return ReflectApply(byteLength, value, []) as number;
    } catch {
      // Neither a typed array nor a buffer
    }
  }
  return 0;
}

/** The slots of a list, or `undefined` for what is none, or a Proxy of the host that does not answer with a number */
function slotsOf(value: object): number | undefined {
  try {
    const slots: unknown = ArrayIsArray(value) ? value.length : undefined;
    return typeof slots === 'number' ? slots : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Bytes that a built-in method made of a list, a text or a collection of another realm, for the second
 * memory total of the script that called it (see ./handed-over): 0 for one that makes nothing of its own.
 * It does not throw: what a Proxy of the host throws belongs to the read of the script that meets it.
 */
export function sizeOfBuiltinResult(method: unknown, result: unknown): number {
  const name = typeof method === 'function' ? method.name : '';
  if (typeof result === 'string') {
    // (`toString` of a number, a BigInt or a list makes its text; a `slice` of a text is a part of it)
    return name === 'slice' || (name !== 'toString' && ANSWERS_WITH_WHAT_IS_THERE.has(name))
      ? 0
      : PRICES.text + result.length * 2;
  }
  if (result === null || typeof result !== 'object' || ANSWERS_WITH_WHAT_IS_THERE.has(name)) return 0;
  const slots = slotsOf(result);
  if (slots !== undefined) return PRICES.list + slots * 8;
  if (isSet(result)) return PRICES.made + (ReflectApply(SetSize, result, []) as number) * 16;
  return PRICES.other + byteLengthOf(result);
}

/**
 * The built-in prototypes `fn` is a method of, or undefined when it is not a built-in method
 * (see {@link isBuiltinMethod}). The membrane of the single VM runs such a method on a value of
 * the host that has one of them in its prototype chain.
 */
export function builtinMethodHomes(fn: unknown): readonly object[] | undefined {
  return typeof fn === 'function' || (typeof fn === 'object' && fn !== null)
    ? BUILTIN_METHOD_HOMES.get(fn as object)
    : undefined;
}

/**
 * The built-in methods that only read the value they are called on.
 *
 * A value passed in `globals` is the host's own object, shared by every execution of the enclave. The
 * membrane refuses assignments to it, and a built-in method that changes its receiver (`push`, `sort`,
 * `Map.prototype.set`, `Date.prototype.setTime`, ...) is the other way to write to it. So a script calls
 * the methods of this list on a value of the host, and no other built-in: a method that is not named
 * here is refused.
 *
 * Every method listed leaves its receiver as it is, with two exceptions. `next` and the other methods of
 * an iterator (`toArray`, `forEach`, `take`, ...) move the iterator they are called on, and its
 * `Symbol.dispose` closes it. The methods that run a regular expression may set its `lastIndex`; those
 * are refused on their own (see {@link isRegExpMatchMethod}).
 */
const READ_ONLY_BUILTIN_METHODS: WeakSet<object> = (() => {
  const methods = new WeakSet<object>();
  const add = (prototype: object, names: string, symbols: Array<symbol | undefined> = []): void => {
    for (const key of [...names.split(' '), ...symbols]) {
      // Not every engine has all of them
      const descriptor = key === undefined ? undefined : ObjectGetOwnPropertyDescriptor(prototype, key);
      if (descriptor && typeof descriptor.value === 'function') {
        methods.add(descriptor.value);
      }
    }
  };
  const { iterator, toPrimitive } = Symbol;
  const dispose = (Symbol as { dispose?: symbol }).dispose;
  const reading =
    'at entries every filter find findIndex findLast findLastIndex forEach includes indexOf join keys lastIndexOf ' +
    'map reduce reduceRight slice some toLocaleString toReversed toSorted toString values with';

  add(
    Object.prototype,
    'hasOwnProperty isPrototypeOf propertyIsEnumerable toLocaleString toString valueOf __lookupGetter__ __lookupSetter__',
  );
  add(Array.prototype, `${reading} concat flat flatMap toSpliced`, [iterator]);
  add(ObjectGetPrototypeOf(Uint8Array.prototype), `${reading} subarray`, [iterator]);
  add(Uint8Array.prototype, 'toBase64 toHex');
  add(Map.prototype, 'entries forEach get has keys values', [iterator]);
  add(
    Set.prototype,
    'difference entries forEach has intersection isDisjointFrom isSubsetOf isSupersetOf keys symmetricDifference ' +
      'union values',
    [iterator],
  );
  add(WeakMap.prototype, 'get has');
  add(WeakSet.prototype, 'has');
  add(ArrayBuffer.prototype, 'slice');
  add(
    DataView.prototype,
    'getBigInt64 getBigUint64 getFloat16 getFloat32 getFloat64 getInt8 getInt16 getInt32 getUint8 getUint16 getUint32',
  );
  add(
    Date.prototype,
    'getDate getDay getFullYear getHours getMilliseconds getMinutes getMonth getSeconds getTime getTimezoneOffset ' +
      'getUTCDate getUTCDay getUTCFullYear getUTCHours getUTCMilliseconds getUTCMinutes getUTCMonth getUTCSeconds ' +
      'getYear toDateString toGMTString toISOString toJSON toLocaleDateString toLocaleString toLocaleTimeString ' +
      'toString toTimeString toUTCString valueOf',
    [toPrimitive],
  );
  add(RegExp.prototype, 'exec test toString', [
    Symbol.match,
    Symbol.matchAll,
    Symbol.replace,
    Symbol.search,
    Symbol.split,
  ]);
  add(
    String.prototype,
    'anchor at big blink bold charAt charCodeAt codePointAt concat endsWith fixed fontcolor fontsize includes indexOf ' +
      'isWellFormed italics lastIndexOf link localeCompare match matchAll normalize padEnd padStart repeat replace ' +
      'replaceAll search slice small split startsWith strike sub substr substring sup toLocaleLowerCase ' +
      'toLocaleUpperCase toLowerCase toString toUpperCase toWellFormed trim trimEnd trimLeft trimRight trimStart valueOf',
    [iterator],
  );
  add(Number.prototype, 'toExponential toFixed toLocaleString toPrecision toString valueOf');
  add(Boolean.prototype, 'toString valueOf');
  add(Symbol.prototype, 'toString valueOf', [toPrimitive]);
  add(BigInt.prototype, 'toLocaleString toString valueOf');
  add(Error.prototype, 'toString');
  add(Promise.prototype, 'catch finally then');

  const iterators = [[], new Map(), new Set(), ''].map((source): object => ObjectGetPrototypeOf(source[iterator]()));
  for (const prototype of iterators) add(prototype, 'next');
  add(
    ObjectGetPrototypeOf(iterators[0]), // %IteratorPrototype%
    'drop every filter find flatMap forEach map reduce some take toArray',
    [iterator, dispose],
  );
  return methods;
})();

/**
 * The methods that change their receiver, of types that are not among the built-in prototypes above. A type is
 * looked up as a global: not every engine or platform has all of them.
 */
const OTHER_MUTATING_METHODS: ReadonlySet<unknown> = (() => {
  const methods = new Set<unknown>();
  const add = (type: string, names: RegExp): void => {
    const prototype = (globalThis as unknown as Record<string, { prototype?: object } | undefined>)[type]?.prototype;
    for (const key of prototype ? ReflectOwnKeys(prototype) : []) {
      const method: unknown = ObjectGetOwnPropertyDescriptor(prototype as object, key)?.value;
      if (key !== 'constructor' && typeof method === 'function' && names.test(String(key))) methods.add(method);
    }
  };
  add('SharedArrayBuffer', /^grow$/);
  add('DisposableStack', /./);
  add('AsyncDisposableStack', /./);
  add('Buffer', /^(?:fill|swap\d+|write\w*|\w+Write)$/);
  add('URLSearchParams', /^(?:append|delete|set|sort)$/);
  return methods;
})();

/** The names of the built-in methods that are not in the list above, for the ones of another realm */
const MUTATING_BUILTIN_NAMES: ReadonlySet<string> = (() => {
  const names = new Set<string>();
  const reading = new Set<string>();
  for (const method of OTHER_MUTATING_METHODS) {
    const name = nativeName(method as object);
    if (name) names.add(name);
  }
  for (const prototype of BUILTIN_PROTOTYPES) {
    for (const key of ReflectOwnKeys(prototype)) {
      const method: unknown = ObjectGetOwnPropertyDescriptor(prototype, key)?.value;
      if (key === 'constructor' || typeof method !== 'function') continue;
      const name = nativeName(method);
      if (name !== undefined) (READ_ONLY_BUILTIN_METHODS.has(method) ? reading : names).add(name);
    }
  }
  // A name of both kinds says nothing
  for (const name of reading) names.delete(name);
  return names;
})();

/**
 * Whether `fn` is a built-in method that a script may not call on a value of the host, because it
 * changes its receiver or is not known to leave it alone (see {@link READ_ONLY_BUILTIN_METHODS}): a
 * method of the host's realm, or the same one of another realm of the host.
 */
export function isMutatingBuiltinMethod(fn: unknown): boolean {
  return isOwnMutatingBuiltinMethod(fn) || (!isBuiltinMethod(fn) && isBuiltinElsewhere(fn, MUTATING_BUILTIN_NAMES));
}

/** {@link isMutatingBuiltinMethod} for the methods this package knows by identity: the ones of the realm it runs in. */
export function isOwnMutatingBuiltinMethod(fn: unknown): boolean {
  if (fn === undefined || fn === null) return false;
  return OTHER_MUTATING_METHODS.has(fn) || (isBuiltinMethod(fn) && !READ_ONLY_BUILTIN_METHODS.has(fn as object));
}

/**
 * The built-in methods that run a regular expression in the HOST realm when they are called on a
 * value passed in `globals`:
 *
 * - of `RegExp.prototype`, the ones that run the pattern: `test`, `exec`, and the ones the string
 *   methods call (`match`, `matchAll`, `replace`, `search`, `split` with the expression as
 *   argument). A regular expression passed in `globals` is the host's own object. Run from the
 *   sandbox it matches a text the script chooses with a pattern the script did not have to get
 *   past the validator or the realm's own rules, on the host's `RegExp.prototype`; and a match
 *   with the `g` or `y` flag writes `lastIndex` on the host's object, which the next execution
 *   reads.
 * - of `String.prototype`, the ones that compile their argument into a pattern: `match`,
 *   `matchAll` and `search`. A string is passed as a primitive and has the sandbox realm's
 *   methods; a boxed `String` is an object of the host, and on it these would compile and run a
 *   pattern the script chooses with the host's `RegExp`.
 */
const REGEXP_MATCH_METHODS: WeakSet<object> = (() => {
  const methods = new WeakSet<object>();
  const add = (prototype: object, keys: Array<string | symbol>): void => {
    for (const key of keys) {
      const descriptor = ObjectGetOwnPropertyDescriptor(prototype, key);
      if (descriptor && typeof descriptor.value === 'function') {
        methods.add(descriptor.value);
      }
    }
  };
  add(RegExp.prototype, ['test', 'exec', Symbol.match, Symbol.matchAll, Symbol.replace, Symbol.search, Symbol.split]);
  add(String.prototype, ['match', 'matchAll', 'search']);
  return methods;
})();

const REGEXP_MATCH_NAMES: ReadonlySet<string> = new Set([
  'test',
  'exec',
  'match',
  'matchAll',
  'search',
  ...['match', 'matchAll', 'replace', 'search', 'split'].map((name) => `[Symbol.${name}]`),
]);

/**
 * Whether `fn` is a built-in method that runs a regular expression (see {@link REGEXP_MATCH_METHODS}),
 * of the host's realm or of another realm of the host.
 */
export function isRegExpMatchMethod(fn: unknown): boolean {
  return isOwnRegExpMatchMethod(fn) || (!isBuiltinMethod(fn) && isBuiltinElsewhere(fn, REGEXP_MATCH_NAMES));
}

/** {@link isRegExpMatchMethod} for the methods this package knows by identity: the ones of the realm it runs in. */
export function isOwnRegExpMatchMethod(fn: unknown): boolean {
  return (
    (typeof fn === 'function' || (typeof fn === 'object' && fn !== null)) && REGEXP_MATCH_METHODS.has(fn as object)
  );
}

const ObjectPrototypeToLocaleString = Object.prototype.toLocaleString;
const FUNCTION_TEXT_NAMES: ReadonlySet<string> = new Set(['toString', 'toLocaleString']);

/**
 * Whether `fn` is a built-in method that answers with the source text of the function it is
 * called on: `Function.prototype.toString`, and `Object.prototype.toLocaleString`, which calls
 * the `toString` of its receiver. Those of another realm of the host as well. Asked for a receiver
 * that is a function.
 */
export function isFunctionTextMethod(fn: unknown): boolean {
  return (
    fn === FunctionPrototypeToString ||
    fn === ObjectPrototypeToLocaleString ||
    isBuiltinElsewhere(fn, FUNCTION_TEXT_NAMES)
  );
}

/** The getter of `stack` that a value has or inherits; undefined where `stack` is a data property or there is none. */
function stackGetter(value: object): unknown {
  let holder: object | null = value;
  for (let depth = 0; depth < 64 && holder !== null; depth++) {
    const own = ObjectGetOwnPropertyDescriptor(holder, 'stack');
    if (own) return own.get;
    holder = ObjectGetPrototypeOf(holder) as object | null;
  }
  if (holder !== null) throw new RangeError('Prototype chain too long');
  return undefined;
}

const ENGINE_STACK_GETTER = stackGetter(new Error());

/**
 * Whether the `stack` of a value of the host is the one the engine keeps for an error (or for an object that
 * `Error.captureStackTrace` was called on). A script reads that one as `undefined`, in both VMs. A `stack` that
 * the host defined itself, as data or with a getter of its own, is a property like any other.
 */
export function hasEngineStack(value: object): boolean {
  try {
    const getter = stackGetter(value);
    return getter !== undefined && (getter === ENGINE_STACK_GETTER || builtinNameElsewhere(getter) === '');
  } catch {
    // A value that cannot be asked
    return true;
  }
}

/** The longest function name {@link hostFunctionText} repeats */
const MAX_FUNCTION_NAME_LENGTH = 64;

/** Whether `name` is an identifier of letters, digits, `_` and `$` that a function text can carry. */
function isPlainIdentifier(name: string): boolean {
  if (name.length === 0 || name.length > MAX_FUNCTION_NAME_LENGTH) return false;
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    const letter = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
    const digit = c >= 48 && c <= 57;
    if (!letter && !(digit && i > 0)) return false;
  }
  return true;
}

/**
 * What a script gets for the text of a host function: the form the engine gives a function
 * without source, `function name() { [native code] }`.
 *
 * The source text of a function passed in `globals` is the host's code. A script may call the
 * function; no conversion of it to a string (`toString()`, `String()`, a template literal,
 * concatenation) gives that text. The name is the function's own `name` when that is a data
 * property holding a plain identifier (no getter of the host runs for it); otherwise the form
 * has no name.
 */
export function hostFunctionText(fn: unknown): string {
  let name = '';
  try {
    if (typeof fn === 'function') {
      const descriptor = ObjectGetOwnPropertyDescriptor(fn, 'name');
      const value: unknown = descriptor && 'value' in descriptor ? descriptor.value : undefined;
      if (typeof value === 'string' && isPlainIdentifier(value)) {
        name = value;
      }
    }
  } catch {
    // A function that cannot be asked has no name here
  }
  return `function ${name}() { [native code] }`;
}

/**
 * `text` without the source of the function `fn`: each occurrence is replaced by the fixed text.
 * For the message of an error a host function raised while it ran on `fn`: such a message may
 * quote the value the function ran on.
 */
export function withoutFunctionSource(text: string, fn: unknown): string {
  if (typeof fn !== 'function') return text;
  let source: string;
  try {
    source = ReflectApply(FunctionPrototypeToString, fn, []) as string;
  } catch {
    return text;
  }
  return source.length > 0 && text.includes(source) ? text.split(source).join(hostFunctionText(fn)) : text;
}

/** What a write to a value from `globals` throws, in both VMs. */
export const HOST_VALUE_READ_ONLY_MESSAGE = 'Values provided by the host are read-only in the sandbox';

/** What a script is told when it runs a regular expression of the host */
export const HOST_REGEXP_MESSAGE =
  'A regular expression passed in globals cannot be run in the sandbox, ' +
  'and a pattern cannot be run on a String object passed in globals. ' +
  'Read its source and flags (or the text), or pass a function that does the matching.';

/** Default `maxGlobalFunctionCalls` is this many times `maxToolCalls`. */
export const DEFAULT_GLOBAL_FUNCTION_CALLS_PER_TOOL_CALL = 10;

const DEFAULT_MAX_PAYLOAD_BYTES = 5 * 1024 * 1024;
const MAX_ERROR_MESSAGE_LENGTH = 4096;
const MAX_ERROR_NAME_LENGTH = 128;

const UNSAFE_RESULT_MESSAGE =
  'Global function returned a value that cannot be passed into the sandbox ' +
  '(functions, symbols, and values beyond the sanitization depth or size limits are not allowed)';

const UNSAFE_ARGUMENT_MESSAGE =
  'Global function was called with a value that cannot be passed to the host ' +
  '(functions, symbols, and values beyond the sanitization depth or size limits are not allowed)';

/**
 * Effective cap on calls into host functions for an execution.
 */
export function resolveMaxGlobalFunctionCalls(config: {
  maxToolCalls?: number;
  maxGlobalFunctionCalls?: number;
}): number {
  const explicit = config.maxGlobalFunctionCalls;
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit >= 0) {
    return Math.floor(explicit);
  }
  const maxToolCalls =
    typeof config.maxToolCalls === 'number' && Number.isFinite(config.maxToolCalls) ? config.maxToolCalls : 100;
  return Math.max(0, Math.floor(maxToolCalls)) * DEFAULT_GLOBAL_FUNCTION_CALLS_PER_TOOL_CALL;
}

type GlobalCallOutcome = { ok: true; json?: string } | { ok: false; name: string; message: string };

interface ResultLimits {
  maxDepth: number;
  maxProperties: number;
  maxPayloadBytes: number;
}

function resultLimits(context: ExecutionContext): ResultLimits {
  const { config } = context;
  return {
    maxDepth: config.maxSanitizeDepth,
    maxProperties: config.maxSanitizeProperties,
    maxPayloadBytes: config.toolBridge?.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES,
  };
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

/**
 * Name and message of a host error, as strings only.
 *
 * @param receiver What the function ran on: when that is a function, its source is taken out of
 *   the message (see {@link withoutFunctionSource}).
 */
function failure(error: unknown, receiver?: unknown): GlobalCallOutcome {
  let name = 'Error';
  let message = 'Global function call failed';
  try {
    if (error && typeof error === 'object') {
      const rawName = (error as { name?: unknown }).name;
      const rawMessage = (error as { message?: unknown }).message;
      if (typeof rawName === 'string' && rawName) name = rawName;
      if (typeof rawMessage === 'string' && rawMessage) message = rawMessage;
    } else if (typeof error === 'string' && error) {
      message = error;
    }
  } catch {
    // A throwing getter on a hostile error keeps the defaults.
  }
  return {
    ok: false,
    name: truncate(withoutFunctionSource(name, receiver), MAX_ERROR_NAME_LENGTH),
    message: truncate(withoutFunctionSource(message, receiver), MAX_ERROR_MESSAGE_LENGTH),
  };
}

function jsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  return value;
}

function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

/** Sanitize a host return value like a tool result and serialize it for the sandbox. */
function encodeResult(value: unknown, limits: ResultLimits): GlobalCallOutcome {
  if (value === undefined) return { ok: true };

  let json: string | undefined;
  try {
    const sanitized = sanitizeValue(value, {
      maxDepth: limits.maxDepth,
      maxProperties: limits.maxProperties,
      allowDates: false,
      allowErrors: true,
    });
    json = JsonStringify(sanitized, jsonReplacer);
  } catch {
    return { ok: false, name: 'GlobalFunctionError', message: UNSAFE_RESULT_MESSAGE };
  }

  if (json === undefined) return { ok: true };
  if (utf8ByteLength(json) > limits.maxPayloadBytes) {
    return {
      ok: false,
      name: 'GlobalFunctionError',
      message: `Global function result exceeds maximum size (${limits.maxPayloadBytes} bytes)`,
    };
  }
  return { ok: true, json };
}

function isThenable(value: unknown): boolean {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false;
  try {
    return typeof (value as { then?: unknown }).then === 'function';
  } catch {
    return false;
  }
}

/**
 * Returns the object behind a sandbox-side wrapper, for reading a builtin's internal slots (the
 * single VM's secure proxy wraps the script's `Date`s). See `SanitizeOptions.unwrap`.
 */
export type UnwrapSandboxValue = (value: object) => object;

/**
 * Copy the script's arguments into plain host data, the way tool arguments are copied.
 *
 * A host function must never be handed a live script value. Whatever the function does with one runs
 * script code inside the host: reading a property runs a getter or a Proxy trap, and returning or
 * awaiting it makes the host's promise machinery call the script's `then` with the host's own
 * resolving functions, from which the host `Function` constructor is one property read away. After
 * this copy the function sees null-prototype objects, arrays, primitives and host `Date`s only; a
 * function or a symbol among the arguments is refused.
 */
function sanitizeArguments(args: unknown, limits: ResultLimits, unwrap?: UnwrapSandboxValue): unknown[] {
  if (!ArrayIsArray(args)) return [];
  const sanitized = sanitizeValue(args, {
    maxDepth: limits.maxDepth,
    maxProperties: limits.maxProperties,
    allowDates: true,
    allowErrors: true,
    unwrap,
  });
  return ArrayIsArray(sanitized) ? sanitized : [];
}

/** Call a host function and encode its outcome; never throws. */
function invokeGlobalFunction(
  fn: unknown,
  thisArg: unknown,
  args: unknown,
  limits: ResultLimits,
  context: ExecutionContext,
  unwrap?: UnwrapSandboxValue,
): GlobalCallOutcome | Promise<GlobalCallOutcome> {
  if (typeof fn !== 'function') {
    return { ok: false, name: 'TypeError', message: 'Global is not a function' };
  }
  if (isSourceCompiler(fn)) {
    return { ok: false, name: 'TypeError', message: SOURCE_COMPILER_MESSAGE };
  }

  let safeArgs: unknown[];
  try {
    safeArgs = sanitizeArguments(args, limits, unwrap);
  } catch {
    return { ok: false, name: 'TypeError', message: UNSAFE_ARGUMENT_MESSAGE };
  }

  // Not started unless it has room to finish and to hand back what it returns (./stack-reserve).
  // Asked here, after the arguments are copied and right before the call, so that the answer
  // holds for the function itself, whatever lies between the script and this frame.
  // The copy ran the getters of the script: the run can be over since, and starts nothing then.
  let room = false;
  let over = false;
  try {
    over = context.aborted;
    room = hasHostStackReserve();
  } catch {
    // No room even to ask
  }
  if (over) {
    return { ok: false, name: 'Error', message: 'Execution aborted' };
  }
  if (!room) {
    return { ok: false, name: 'RangeError', message: STACK_EXHAUSTED_MESSAGE };
  }

  const activity = context.hostActivity;
  let result: unknown;
  try {
    // In the async context of the caller of run(), not in the script's (see ./async-context)
    result = activity?.inHostContext
      ? activity.inHostContext(() => ReflectApply(fn, thisArg, safeArgs))
      : ReflectApply(fn, thisArg, safeArgs);
  } catch (error: unknown) {
    return failure(error, thisArg);
  }

  if (isThenable(result)) {
    // In flight until it settles: a script waiting for it at the deadline is waiting for the host
    const end = activity?.begin();
    return Promise.resolve(result).then(
      (value) => {
        end?.();
        return encodeResult(value, limits);
      },
      (error: unknown) => {
        end?.();
        return failure(error, thisArg);
      },
    );
  }

  return encodeResult(result, limits);
}

function toEnvelope(outcome: GlobalCallOutcome): string {
  if (outcome.ok) {
    return outcome.json === undefined ? '{"v":1,"ok":true}' : `{"v":1,"ok":true,"value":${outcome.json}}`;
  }
  return JsonStringify({ v: 1, ok: false, error: { name: outcome.name, message: outcome.message } });
}

/**
 * Host side of the double VM's global-function gate.
 *
 * The parent VM enforces the abort check, `maxGlobalFunctionCalls` and the rate limit, then calls
 * this with the host function, the receiver and the arguments. The result is a JSON envelope
 * (`{ v: 1, ok: true, value }` or `{ v: 1, ok: false, error: { name, message } }`), or a Promise
 * of one when the function returned a thenable; the parent VM parses it in its own realm.
 */
export function createHostGlobalFunctionInvoker(
  context: ExecutionContext,
): (fn: unknown, thisArg: unknown, args: unknown) => string | Promise<string> {
  const limits = resultLimits(context);
  return (fn, thisArg, args) => {
    const outcome = invokeGlobalFunction(fn, thisArg, args, limits, context);
    return outcome instanceof Promise ? outcome.then(toEnvelope) : toEnvelope(outcome);
  };
}

/**
 * Functions from the sandbox realm the single-VM gate uses to re-create values there.
 */
export interface SandboxRealmBridge {
  /** The sandbox realm's `JSON.parse` */
  parseJson(json: string): unknown;
  /** Wrap a host promise in a sandbox-realm promise that settles the same way */
  adoptPromise(promise: Promise<unknown>): unknown;
}

/** A secure-proxy `callGate`: decides which calls are gated and runs them. */
export interface GlobalFunctionCallGate {
  /** Whether a call to `target` goes through the gate */
  gates(target: unknown): boolean;
  /** Run a gated call; returns a sandbox-safe value. Refuses a function that is not known to be the host's */
  call(target: unknown, thisArg: unknown, args: unknown[]): unknown;
  /**
   * Told of every object or function of the host that came out of `holder` (a property, or what a built-in
   * method returned) or, without a holder, that code of the host handed to a function of the script: what
   * the host provided stays known as the host's.
   */
  read(holder: object | undefined, member: object): void;
}

/** Ask the context's `beforeGlobalCall`; what it throws reaches the script as a safe error */
function refuseByPolicy(context: ExecutionContext): void {
  if (!context.beforeGlobalCall) return;
  let refusal = 'Global function policy refused the call';
  try {
    if (context.beforeGlobalCall() === true) return;
  } catch (error: unknown) {
    refusal = error instanceof Error ? error.message : refusal;
  }
  throw createSafeError(refusal);
}

/**
 * Gate for host functions called from the single-VM sandbox (the secure proxy's `callGate`).
 *
 * Refuses calls once the execution is aborted or `maxGlobalFunctionCalls` is spent, sanitizes the
 * return value like a tool result and re-creates it in the sandbox realm (a promise becomes a
 * sandbox-realm promise), and turns host errors into safe errors.
 *
 * Only a function that is known to be the host's is run, on the copies made for it: one that the
 * host passed in `globals` or that came out of such a value (a script cannot write there), or one
 * whose prototype chain says so ({@link isMadeByHost}). Any other function is refused. The same goes for
 * the receiver: one that is not known to be the host's is left out.
 *
 * @param returned Called when such a function has returned, or thrown
 */
export function createGlobalFunctionGate(
  context: ExecutionContext,
  realm: SandboxRealmBridge,
  unwrap?: UnwrapSandboxValue,
  returned?: () => void,
): GlobalFunctionCallGate {
  const limits = resultLimits(context);
  const max = resolveMaxGlobalFunctionCalls(context.config);
  let calls = 0;

  const provided = new WeakSet<object>();
  for (const value of Object.values(context.config.globals ?? {})) {
    if (value !== null && (typeof value === 'object' || typeof value === 'function')) provided.add(value);
  }

  const isHostValue = (value: unknown): boolean =>
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    (provided.has(value) || isMadeByHost(value));

  const settle = (outcome: GlobalCallOutcome): unknown => {
    if (!outcome.ok) {
      throw createSafeError(outcome.message, outcome.name);
    }
    return outcome.json === undefined ? undefined : realm.parseJson(outcome.json);
  };

  return {
    gates: (target) => !isBuiltinMethod(target),
    read: (holder, member) => {
      if (holder === undefined || provided.has(holder)) provided.add(member);
    },
    call: (target, thisArg, args) => {
      refuseWhenOver(context);
      if (typeof target !== 'function' || !isHostValue(target)) {
        throw createSafeError(NOT_PROVIDED_MESSAGE, 'TypeError');
      }
      calls++;
      if (calls > max) {
        throw createSafeError(globalFunctionLimitMessage(max));
      }
      refuseByPolicy(context);

      const receiver = isHostValue(thisArg) ? thisArg : undefined;
      const outcome = invokeGlobalFunction(target, receiver, args, limits, context, unwrap);
      returned?.();
      if (outcome instanceof Promise) {
        return realm.adoptPromise(outcome.then(settle));
      }
      return settle(outcome);
    },
  };
}
