// file: libs/core/src/interpreter/interpreter.ts
//
// A small, dependency-free, runtime-agnostic tree-walking interpreter for
// AgentScript — Enclave's INDEPENDENT sandbox (no QuickJS, no WASM, no node:vm,
// no vm2). The interpreter IS the security boundary: untrusted code can only do
// what is implemented here. It never calls host `eval`/`Function`, never exposes
// host globals, and blocks the prototype-escape keys (`__proto__`, `constructor`,
// `prototype`). A step budget interrupts runaway/infinite loops (the thing a
// same-isolate `new Function` cannot do).
//
// Input is the ESTree AST produced by `acorn` (the same parser the AST guard
// uses) for already-transformed AgentScript: an `async function __ag_main()`
// wrapper whose body calls `await __safe_callTool(name, args)`.
//
// The values a script works with are ordinary objects of the HOST realm: there
// is no second realm to hide behind. What keeps a script inside the sandbox is
// therefore decided here, operation by operation:
//
// - a property is only ever read or written by a STRING key that is not one of
//   the blocked keys, so no symbol and no prototype link is reachable;
// - only data the script owns (plain objects and arrays that are not frozen) can
//   be changed; functions, the globals and everything else are read-only;
// - `new` and `instanceof` work for the constructors the host registered and for
//   nothing else;
// - whatever a script catches is its own thrown value or a plain copy of an
//   error, never a host Error object (which carries a host stack);
// - the engine never calls a function for a script: data of a script holds no function under
//   a name the engine looks up by itself (to convert a value, to serialize it, to await it), so
//   whatever runs for a script runs where the script wrote a call, with the checks of a call;
// - what a script can call is listed: its own functions, the functions the host provides as
//   globals, and the methods of the values it holds (arrays, strings, numbers, booleans,
//   BigInts, dates, objects), each on its own kind of value. A built-in the list does not know
//   is refused, and an engine built-in is handed a function only where it keeps it as data: a
//   callback is always called by the interpreter;
// - every promise an interpreted function returns has a rejection handler, so a
//   call nobody awaits cannot become an unhandled rejection of the host process;
// - every loop the interpreter runs on a script's behalf counts against the step budget, and
//   so does what a built-in works through for it, in proportion: a step is not worth more
//   because its operands are large. The clock is read as the steps go by and before every
//   built-in or host function starts, so a script that only computes ends at its deadline;
//   a search whose cost is the product of two lengths is made in pieces, between which both
//   are checked;
// - a BigInt is bounded in size, and what it holds and what working on it costs are counted
//   like the rest (the engine itself would let one value take 128 MB);
// - what evaluation allocates is charged to the host's budget. A text is
//   charged in full when it is made; the one exception is a variable that is appended to
//   (`s += x`), which is charged for what is appended until its value is read for anything
//   that could keep it or look into it, and in full then.

import type * as ESTree from 'estree';

import {
  expressionText,
  notDestructurableText,
  notIterableText,
  notReadableText,
  notSearchableText,
  notWritableText,
  valueText,
} from './error-text';
import type { PatternSource } from './error-text';
import { Turns } from './turns';
import { MAX_BIGINT_BITS } from '../memory-tracker';

/**
 * Keys that must never be readable/writable — they bridge to host intrinsics.
 * Beyond the obvious prototype-escape trio, the four legacy
 * `Object.prototype` accessor methods are blocked: `o.__lookupGetter__('__proto__')`
 * returns the real `__proto__` getter, and `.call(o)` then hands back the HOST
 * `Object.prototype` (and likewise `Array`/`Function` prototypes) — a
 * prototype-pollution + intrinsic-mutation escape that the string-key blocks
 * above do NOT catch (the dangerous string is the method's argument, not the
 * accessed key). AgentScript never legitimately needs these.
 */
const BLOCKED_KEYS = new Set([
  '__proto__',
  'prototype',
  'constructor',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
]);

/**
 * The key of no property. The key guard (`guardComputedMemberKeys`) gives it to a read or a `delete` it
 * refuses without throwing; it is never used on a value (see `evalMemberTarget`).
 */
export const REFUSED_KEY = Symbol('refused key');

/** Whether a property key is one a script may never use. */
export function isBlockedKey(key: string): boolean {
  return key === '__proto__' || BLOCKED_KEYS.has(key);
}

/** Refuse a key a script may never use. Called where a property is written or deleted. */
function assertKeyAllowed(key: string): void {
  if (isBlockedKey(key)) throw new InterpreterError(`Forbidden property access: ${key}`);
}

/**
 * Read a property under a key the script chose. The key is checked here, at the read, whatever the
 * caller checked before: `__proto__` of any object, and what the other blocked keys lead to, is a
 * prototype the whole process shares, and a value read here can become the target of a write.
 */
function readProperty(object: unknown, key: string): unknown {
  if (key === '__proto__' || BLOCKED_KEYS.has(key)) throw new InterpreterError(`Forbidden property access: ${key}`);
  return (object as Record<string, unknown>)[key];
}

/**
 * Names under which the engine looks for a function on a value and calls it by itself: to turn
 * the value into a text or a number (`toString`, `valueOf`), into JSON (`toJSON`, and for a date
 * `toISOString`), into the text of a locale (`toLocaleString`, for every item of an array), or
 * to wait for it (`then`, wherever a value passes an `await`).
 */
const ENGINE_CALLED_KEYS = new Set(['then', 'toString', 'valueOf', 'toJSON', 'toLocaleString', 'toISOString']);

/** Whether the engine calls a function it finds under this name, without a call in the script. */
export function isEngineCalledKey(key: string): boolean {
  return ENGINE_CALLED_KEYS.has(key);
}

/**
 * Refuse to store a function where the engine would call it by itself. Such a call is not a
 * call of the script: it gets none of the checks of a call, a function of the script that is
 * called that way is not awaited, and a value with a `then` function is waited for wherever it
 * is evaluated. Data of a script therefore never holds a function under one of those names (an
 * array neither under `join`, which the engine calls for the text of an array). Any other
 * value may be stored there, and the conversions every object inherits keep working.
 *
 * @throws InterpreterError when `value` is a function and `key` is such a name
 */
export function assertStorable(target: unknown, key: string, value: unknown): void {
  if (typeof value !== 'function') return;
  if (ENGINE_CALLED_KEYS.has(key) || (key === 'join' && Array.isArray(target))) {
    throw new InterpreterError(
      `A function cannot be stored under '${key}': the sandbox runs a function only where the script calls it`,
    );
  }
}

/**
 * Max length any single string-amplifying native op (`repeat`/`padStart`/
 * `padEnd`) may PRODUCE. These allocate in one step, so they're invisible to the
 * instruction budget — without this cap a script can OOM the V8 isolate well
 * within `maxSteps` (e.g. `'x'.repeat(5e8)`, or a short loop of `.repeat(5e7)`).
 * 1 MB is far above any legitimate AgentScript need.
 */
const MAX_STRING_OP_LENGTH = 1_000_000;

/**
 * Longest text one conversion may produce: `join`, `'' + array`, a template literal, an array
 * given to a built-in function that expects text or a number, a text that is normalized or
 * encoded (the budget still applies).
 */
export const MAX_JOIN_LENGTH = 16_000_000;

/** Deepest nesting of arrays that is followed when an array is turned into text */
const MAX_TEXT_NESTING = 64;

/** Most array items one conversion to text looks at before it is refused as too large */
const MAX_TEXT_ITEMS = 8_000_000;

/**
 * Longest array a script may make in one step: by assigning an index or `length`, or by
 * spreading. An array of a billion holes costs nothing to make and a lot to `join`.
 */
export const MAX_ARRAY_LENGTH = 1_000_000;

/** Steps between two looks at the clock while a script computes */
const CLOCK_CHECK_STEPS = 256;

/** How many steps a script gets to finish with what the host delivered, whatever the clock says */
const DELIVERY_GRACE_STEPS = 10_000;

/** What a slot of an array is charged */
export const SLOT_BYTES = 8;

/** What a member of an object is charged */
export const MEMBER_BYTES = 16;

/** What a `[key, value]` pair is charged: the slots of its array */
export const PAIR_BYTES = 2 * SLOT_BYTES;

/** What a function a script can hold is charged when it is made */
const FUNCTION_BYTES = 32;

/** What the variables of a call or a block are charged when a function first holds them: this, and each variable */
const SCOPE_BYTES = 16;
const VARIABLE_BYTES = 16;

/** What a call holds until it returns, in the units above: this, its variables, and each level it is nested */
const CALL_BYTES = 320;
const LEVEL_BYTES = 80;

/** The nodes that take a level: the parts of a program that can wait for something inside them */
const LEVELS = /(?:Statement|Declaration|Expression|TemplateLiteral|Pattern)$/;

/** What the unfinished calls of a run may hold together before they are charged */
const UNCHARGED_CALL_BYTES = 16 * 1024;

/**
 * What a built-in may work through for one step of the budget: chars it reads or compares, items
 * it goes through. A step of a script is about a tenth of a microsecond; the engine's own loops
 * are a few hundred to a few thousand times faster per char, and this is on the generous side,
 * so that ordinary work on large values stays far from the budget.
 */
const WORK_PER_STEP = 16_384;

/** The work of a slot of an array that the interpreter itself goes through: an eighth of a step */
const SLOT_WORK = WORK_PER_STEP / 8;

/** A char a built-in writes counts as this many chars read: it is copied, often converted first */
const WRITE_WORK = 8;

/** Comparing texts by the rules of a locale costs this many times a plain comparison */
const LOCALE_COMPARE_WORK = 64;

/**
 * The most one piece of a text search may cost in the worst case: chars of the text it covers
 * times chars of what is searched for. The engine's search can need that many comparisons for a
 * text that nearly matches everywhere.
 */
const SEARCH_PIECE_WORK = 2 ** 20;

/** Searching an array for a text longer than this is done item by item (each comparison can read all of it) */
const LONG_SEARCH_TEXT = 64;

/** The most a built-in call that cannot be made in pieces may have to work through in the worst case */
const MAX_CALL_WORK = 2 ** 33;

/** The decimal digits of the largest BigInt, with a sign */
const MAX_BIGINT_DIGITS = Math.ceil(MAX_BIGINT_BITS * Math.log10(2)) + 1;

/** A BigInt of up to this many bits is like a number: neither charged nor counted as work */
const WORD_BITS = 64;

/** Work per bit of a BigInt that is multiplied, divided or made */
const BIGINT_WORK = 64;

/** Work per bit of a BigInt that is written as decimal text, or per char of a text it is read from */
const BIGINT_TEXT_WORK = 1024;

/** The operators that compare, and convert a text operand to the kind of the other one */
const COMPARISONS = new Set(['==', '!=', '<', '<=', '>', '>=']);

/** The bits of a BigInt, without its sign. */
function bitsOf(value: bigint): number {
  // Hexadecimal is the one form the engine writes in time proportional to the size
  const hex = value.toString(16);
  const start = value < 0n ? 1 : 0;
  return (hex.length - start - 1) * 4 + (32 - Math.clz32(Number.parseInt(hex[start], 16)));
}

function bigIntTooLarge(): InterpreterError {
  return new InterpreterError(`A BigInt cannot be larger than ${MAX_BIGINT_BITS} bits`);
}

/**
 * String methods that do not go through their receiver: they read a char or its start or end,
 * cut it without copying, or build on it. What they make is counted as what they write.
 */
const CONSTANT_STRING_METHODS = new Set([
  'at',
  'charAt',
  'charCodeAt',
  'codePointAt',
  'valueOf',
  'toString',
  'slice',
  'substring',
  'substr',
  'concat',
  'startsWith',
  'endsWith',
  'padStart',
  'padEnd',
  'repeat',
]);

/** Array methods that work at the end of their receiver, copy a part of it or hand out an iterator */
const CONSTANT_ARRAY_METHODS = new Set(['at', 'push', 'pop', 'slice', 'keys', 'values', 'entries']);

/** String methods that look for a text in a text */
const TEXT_SEARCHES = new Set(['indexOf', 'lastIndexOf', 'includes', 'split', 'replace', 'replaceAll']);

/** Array methods that look for a value among the items */
const ARRAY_SEARCHES = new Set(['indexOf', 'lastIndexOf', 'includes']);

/** What {@link Interpreter.searchInPieces} answers for a call it leaves to the engine */
const NOT_SEARCHED = Symbol('not searched');

/** Array methods that take a callback the interpreter must `await`. */
const HIGHER_ORDER_ARRAY_METHODS = new Set([
  'map',
  'flatMap',
  'filter',
  'forEach',
  'some',
  'every',
  'find',
  'findIndex',
  'findLast',
  'findLastIndex',
  'reduce',
  'reduceRight',
  'sort',
  'toSorted',
]);

const FunctionProtoCall: unknown = Function.prototype.call;
const FunctionProtoApply: unknown = Function.prototype.apply;
const FunctionProtoBind: unknown = Function.prototype.bind;
const FunctionProtoToString = Function.prototype.toString;
const ArrayProtoToLocaleString: unknown = Array.prototype.toLocaleString;
const StringProtoIndexOf = String.prototype.indexOf;

/** The methods of a built-in prototype, with their names. A name no script may use is no method here. */
function methodsOf(prototype: object): ReadonlyMap<unknown, string> {
  const methods = new Map<unknown, string>();
  for (const name of Object.getOwnPropertyNames(prototype)) {
    if (isBlockedKey(name)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
    if (descriptor && typeof descriptor.value === 'function') methods.set(descriptor.value, name);
  }
  return methods;
}

// A script reaches a built-in method as a value (`[].join`, `''.repeat`) and can call it through
// `call`, `apply`, `bind` or a variable. What a call may do is therefore decided by WHICH function
// is called, never by how the call is written.
const ARRAY_METHODS = methodsOf(Array.prototype);
const STRING_METHODS = methodsOf(String.prototype);

/** The other kinds of value a script holds whose methods it may call */
type ValueKind = 'Number' | 'Boolean' | 'BigInt' | 'Date' | 'Object';

interface KindMethod {
  kind: ValueKind;
  name: string;
}

/** The methods of the other built-in prototypes, each with the kind of value it belongs to. */
const OTHER_METHODS: ReadonlyMap<unknown, KindMethod> = (() => {
  const prototypes: Array<[ValueKind, object]> = [
    ['Number', Number.prototype],
    ['Boolean', Boolean.prototype],
    ['BigInt', BigInt.prototype],
    ['Date', Date.prototype],
    ['Object', Object.prototype],
  ];
  const methods = new Map<unknown, KindMethod>();
  for (const [kind, prototype] of prototypes) {
    for (const [method, name] of methodsOf(prototype)) {
      if (!methods.has(method)) methods.set(method, { kind, name });
    }
  }
  return methods;
})();

/**
 * The value a method of each kind works on. The methods of `Object.prototype` take any value,
 * except `valueOf`: on a primitive it returns an object that wraps it, a kind of value a script
 * has no other way to make and that nothing here measures as what it holds.
 */
const RECEIVERS: Readonly<Record<ValueKind, { noun: string; accepts(receiver: unknown, name: string): boolean }>> = {
  Number: { noun: 'a number', accepts: (receiver) => typeof receiver === 'number' },
  Boolean: { noun: 'a boolean', accepts: (receiver) => typeof receiver === 'boolean' },
  BigInt: { noun: 'a BigInt', accepts: (receiver) => typeof receiver === 'bigint' },
  Date: { noun: 'a date', accepts: (receiver) => receiver instanceof Date },
  Object: {
    noun: 'an object',
    accepts: (receiver, name) =>
      name !== 'valueOf' || (receiver !== null && (typeof receiver === 'object' || typeof receiver === 'function')),
  },
};

/**
 * `next` of the iterator that `values()`, `keys()` and `entries()` of an array return. It is the
 * one method of an iterator a script may call: the interpreter goes through an iterator itself
 * (`for…of`, a spread, a destructuring), and whatever else an engine puts on its iterators
 * (methods that take a callback among them) is not on the list.
 */
const ARRAY_ITERATOR_NEXT: unknown = nextOf([].values());

/** `next` of every iterator a script can hold */
const ITERATOR_NEXT_METHODS = new Set([ARRAY_ITERATOR_NEXT, nextOf(new Set().values()), nextOf(new Map().values())]);

function nextOf(iterator: object): unknown {
  return (Object.getPrototypeOf(iterator) as { next?: unknown }).next;
}

const MapProtoEntries: unknown = Map.prototype.entries;

/** The methods whose iterator makes a `[key, value]` pair for each item */
const PAIR_METHODS = new Set<unknown>([Array.prototype.entries, Set.prototype.entries, MapProtoEntries]);

const PAIR_ITERATORS = new WeakSet<object>();

/** Declare that `iterator` makes a `[key, value]` pair for each item, or hands on those another one makes. */
export function handsOutPairs<T extends object>(iterator: T): T {
  PAIR_ITERATORS.add(iterator);
  return iterator;
}

/** Whether going through `iterable` makes a `[key, value]` pair for each item: a Map, or what `entries()` returns. */
export function makesPairs(iterable: unknown): boolean {
  if (typeof iterable !== 'object' || iterable === null) return false;
  return (
    PAIR_ITERATORS.has(iterable) || (iterable as { [Symbol.iterator]?: unknown })[Symbol.iterator] === MapProtoEntries
  );
}

/** What `iterable` yields, for a consumer that keeps it: a pair that is made on the way is charged first. */
export function chargedItems<T>(iterable: T, charge: (bytes: number) => void): T | Iterable<unknown> {
  return makesPairs(iterable) ? chargedPairs(iterable as Iterable<unknown>, charge) : iterable;
}

function* chargedPairs(iterable: Iterable<unknown>, charge: (bytes: number) => void): Generator<unknown> {
  for (const pair of iterable) {
    charge(PAIR_BYTES);
    yield pair;
  }
}

/** Functions this library puts on a value it hands to a script, rather than under a global name */
const LIBRARY_FUNCTIONS = new WeakSet<object>();

/** Declare that a script may call `fn` as a method of a value it holds (a method of its Set or Map). */
export function libraryMethod<F extends object>(fn: F): F {
  LIBRARY_FUNCTIONS.add(fn);
  return fn;
}

/**
 * The arguments an array method keeps as they are. Every other argument is a number or a text to
 * the engine, which converts whatever it is given.
 */
const ARRAY_DATA_ARGUMENTS: ReadonlyMap<string, (index: number) => boolean> = new Map<
  string,
  (index: number) => boolean
>([
  ['push', () => true],
  ['unshift', () => true],
  ['concat', () => true],
  ['includes', (index) => index === 0],
  ['indexOf', (index) => index === 0],
  ['lastIndexOf', (index) => index === 0],
  ['fill', (index) => index === 0],
  ['splice', (index) => index >= 2],
  ['toSpliced', (index) => index >= 2],
  ['with', (index) => index === 1],
  ['reduce', (index) => index === 1],
  ['reduceRight', (index) => index === 1],
]);

const ARRAY_DATA_FUNCTIONS = new WeakSet<object>();

/**
 * Declare that `fn` takes arrays as data and never converts one to text or to a number (the
 * engine does that to an array wherever it expects a primitive). Arrays given to any other
 * built-in or host function are measured first.
 */
export function takesArraysAsData<F extends object>(fn: F): F {
  ARRAY_DATA_FUNCTIONS.add(fn);
  return fn;
}

const ITEM_MAPPERS = new WeakSet<object>();

/** Declare that the interpreter calls the second argument of `fn` itself, for each item `fn` returns. */
export function mapsItems<F extends object>(fn: F): F {
  ITEM_MAPPERS.add(fn);
  return callsArgument(fn, 1);
}

/** The string methods that take a function for the replacement, as their second argument */
const REPLACE_METHODS = new Set(['replace', 'replaceAll']);

/** For the methods that call a function they are given and keep nothing of it: the place of that argument */
const CALLBACK_PLACES = new WeakMap<object, number>();
for (const [method, name] of ARRAY_METHODS) {
  if (HIGHER_ORDER_ARRAY_METHODS.has(name)) callsArgument(method as object, 0);
}
for (const [method, name] of STRING_METHODS) {
  if (REPLACE_METHODS.has(name)) callsArgument(method as object, 1);
}

/** Declare that `fn` calls its argument at `place` before it returns, and never holds it any longer. */
export function callsArgument<F extends object>(fn: F, place: number): F {
  CALLBACK_PLACES.set(fn, place);
  return fn;
}

/** What each match holds until a text with replacements is put together */
const MATCH_BYTES = 16;

const CONVERTED_ARGUMENTS = new WeakMap<object, number>();

/**
 * Declare that `fn` reads only its first `count` arguments (and may convert those to text or to
 * a number): an array among the others is not measured. For functions whose code is known to
 * ignore what it is given beyond that, such as the stand-ins of the standard globals; a script
 * hands such a function three arguments when it uses it as the callback of `map`.
 */
export function convertsArguments<F extends object>(fn: F, count: number): F {
  CONVERTED_ARGUMENTS.set(fn, count);
  return fn;
}

const ARGUMENT_CONVERSIONS = new WeakMap<object, (args: unknown[]) => unknown[]>();

/**
 * Declare how `fn` converts its arguments before it looks at them. The conversion is made once,
 * before the call is measured and charged, and `fn` is called with its result: what a bound was
 * checked with is what the function gets.
 */
export function convertsBeforeCall<F extends object>(fn: F, convert: (args: unknown[]) => unknown[]): F {
  ARGUMENT_CONVERSIONS.set(fn, convert);
  return fn;
}

const CALL_COSTS = new WeakMap<object, (args: readonly unknown[]) => number>();

/**
 * Declare what a call of `fn` may allocate beyond the value it returns, in bytes, from its
 * arguments. It is charged to the budget BEFORE the call: the engine builds the result in one
 * step, and what is charged afterwards has already been allocated.
 */
export function chargedBeforeCall<F extends object>(fn: F, cost: (args: readonly unknown[]) => number): F {
  CALL_COSTS.set(fn, cost);
  return fn;
}

interface TextMeasure {
  /** Chars written so far */
  length: number;
  /** Array items looked at so far */
  items: number;
  /** Arrays being converted: the engine writes nothing for one it is already converting */
  active: Set<unknown[]>;
  /** Text length of the functions seen */
  functions: Map<unknown, number>;
  /** Work the conversion needs beyond writing the chars (a BigInt is slow to write in decimal) */
  work: number;
}

function newTextMeasure(): TextMeasure {
  return { length: 0, items: 0, active: new Set(), functions: new Map(), work: 0 };
}

/** Upper bound of the text of one array item that is neither a string nor an array. */
function scalarTextLength(item: unknown, measure: TextMeasure): number {
  switch (typeof item) {
    case 'number':
    case 'boolean':
      return 32; // also covers a number in the longest locale format
    case 'bigint': {
      // From its size: writing it out to measure it would be the conversion itself
      const bits = bitsOf(item as bigint);
      if (bits > WORD_BITS) measure.work += bits * BIGINT_TEXT_WORK;
      return Math.ceil(bits * Math.log10(2)) + 2;
    }
    case 'function': {
      let length = measure.functions.get(item);
      if (length === undefined) {
        try {
          length = (FunctionProtoToString.call(item) as string).length;
        } catch {
          length = 0;
        }
        measure.functions.set(item, length);
      }
      return length;
    }
    case 'object': {
      if (isScriptError(item)) {
        const error = item as { name?: unknown; message?: unknown };
        return String(error.name).length + 2 + String(error.message).length;
      }
      return 96; // a date, or '[object Object]'
    }
    default:
      return 0; // a symbol cannot be converted at all
  }
}

/**
 * Add to `measure` the chars the engine writes when it converts `array` to text: the items,
 * `separatorLength` chars between them, and nested arrays joined by a comma. An array that is
 * reached twice is counted twice, because it is written twice. Stops once the limit is passed.
 */
function measureArrayText(array: unknown[], separatorLength: number, measure: TextMeasure, depth: number): void {
  if (depth > MAX_TEXT_NESTING) {
    measure.length = Number.POSITIVE_INFINITY;
    return;
  }
  measure.length += separatorLength * Math.max(0, array.length - 1);
  measure.active.add(array);
  for (let i = 0; i < array.length && measure.length <= MAX_JOIN_LENGTH; i++) {
    if (++measure.items > MAX_TEXT_ITEMS) {
      measure.length = Number.POSITIVE_INFINITY;
      break;
    }
    const item: unknown = array[i];
    if (typeof item === 'string') measure.length += item.length;
    else if (item === null || item === undefined) continue;
    else if (Array.isArray(item)) {
      if (!measure.active.has(item)) measureArrayText(item, 1, measure, depth + 1);
    } else measure.length += scalarTextLength(item, measure);
  }
  measure.active.delete(array);
}

/** Items of `array` after `flat(depth)`, or more than `limit`. */
function flatLength(array: unknown[], depth: number, limit: number, nesting = 0): number {
  if (nesting > MAX_TEXT_NESTING) return Number.POSITIVE_INFINITY;
  let count = 0;
  for (let i = 0; i < array.length && count <= limit; i++) {
    const item: unknown = array[i];
    if (depth >= 1 && Array.isArray(item)) count += flatLength(item, depth - 1, limit - count, nesting + 1);
    else count++;
  }
  return count;
}

const TEXT_TOO_LONG = `An array cannot be turned into a text of more than ${MAX_JOIN_LENGTH} chars`;

/**
 * Refuse arrays that the engine would turn into more text than a script may make in one step.
 * A built-in that converts its argument (`String(x)`, `Number(x)`, `x + ''`, a property key)
 * joins an array's items, and the items of the arrays inside it: an array that holds another one
 * many times is small in memory and huge as text.
 *
 * @returns The chars the arrays among `values` are as text (an upper bound; 0 without an array)
 * @throws InterpreterError when the text of the arrays among `values` is longer than the limit
 */
export function assertArrayTextWithinLimit(...values: unknown[]): number {
  let measure: TextMeasure | undefined;
  for (const value of values) {
    if (!Array.isArray(value)) continue;
    measure ??= newTextMeasure();
    measureArrayText(value, 1, measure, 0);
    if (measure.length > MAX_JOIN_LENGTH) throw new InterpreterError(TEXT_TOO_LONG);
  }
  return measure?.length ?? 0;
}

/** Thrown when the instruction budget is exceeded (interrupts infinite loops). */
export class StepLimitError extends Error {
  constructor(limit: number) {
    super(`Execution step limit exceeded (${limit})`);
    this.name = 'StepLimitError';
  }
}

/** Thrown when the deadline of a run passes while its script is computing. */
export class DeadlineError extends Error {
  constructor() {
    super('Execution deadline exceeded');
    this.name = 'TimeoutError';
  }
}

/** Thrown on an operation the interpreter refuses (a blocked key, a built-in it does not provide). */
export class InterpreterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InterpreterError';
  }
}

/**
 * What the callback of `reduce` returns when it returns its accumulator, or what it appended to
 * it: the text, and what is still owed for it (see `Slot.owed`). It goes from the function to
 * the `reduce` that called it and to nobody else: `reduce` hands the text to the next call of
 * the callback with what is owed, and pays it before it returns the result to the script. So a
 * text that is built with `reduce((text, item) => text + item, '')` costs what is appended, as
 * one that is built with `text += item` in a loop does.
 */
class AccumulatedText {
  constructor(
    readonly value: string,
    readonly owed: number,
  ) {}
}

// Internal non-error control-flow signals (return / break / continue / `?.`).
class ReturnSignal {
  constructor(readonly value: unknown) {}
}
/** Distinguishes a value thrown by the script from a host rejection reason. */
class ScriptThrown {
  constructor(readonly value: unknown) {}
}
class BreakSignal {}
class ContinueSignal {}
/** An optional chain met `null` or `undefined`: the whole chain is `undefined`. */
class ChainShortCircuit {}

function isControlSignal(value: unknown): boolean {
  return (
    value instanceof ReturnSignal ||
    value instanceof BreakSignal ||
    value instanceof ContinueSignal ||
    value instanceof ChainShortCircuit
  );
}

// ── Errors as a script sees them ─────────────────────────────────────────────

const SCRIPT_ERRORS = new WeakSet<object>();

/**
 * An error as script code holds it: a frozen object without a prototype that has a `name`, a
 * `message`, a `code` when there is one, and a `toString`. It is what `new Error()` makes in a
 * script and what a `catch` clause receives in place of a host Error object, whose `stack`
 * names host files.
 */
export function createScriptError(name: string, message: string, code?: string): object {
  const error = Object.create(null) as Record<string, unknown>;
  error['name'] = name;
  error['message'] = message;
  if (code !== undefined) error['code'] = code;
  const toString = function toString(): string {
    return message ? `${name}: ${message}` : name;
  };
  LIBRARY_FUNCTIONS.add(toString);
  Object.defineProperty(error, 'toString', { value: toString, enumerable: false });
  SCRIPT_ERRORS.add(error);
  return Object.freeze(error);
}

/** Whether a value is an error object made by {@link createScriptError}. */
export function isScriptError(value: unknown): boolean {
  return typeof value === 'object' && value !== null && SCRIPT_ERRORS.has(value);
}

/** What an error made by {@link createScriptError} is charged: its texts and its members. */
function scriptErrorBytes(error: Readonly<Record<string, string>>): number {
  let bytes = 0;
  for (const key of Object.keys(error)) bytes += MEMBER_BYTES + error[key].length * 2;
  return bytes;
}

/** The value of a `let` or `const` whose declaration has not run yet */
const UNINITIALIZED = Symbol('uninitialized');

/** A variable of a script. */
interface Slot {
  value: unknown;
  mutable: boolean;
  /**
   * Bytes that have not been charged for `value`, a text that was made by appending to the
   * variable: the engine links such a text to the one it was appended to, and writes it out as
   * a text of its own when something first looks into it. Whoever reads the variable for
   * anything that could do that, or could keep the value, pays this first (see `Scope.get`).
   */
  owed: number;
}

/** A lexical scope with a parent chain and per-binding const protection. */
class Scope {
  /** Made for the first variable: many scopes have none */
  private vars: Map<string, Slot> | undefined = undefined;
  /**
   * How many calls deep the code of this scope runs: 0 for the program, and for the body of a
   * function one more than where it was called from. A block inside has the depth around it.
   */
  readonly depth: number;
  /** Charges what is still owed for the value of a variable that is read */
  private readonly settle: (bytes: number) => void;
  /**
   * In the body of a callback that `reduce` called with a text: the name of the parameter that
   * holds it. A block inside has the name around it; a function inside does not.
   */
  accumulator: string | undefined;
  /** Whether a function made in this scope or one inside it can read its variables later: they are charged then */
  captured = false;

  constructor(
    private readonly parent?: Scope,
    depth?: number,
    settle?: (bytes: number) => void,
  ) {
    this.depth = depth ?? parent?.depth ?? 0;
    this.settle = settle ?? parent?.settle ?? ((): void => undefined);
  }

  child(): Scope {
    const scope = new Scope(this);
    scope.accumulator = this.accumulator;
    return scope;
  }

  /** The scope of one call of a function defined in this scope, running `depth` calls deep. */
  activation(depth: number): Scope {
    return new Scope(this, depth);
  }

  /** Mark this scope, and the scopes around it, as held by a function, and charge the ones that were not. */
  capture(): void {
    const bytes = this.hold();
    if (bytes > 0) this.settle(bytes);
  }

  private hold(): number {
    if (this.captured) return 0;
    this.captured = true;
    return SCOPE_BYTES + (this.vars?.size ?? 0) * VARIABLE_BYTES + (this.parent?.hold() ?? 0);
  }

  private add(name: string, slot: Slot): void {
    this.vars ??= new Map();
    if (this.captured && !this.vars.has(name)) this.settle(VARIABLE_BYTES);
    this.vars.set(name, slot);
  }

  /** A scope beside this one with a copy of its variables: the next pass of a `for (let …)` loop. */
  copy(): Scope {
    const scope = new Scope(this.parent);
    scope.accumulator = this.accumulator;
    for (const [name, slot] of this.vars ?? []) scope.add(name, { ...slot });
    return scope;
  }

  declare(name: string, value: unknown, mutable: boolean): void {
    this.add(name, { value, mutable, owed: 0 });
  }

  /** Reserve the names a block declares: until the declaration runs, using one is an error. */
  hoist(names: readonly string[]): void {
    for (const name of names) this.add(name, { value: UNINITIALIZED, mutable: true, owed: 0 });
  }

  has(name: string): boolean {
    return (this.vars?.has(name) ?? false) || (this.parent?.has(name) ?? false);
  }

  /**
   * The variable as it is stored, or nothing when there is none. For the few readers that
   * neither keep its value nor look into a text (its length, whether it is empty, appending to
   * it): everything else reads through {@link get}.
   */
  slot(name: string): Slot | undefined {
    return this.vars?.get(name) ?? this.parent?.slot(name);
  }

  /** The variable as it is stored, which has to exist and to have a value. */
  initialized(name: string): Slot {
    const slot = this.slot(name);
    if (!slot) throw new ReferenceError(`${name} is not defined`);
    if (slot.value === UNINITIALIZED) throw new ReferenceError(`Cannot access '${name}' before initialization`);
    return slot;
  }

  /** The value of a variable, for any use: what is still owed for it is charged first. */
  get(name: string): unknown {
    const slot = this.initialized(name);
    if (slot.owed > 0) {
      const owed = slot.owed;
      slot.owed = 0;
      this.settle(owed);
    }
    return slot.value;
  }

  set(name: string, value: unknown): void {
    this.append(name, value, 0);
  }

  /** Assign a variable a text that was appended to its value, with what a reader still owes for it. */
  append(name: string, value: unknown, owed: number): void {
    const slot = this.initialized(name);
    if (!slot.mutable) throw new TypeError('Assignment to constant variable.');
    slot.value = value;
    slot.owed = owed;
  }
}

function boundNames(pattern: ESTree.Pattern): string[] {
  switch (pattern.type) {
    case 'Identifier':
      return [pattern.name];
    case 'AssignmentPattern':
      return boundNames(pattern.left);
    case 'RestElement':
      return boundNames(pattern.argument);
    case 'ArrayPattern':
      return pattern.elements.flatMap((element) => (element ? boundNames(element) : []));
    case 'ObjectPattern':
      return pattern.properties.flatMap((property) =>
        boundNames(property.type === 'RestElement' ? property : property.value),
      );
    default:
      return [];
  }
}

const LEXICAL_NAMES = new WeakMap<ESTree.Statement[], readonly string[]>();

/** The names the `let` and `const` statements of a block declare, read from the program once. */
function lexicalNames(body: ESTree.Statement[]): readonly string[] {
  let names = LEXICAL_NAMES.get(body);
  if (names === undefined) {
    names = body.flatMap((statement) =>
      statement.type === 'VariableDeclaration' && statement.kind !== 'var'
        ? statement.declarations.flatMap((declaration) => boundNames(declaration.id))
        : [],
    );
    LEXICAL_NAMES.set(body, names);
  }
  return names;
}

/** The scope the statements of a block run in: one of their own when they declare something. */
function blockScope(body: ESTree.Statement[], scope: Scope): Scope {
  const declares = body.some(({ type }) => type === 'VariableDeclaration' || type === 'FunctionDeclaration');
  return declares ? scope.child() : scope;
}

/** The arrow functions that were found to be called in place (see {@link calledInPlace}) */
const CALLED_IN_PLACE = new WeakSet<ESTree.Node>();

/**
 * The arrow function a call calls in place: one that is written there, `((a) => a + 1)(x)`, or one
 * that such a function ends by returning, `((a) => (b) => a + b)(x)(y)`. A `+=` can be rewritten to
 * either. The script has no name for it and gets it nowhere as a value, so nothing holds it once
 * the call has returned.
 */
function calledInPlace(callee: ESTree.Node): ESTree.ArrowFunctionExpression | undefined {
  if (callee.type === 'ArrowFunctionExpression') return callee;
  if (callee.type !== 'CallExpression' || callee.callee.type !== 'ArrowFunctionExpression') return undefined;
  const { body } = callee.callee;
  const last = body.type === 'BlockStatement' ? body.body[body.body.length - 1] : undefined;
  const returned = last?.type === 'ReturnStatement' ? last.argument : body;
  return returned?.type === 'ArrowFunctionExpression' ? returned : undefined;
}

/** The statements of a function, and what they consist of: where a `var` can be declared */
const STATEMENTS = /^(?:\w+Statement|VariableDeclaration|SwitchCase|CatchClause)$/;

/** The statements that have a scope of their own, and those whose body has one besides */
const SCOPED = /^(?:Block|Switch|For|ForOf|ForIn)Statement$/;
const LOOPS = /^(?:For|ForOf|ForIn|While|DoWhile)Statement$/;

/** The names `var` declares in one scope of a function, and how many variables it holds with those around it */
interface VarScope {
  names: Set<string>;
  around?: VarScope;
  held: number;
}

/**
 * How many variables the parameters and the `var` declarations of a function make, whichever
 * statement declares them. Each name counts once for the whole function. Blocks inside one another
 * that declare the same name have a variable each: where that makes more, those are counted.
 */
function variablesOf(fn: FunctionNode): number {
  const all = new Set(fn.params.flatMap(boundNames));
  const scopes: VarScope[] = [];
  const open = (names: Set<string>, around?: VarScope): VarScope => {
    const scope = { names, around, held: 0 };
    scopes.push(scope);
    return scope;
  };
  const pending: Array<{ node: ESTree.Node; scope: VarScope }> = [];
  const outermost = open(new Set(all));
  if (fn.body.type === 'BlockStatement') {
    for (const node of fn.body.body) pending.push({ node, scope: outermost });
  }
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { node } = next;
    if (!STATEMENTS.test(node.type)) continue;
    if (node.type === 'VariableDeclaration' && node.kind === 'var') {
      for (const name of node.declarations.flatMap(({ id }) => boundNames(id))) {
        all.add(name);
        next.scope.names.add(name);
      }
    }
    const scope = SCOPED.test(node.type) ? open(new Set(), next.scope) : next.scope;
    const body = LOOPS.test(node.type) ? (node as ESTree.WhileStatement).body : undefined;
    for (const child of childrenOf(node)) {
      pending.push({ node: child, scope: child === body ? open(new Set(), scope) : scope });
    }
  }
  let most = all.size;
  // A scope comes after the one around it
  for (const scope of scopes) {
    scope.held = scope.names.size + (scope.around?.held ?? 0);
    most = Math.max(most, scope.held);
  }
  return most;
}

const HELD_BY_CALL = new WeakMap<FunctionNode, number>();

/**
 * What a call of a function holds until it returns, at most: along the way to the innermost
 * expression, the variables in scope, the arguments of the calls and what each level takes.
 */
function heldByCall(fn: FunctionNode): number {
  const known = HELD_BY_CALL.get(fn);
  if (known !== undefined) return known;
  let most = 0;
  const pending: Array<{ node: ESTree.Node; around: number }> = [];
  const visit = (nodes: ESTree.Node[], around: number): void => {
    for (const node of nodes) pending.push({ node, around });
  };
  visit([...fn.params, fn.body], CALL_BYTES + variablesOf(fn) * VARIABLE_BYTES);
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { node, around } = next;
    const bytes = around + (LEVELS.test(node.type) ? LEVEL_BYTES : 0) + heldByNode(node);
    most = Math.max(most, bytes);
    // A function inside runs in calls of its own
    if (/Function/.test(node.type)) continue;
    // `a + b + c` is worked out in one place, however long it is
    if (isSum(node) && isSum(node.left)) {
      visit([node.left], around);
      visit([node.right], bytes);
    } else visit(childrenOf(node), bytes);
  }
  HELD_BY_CALL.set(fn, most);
  return most;
}

/**
 * What a node takes beyond its level while what is inside it runs: the variables it declares, or
 * the arguments of a call. Those of a `var` are counted with the function (see {@link variablesOf}).
 */
function heldByNode(node: ESTree.Node): number {
  switch (node.type) {
    case 'BlockStatement':
      return lexicalNames(node.body).length * VARIABLE_BYTES;
    case 'SwitchStatement':
      return node.cases.flatMap(({ consequent }) => lexicalNames(consequent)).length * VARIABLE_BYTES;
    case 'ForStatement':
      return node.init?.type === 'VariableDeclaration' ? lexicalNames([node.init]).length * VARIABLE_BYTES : 0;
    case 'ForOfStatement':
    case 'ForInStatement':
      return node.left.type === 'VariableDeclaration' ? lexicalNames([node.left]).length * VARIABLE_BYTES : 0;
    case 'CatchClause':
      return node.param ? boundNames(node.param).length * VARIABLE_BYTES : 0;
    case 'CallExpression':
      return heldInPlace(node.callee) + node.arguments.length * SLOT_BYTES;
    case 'NewExpression':
      return node.arguments.length * SLOT_BYTES;
    case 'MemberExpression':
      // The object and the member are worked out in two steps
      return LEVEL_BYTES;
    default:
      return 0;
  }
}

/** What a function that is called in place takes until the call returns: itself, and the variables of the call that returned it. */
function heldInPlace(callee: ESTree.Node): number {
  if (!calledInPlace(callee)) return 0;
  if (callee.type !== 'CallExpression') return FUNCTION_BYTES;
  const returning = callee.callee as ESTree.ArrowFunctionExpression;
  const lexical = returning.body.type === 'BlockStatement' ? lexicalNames(returning.body.body).length : 0;
  return FUNCTION_BYTES + SCOPE_BYTES + (variablesOf(returning) + lexical) * VARIABLE_BYTES;
}

function isSum(node: ESTree.Node): node is ESTree.BinaryExpression {
  return node.type === 'BinaryExpression' && node.operator === '+';
}

function childrenOf(node: ESTree.Node): ESTree.Node[] {
  return Object.values(node)
    .flat()
    .filter((value): value is ESTree.Node => typeof (value as ESTree.Node | null)?.type === 'string');
}

/** The operands that `node` appends to the variable `name` when it is `name + a + b…`, in order. */
function appendedTo(name: string, node: ESTree.Expression): ESTree.Expression[] | undefined {
  const operands: ESTree.Expression[] = [];
  let first: ESTree.Expression | ESTree.PrivateIdentifier = node;
  while (first.type === 'BinaryExpression' && first.operator === '+') {
    operands.push(first.right);
    first = first.left;
  }
  if (operands.length === 0 || first.type !== 'Identifier' || first.name !== name) return undefined;
  return operands.reverse();
}

export interface InterpreterOptions {
  /** Identifiers + values available to the script (e.g. Math, JSON, __safe_callTool). */
  globals: Record<string, unknown>;
  /** Max evaluated nodes before aborting (interrupts infinite loops). */
  maxSteps: number;
  /**
   * How deep calls may nest: a call counts from where it is made to where it returns, along the
   * chain of calls it belongs to. A callback counts as a call of the function that invokes it,
   * so the tasks of one `parallel` batch each continue the chain that started the batch and do
   * not add up.
   */
  maxCallDepth: number;
  /**
   * How many calls of the whole execution may be unfinished at once, over all its chains: the
   * ones that are running and the ones waiting for something they await. This bounds what the
   * waiting calls hold. Default: {@link DEFAULT_MAX_PENDING_CALLS}.
   */
  maxPendingCalls?: number;
  /** Optional cancellation. */
  signal?: AbortSignal;
  /**
   * The time, as `Date.now()` gives it, from which the run is over. The interpreter reads the
   * clock every few hundred steps and before every built-in or host function it calls, and ends
   * the run with a {@link DeadlineError} once the time has come. A signal alone cannot do that:
   * the timer behind it does not fire while a script computes.
   */
  deadline?: number;
  /**
   * What `new` may be applied to: for each such global, the function that builds the value from
   * the arguments. `new` on anything else is refused.
   */
  constructors?: ReadonlyMap<unknown, (args: unknown[]) => unknown>;
  /** What may stand on the right of `instanceof`, with the test it performs. */
  instanceChecks?: ReadonlyMap<unknown, (value: unknown) => boolean>;
  /**
   * Called with an estimate, in bytes, of what an evaluation step allocated (a string, an array,
   * an object literal). Throws when the host's budget is used up; that error ends the run and
   * cannot be caught by the script.
   */
  charge?: (bytes: number) => void;
  /** Whether the host keeps the run open past the deadline for what it has in flight; it then ends the run itself */
  pastDeadline?: () => boolean;
  /** Called as each statement starts, with the steps taken so far including its own; a throw ends the run */
  onStatement?: (statement: ESTree.Statement, step: number) => void;
}

/** Thrown when the `onStatement` hook throws: the run ends with it */
export class StatementHookError extends Error {
  readonly code = 'STATEMENT_HOOK_FAILED';
  constructor() {
    super('The onStatement hook threw');
    this.name = 'StatementHookError';
  }
}

/** What a member expression resolves to. */
interface MemberTarget {
  object: unknown;
  key: string;
}

/** Something that can be read and assigned: a variable or a member. */
interface Reference {
  get(): unknown;
  set(value: unknown): void;
}

/** Unfinished calls an execution may have at once, when the host sets no `maxPendingCalls`. */
export const DEFAULT_MAX_PENDING_CALLS = 4096;

type PatternMode = 'const' | 'let' | 'assign';

type FunctionNode = ESTree.FunctionDeclaration | ESTree.ArrowFunctionExpression | ESTree.FunctionExpression;

function ignoreRejection(): void {
  // Deliberately empty: see makeFunction
}

/**
 * Evaluate a parsed AgentScript program. Returns the resolved value of the
 * `__ag_main()` invocation (or the program's last value if no main wrapper).
 */
export class Interpreter {
  private steps = 0;
  /** Calls that have not returned: the running ones and the ones waiting on an `await` */
  private pendingCalls = 0;
  /** What they hold (see {@link heldByCall}), and the most they were charged for so far */
  private pendingBytes = 0;
  private chargedPendingBytes = UNCHARGED_CALL_BYTES;
  /**
   * The depth of whatever is making a call right now, for the function of the script that call
   * starts. A function of the script is a host function too, and a built-in, `parallel` or a
   * bound function invokes it without saying how deep it is: it reads this as it starts, in the
   * same synchronous step as the call, and runs one deeper. Set by {@link withCallerDepth} for
   * the synchronous part of a call only; a call that is waiting does not hold it, which is what
   * keeps the depth of one chain apart from the depth of another. 0 when the host itself calls.
   */
  private callerDepth = 0;
  private readonly maxPendingCalls: number;
  private readonly globals: Record<string, unknown>;
  /**
   * What is owed for the text `reduce` is handing to its callback, for that function to read as
   * it starts (in the same synchronous step, like {@link callerDepth}); otherwise nothing.
   */
  private accumulatorOwed: number | undefined;
  /** The step count at which the clock is read next */
  private nextClockCheck = CLOCK_CHECK_STEPS;
  /** What built-ins worked through that has not made a full step yet (see {@link work}) */
  private workDone = 0;
  /** The error that ended the run (step budget, deadline, abort, allocation budget); set once, never caught */
  private fatal: unknown;
  private reportFatal: (error: unknown) => void = () => undefined;
  /** Settles with the error that ended the run as soon as it does, while tasks of a parallel() may still wait */
  readonly fatalError = new Promise<unknown>((settle) => {
    this.reportFatal = settle;
  });
  /** Which chain of calls runs now */
  private readonly turns = new Turns();
  /** The step count until which the clock is not read: the script was just delivered something */
  private graceEnds = 0;
  /** What an async function or a host promise failed with: a rejection, not a throw */
  private readonly rejections = new WeakSet<object>();
  private readonly interpretedFunctions = new WeakSet<object>();
  /** The functions the host provides: the globals, their members, and what `bind` made of them */
  private readonly provided = new WeakSet<object>();
  private readonly errorCopies = new WeakMap<object, object>();
  /** BigInt literals of the program that were found to be within the size a BigInt may have */
  private readonly checkedLiterals = new WeakSet<object>();

  constructor(private readonly options: InterpreterOptions) {
    this.globals = options.globals;
    this.maxPendingCalls = options.maxPendingCalls ?? DEFAULT_MAX_PENDING_CALLS;
    this.provide(this.globals, 2);
  }

  /**
   * Remember the functions among the properties of `holder`, `depth` levels down: a global
   * (`parseInt`) or a member of one (`Math.max`, a method of a tool namespace). Read from the
   * property itself, so that nothing of the host runs for it. An array holds data.
   */
  private provide(holder: unknown, depth: number): void {
    if (holder === null || (typeof holder !== 'object' && typeof holder !== 'function') || Array.isArray(holder))
      return;
    for (const name of Object.getOwnPropertyNames(holder)) {
      const descriptor = Object.getOwnPropertyDescriptor(holder, name);
      if (!descriptor || !('value' in descriptor)) continue;
      const value: unknown = descriptor.value;
      if (typeof value === 'function') this.provided.add(value);
      if (depth > 1) this.provide(value, depth - 1);
    }
  }

  /**
   * Call a function for a script, with the checks that apply to a call the script writes itself.
   * For a host helper that is handed a callback: `fn` may be a function of the script, or a
   * built-in or host function the script passed along.
   */
  async call(fn: unknown, args: unknown[]): Promise<unknown> {
    try {
      return await this.callCallback(fn, args);
    } catch (thrown) {
      // This is the boundary where a script callback returns to a host helper. Expose values the
      // script threw, while keeping arbitrary host rejection objects out of helper diagnostics.
      if (thrown instanceof ScriptThrown) throw thrown.value;
      if (!(thrown instanceof Error)) throw new InterpreterError('Host operation failed');
      throw thrown;
    }
  }

  /**
   * {@link call} for a method of a value the script holds (`forEach` of its Set or Map): what the
   * callback throws reaches the script's `catch` as it was thrown.
   */
  async callCallback(fn: unknown, args: unknown[]): Promise<unknown> {
    // A helper that is still going when the run has been ended starts nothing more for the script
    if (this.fatal !== undefined) throw this.fatal;
    if (typeof fn !== 'function') throw new TypeError(`${valueText(fn)} is not a function`);
    // The call continues the chain of the helper that makes it, one call deeper, when the helper
    // makes it while its own call is starting (`parallel` starts every task that way). A call a
    // helper makes later, after an `await`, starts a chain of its own.
    if (this.interpretedFunctions.has(fn)) return await (fn as (...a: unknown[]) => unknown)(...args);
    return await this.callFunction(fn, undefined, args, this.callerDepth);
  }

  /** Run the calls of a `parallel` batch: each starts once the one before it waits; the first failure is thrown. */
  async runBatch(calls: ReadonlyArray<{ fn: unknown; args: unknown[] }>): Promise<unknown[]> {
    const depth = this.callerDepth;
    const results: Array<Promise<unknown>> = [];
    for (const { fn, args } of calls) {
      const thrown: unknown[] = [];
      const call = async (): Promise<unknown> => {
        try {
          return await this.withCallerDepth(depth, () => this.callCallback(fn, args));
        } catch (reason) {
          if (!this.rejections.has(reason as object)) thrown.push(reason);
          throw reason;
        }
      };
      const { result } = await this.turns.start(call);
      if (thrown.length > 0) throw thrown[0];
      results.push(result);
    }
    return this.turns.waitFor(Promise.all(results));
  }

  /** Wait for the host while the other calls of a batch run; what was asked in time may be used past the deadline. */
  async waitForHost<T>(pending: Promise<T>): Promise<T> {
    const { deadline, pastDeadline } = this.options;
    const wasAskedInTime = pastDeadline !== undefined && deadline !== undefined && Date.now() < deadline;
    try {
      return await this.turns.waitFor(pending);
    } finally {
      if (wasAskedInTime) this.graceEnds = this.steps + DELIVERY_GRACE_STEPS;
    }
  }

  /** Number of AST nodes evaluated so far (for execution stats). */
  get stepCount(): number {
    return this.steps;
  }

  async run(program: ESTree.Program): Promise<unknown> {
    try {
      const root = new Scope(undefined, 0, (bytes) => this.charge(bytes));
      // Hoist function + var/const declarations so `__ag_main` is callable.
      for (const stmt of program.body) {
        if (stmt.type === 'FunctionDeclaration' && stmt.id) {
          root.declare(stmt.id.name, this.makeFunction(stmt, root), false);
        }
      }
      let last: unknown;
      for (const stmt of program.body) {
        if (stmt.type === 'FunctionDeclaration') continue; // already hoisted
        // Script-mode (no ES modules) → body items are statements/directives.
        last = await this.execStatement(stmt as ESTree.Statement, root);
      }
      // The transform wraps user code in `async function __ag_main()`. Invoke it.
      if (root.has('__ag_main')) {
        const main = root.get('__ag_main');
        if (typeof main === 'function') return await (main as (...a: unknown[]) => unknown)();
      }
      return last;
    } catch (thrown) {
      // What ended the run, wherever it arrived from (a failure inside a parallel() task arrives as the batch's)
      if (this.fatal !== undefined) throw this.fatal;
      // Outside the interpreter, preserve the normal result of an uncaught script throw.
      if (thrown instanceof ScriptThrown) throw thrown.value;
      throw thrown;
    }
  }

  /**
   * End the run from outside: whatever of the script is still going (a callback waiting for a
   * tool call, a run that timed out while it waited) stops at its next step or its next call,
   * whichever comes first. The host calls this when the execution has returned, so that no
   * script code runs and no host function is called after it.
   */
  stop(): void {
    if (this.fatal === undefined) this.fatal = new InterpreterError('Execution ended');
  }

  /**
   * Charge an allocation that a runtime helper of the host made for the script (the helpers a
   * transformed `+` or template literal calls). The budget is one budget wherever it is asked:
   * a refusal ends the run here as it does for what the interpreter charges itself, and no
   * `catch` or `finally` of the script runs after it.
   */
  chargeAllocation(bytes: number): void {
    this.charge(bytes);
  }

  /** End the run with an error no `catch` of the script can stop. */
  private end(error: unknown): never {
    if (this.fatal === undefined) {
      this.fatal = error;
      this.reportFatal(error);
    }
    throw this.fatal;
  }

  private tick(): void {
    if (this.fatal !== undefined) throw this.fatal;
    if (this.options.signal?.aborted && !this.options.pastDeadline?.()) {
      this.end(new InterpreterError('Execution aborted'));
    }
    if (++this.steps > this.options.maxSteps) this.end(new StepLimitError(this.options.maxSteps));
    if (this.steps >= this.nextClockCheck) this.checkClock();
  }

  private reportStatement(node: ESTree.Statement): void {
    try {
      this.options.onStatement?.(node, this.steps);
    } catch {
      this.end(new StatementHookError());
    }
    // The hook's time is the run's: the deadline is read after it, not some steps later
    this.checkClock();
  }

  /** End the run when its deadline has passed. */
  private checkClock(): void {
    this.nextClockCheck = this.steps + CLOCK_CHECK_STEPS;
    if (this.steps < this.graceEnds) return;
    const deadline = this.options.deadline;
    if (deadline !== undefined && Date.now() >= deadline) this.end(new DeadlineError());
  }

  /**
   * Count what a built-in works through for the script, in chars or items: the engine does it
   * in one step of its own, however large the operands are. {@link WORK_PER_STEP} units are a
   * step of the budget, and the clock is read whenever that adds a step.
   */
  private work(units: number): void {
    if (!(units > 0)) return;
    this.workDone += units;
    if (this.workDone < WORK_PER_STEP) return;
    const steps = Math.floor(this.workDone / WORK_PER_STEP);
    this.workDone -= steps * WORK_PER_STEP;
    this.steps += steps;
    if (this.steps > this.options.maxSteps) this.end(new StepLimitError(this.options.maxSteps));
    this.checkClock();
  }

  /** {@link assertArrayTextWithinLimit}, and the text the arrays are written as counted as work. */
  private arrayOperands(...values: unknown[]): void {
    let measure: TextMeasure | undefined;
    for (const value of values) {
      if (!Array.isArray(value)) continue;
      measure ??= newTextMeasure();
      measureArrayText(value, 1, measure, 0);
      if (measure.length > MAX_JOIN_LENGTH) throw new InterpreterError(TEXT_TOO_LONG);
    }
    if (measure) this.work(measure.length * WRITE_WORK + measure.work);
  }

  /**
   * Count a BigInt an operation made: it is held to the size a BigInt may have, and beyond the
   * size of a number what it holds is charged to the budget and making it counts as work. Also
   * for the runtime helper that adds for a transformed `+`.
   *
   * @throws InterpreterError when the value is larger than {@link MAX_BIGINT_BITS}
   */
  countBigInt(value: bigint): void {
    const bits = bitsOf(value);
    if (bits > MAX_BIGINT_BITS) throw bigIntTooLarge();
    if (bits <= WORD_BITS) return;
    this.work(bits * BIGINT_WORK);
    this.charge(Math.ceil(bits / 8));
  }

  /** Count the work of writing a value as text, when it is a BigInt: the engine writes it in decimal. */
  private bigIntAsText(value: unknown): void {
    if (typeof value !== 'bigint') return;
    const bits = bitsOf(value);
    if (bits > WORD_BITS) this.work(bits * BIGINT_TEXT_WORK);
  }

  /**
   * What is checked before an operator is applied to a BigInt: the operations whose result can
   * be far larger than their operands are refused from the operands, and what the engine reads
   * to compare a BigInt with a text is bounded and counted.
   */
  private checkBigIntOperands(operator: string, left: unknown, right: unknown): void {
    if (typeof left === 'bigint' && typeof right === 'bigint') {
      if (operator === '<<' || operator === '>>') {
        // A shift to the left makes a value longer by its count
        const count = Number(operator === '<<' ? right : -right);
        if (count > 0 && left !== 0n && bitsOf(left) + count > MAX_BIGINT_BITS) throw bigIntTooLarge();
      } else if (operator === '**') {
        // A power has at least (bits - 1) * exponent + 1 bits
        const bits = bitsOf(left);
        if (bits > 1 && (bits - 1) * Number(right) + 1 > MAX_BIGINT_BITS) throw bigIntTooLarge();
      } else if (operator === '/' || operator === '%') {
        // The result can be small where the work is not
        const bits = bitsOf(left);
        if (bits > WORD_BITS) this.work(bits * BIGINT_WORK);
      }
      return;
    }
    const other = typeof left === 'bigint' ? right : left;
    if (COMPARISONS.has(operator)) {
      // The engine reads a BigInt out of a text to compare the two
      const chars = typeof other === 'string' ? other.length : assertArrayTextWithinLimit(other);
      if (chars > MAX_BIGINT_DIGITS) {
        throw new InterpreterError(`A BigInt cannot be compared with a text of more than ${MAX_BIGINT_DIGITS} chars`);
      }
      this.work(chars * BIGINT_TEXT_WORK);
    } else if (operator === '+') {
      // Added to a text or an array, a BigInt is written out
      this.bigIntAsText(left);
      this.bigIntAsText(right);
    }
  }

  /** Charge an allocation to the host's budget. */
  private charge(bytes: number): void {
    const charge = this.options.charge;
    if (!charge || bytes <= 0) return;
    try {
      charge(bytes);
    } catch (error) {
      this.end(error);
    }
  }

  /** Charge what a host function returned, when that is a string, an array or an error. */
  private chargeValue(value: unknown): void {
    if (typeof value === 'string') this.charge(value.length * 2);
    else if (Array.isArray(value)) this.charge(value.length * SLOT_BYTES);
    else if (isScriptError(value)) this.charge(scriptErrorBytes(value as Record<string, string>));
  }

  // ── Statements ─────────────────────────────────────────────────────────────
  private async execStatement(node: ESTree.Statement, scope: Scope): Promise<unknown> {
    this.tick();
    if (this.options.onStatement) this.reportStatement(node);
    switch (node.type) {
      case 'VariableDeclaration': {
        const mode: PatternMode = node.kind === 'const' ? 'const' : 'let';
        for (const d of node.declarations) {
          const value = d.init ? await this.evalInitializer(d.init, d.id, scope) : undefined;
          await this.applyPattern(d.id, value, scope, mode, d.init ?? undefined);
        }
        return undefined;
      }
      case 'FunctionDeclaration':
        if (node.id) scope.declare(node.id.name, this.makeFunction(node, scope), false);
        return undefined;
      case 'ExpressionStatement': {
        // `s += x` and `s = s + x` as statements: appending to a variable (see execAppend)
        const expression = node.expression;
        if (expression.type === 'AssignmentExpression' && expression.left.type === 'Identifier') {
          const name = expression.left.name;
          const appended =
            expression.operator === '+='
              ? [expression.right]
              : expression.operator === '='
                ? appendedTo(name, expression.right)
                : undefined;
          if (appended !== undefined && scope.has(name)) return this.execAppend(name, appended, scope);
        }
        return this.evalExpr(expression, scope);
      }
      case 'BlockStatement':
        return this.execBlock(node.body, blockScope(node.body, scope));
      case 'IfStatement':
        if (await this.evalTest(node.test, scope)) return this.execStatement(node.consequent, scope);
        if (node.alternate) return this.execStatement(node.alternate, scope);
        return undefined;
      case 'ForOfStatement':
        return this.execForOf(node, scope);
      case 'ForInStatement':
        return this.execForIn(node, scope);
      case 'ForStatement':
        return this.execFor(node, scope);
      case 'WhileStatement':
        return this.execWhile(node, scope);
      case 'DoWhileStatement':
        return this.execDoWhile(node, scope);
      case 'SwitchStatement':
        return this.execSwitch(node, scope);
      case 'TryStatement':
        return this.execTry(node, scope);
      case 'ThrowStatement':
        throw new ScriptThrown(await this.evalExpr(node.argument, scope));
      case 'ReturnStatement':
        throw new ReturnSignal(node.argument ? await this.evalReturned(node.argument, scope) : undefined);
      case 'BreakStatement':
        if (node.label) throw new InterpreterError('Labeled break is not supported');
        throw new BreakSignal();
      case 'ContinueStatement':
        if (node.label) throw new InterpreterError('Labeled continue is not supported');
        throw new ContinueSignal();
      case 'EmptyStatement':
        return undefined;
      default:
        throw new InterpreterError(`Unsupported statement: ${node.type}`);
    }
  }

  /** What a variable is declared with: a function without a name of its own takes the variable's. */
  private async evalInitializer(node: ESTree.Expression, target: ESTree.Pattern, scope: Scope): Promise<unknown> {
    const isUnnamedFunction =
      node.type === 'ArrowFunctionExpression' || (node.type === 'FunctionExpression' && !node.id);
    if (!isUnnamedFunction || target.type !== 'Identifier') return this.evalExpr(node, scope);
    this.tick();
    return this.makeFunction(node, scope, target.name);
  }

  private async execBlock(body: ESTree.Statement[], scope: Scope): Promise<unknown> {
    scope.hoist(lexicalNames(body));
    // Hoist nested function declarations within the block.
    for (const stmt of body) {
      if (stmt.type === 'FunctionDeclaration' && stmt.id) {
        scope.declare(stmt.id.name, this.makeFunction(stmt, scope), false);
      }
    }
    for (const stmt of body) {
      if (stmt.type === 'FunctionDeclaration') continue;
      await this.execStatement(stmt, scope);
    }
    return undefined;
  }

  /** Bind the variable of a `for…of` / `for…in` head to the value of one iteration. */
  private async bindLoopVariable(
    left: ESTree.VariableDeclaration | ESTree.Pattern,
    value: unknown,
    scope: Scope,
  ): Promise<void> {
    if (left.type === 'VariableDeclaration') {
      const mode: PatternMode = left.kind === 'const' ? 'const' : 'let';
      await this.applyPattern(left.declarations[0].id, value, scope, mode, 'loop');
    } else {
      await this.applyPattern(left, value, scope, 'assign', 'loop');
    }
  }

  /** Run one iteration of a loop body. @returns false when the loop is to stop */
  private async runLoopBody(body: ESTree.Statement, scope: Scope): Promise<boolean> {
    try {
      // A block has a scope of its own when it needs one
      await this.execStatement(body, body.type === 'BlockStatement' ? scope : scope.child());
    } catch (e) {
      if (e instanceof BreakSignal) return false;
      if (!(e instanceof ContinueSignal)) throw e;
    }
    return true;
  }

  private async execForOf(node: ESTree.ForOfStatement, scope: Scope): Promise<void> {
    if (node.await) throw new InterpreterError('for await is not supported');
    const iterable = await this.evalExpr(node.right, scope);
    if (!isIterable(iterable)) throw new TypeError(notIterableText(iterable, node.right));
    // A pattern takes a pair apart and keeps nothing of it
    const target = node.left.type === 'VariableDeclaration' ? node.left.declarations[0].id : node.left;
    const keepsItems = target.type !== 'ArrayPattern' && target.type !== 'ObjectPattern';
    for (const item of (keepsItems ? this.itemsOf(iterable) : iterable) as Iterable<unknown>) {
      this.tick();
      const inner = scope.child();
      await this.bindLoopVariable(node.left, item, inner);
      if (!(await this.runLoopBody(node.body, inner))) break;
    }
  }

  private async execForIn(node: ESTree.ForInStatement, scope: Scope): Promise<void> {
    const object = await this.evalExpr(node.right, scope);
    if (object === null || object === undefined) return;
    // Own enumerable string keys: a plain object or an array has no enumerable inherited ones.
    const keys = Object.keys(object as object);
    this.charge(keys.length * SLOT_BYTES);
    for (const key of keys) {
      this.tick();
      if (BLOCKED_KEYS.has(key)) continue;
      const inner = scope.child();
      await this.bindLoopVariable(node.left, key, inner);
      if (!(await this.runLoopBody(node.body, inner))) break;
    }
  }

  private async execFor(node: ESTree.ForStatement, scope: Scope): Promise<void> {
    let pass = scope.child();
    if (node.init) {
      if (node.init.type === 'VariableDeclaration') await this.execStatement(node.init, pass);
      else await this.evalExpr(node.init, pass);
    }
    // Each pass of a `for (let …)` loop has its own variables: copied before the update once a function holds them
    const bindsPerPass = node.init?.type === 'VariableDeclaration' && node.init.kind === 'let';
    const nextPass = (): void => {
      if (bindsPerPass && pass.captured) pass = pass.copy();
    };
    nextPass();
    while (node.test ? await this.evalTest(node.test, pass) : true) {
      this.tick();
      if (!(await this.runLoopBody(node.body, pass))) break;
      nextPass();
      if (node.update) await this.evalExpr(node.update, pass);
    }
  }

  private async execWhile(node: ESTree.WhileStatement, scope: Scope): Promise<void> {
    while (await this.evalTest(node.test, scope)) {
      this.tick();
      if (!(await this.runLoopBody(node.body, scope))) break;
    }
  }

  private async execDoWhile(node: ESTree.DoWhileStatement, scope: Scope): Promise<void> {
    do {
      this.tick();
      if (!(await this.runLoopBody(node.body, scope))) break;
    } while (await this.evalTest(node.test, scope));
  }

  private async execSwitch(node: ESTree.SwitchStatement, scope: Scope): Promise<void> {
    const value = await this.evalExpr(node.discriminant, scope);
    const inner = scope.child();
    for (const clause of node.cases) inner.hoist(lexicalNames(clause.consequent));
    let start = -1;
    for (let i = 0; i < node.cases.length && start === -1; i++) {
      const test = node.cases[i].test;
      if (test && (await this.evalExpr(test, inner)) === value) start = i;
    }
    if (start === -1) start = node.cases.findIndex((clause) => !clause.test);
    if (start === -1) return;
    try {
      // From the matching clause on, clauses run into each other until a `break`.
      for (let i = start; i < node.cases.length; i++) {
        for (const stmt of node.cases[i].consequent) await this.execStatement(stmt, inner);
      }
    } catch (e) {
      if (!(e instanceof BreakSignal)) throw e;
    }
  }

  private async execTry(node: ESTree.TryStatement, scope: Scope): Promise<void> {
    try {
      await this.execBlock(node.block.body, blockScope(node.block.body, scope));
    } catch (thrown) {
      // `return`, `break` and `continue` pass through, and so does whatever ended the run: a
      // script cannot catch its way past the step budget, an abort or the allocation budget.
      if (!node.handler || isControlSignal(thrown) || this.fatal !== undefined) throw thrown;
      const inner = scope.child();
      if (node.handler.param) await this.applyPattern(node.handler.param, this.toScriptValue(thrown), inner, 'let');
      await this.execBlock(node.handler.body.body, inner);
    } finally {
      // Nothing of the script runs once the run has been ended.
      if (node.finalizer && this.fatal === undefined) {
        await this.execBlock(node.finalizer.body, blockScope(node.finalizer.body, scope));
      }
    }
  }

  /**
   * What a `catch` clause receives. A value the script threw is its own. A host Error is copied
   * with its name, message and code; every other host rejection reason becomes a generic error.
   */
  private toScriptValue(thrown: unknown): unknown {
    if (thrown instanceof ScriptThrown) return thrown.value;
    if (!(thrown instanceof Error)) {
      const generic = createScriptError('Error', 'Host operation failed');
      this.chargeValue(generic);
      return generic;
    }
    const known = this.errorCopies.get(thrown);
    if (known) return known;
    const code = (thrown as { code?: unknown }).code;
    const copy = createScriptError(
      typeof thrown.name === 'string' ? thrown.name : 'Error',
      typeof thrown.message === 'string' ? thrown.message : '',
      typeof code === 'string' ? code : undefined,
    );
    this.errorCopies.set(thrown, copy);
    // Charged where the script gets it, whichever operation made the text
    this.chargeValue(copy);
    return copy;
  }

  // ── Expressions ──────────────────────────────────────────────────────────--
  private async evalExpr(
    node: ESTree.Expression | ESTree.Pattern | ESTree.PrivateIdentifier,
    scope: Scope,
  ): Promise<unknown> {
    this.tick();
    switch (node.type) {
      case 'Literal':
        // A regular expression literal would evaluate to a host RegExp (the parser builds one).
        // Matching runs natively: neither the step budget nor the adapter's timeout, which is a
        // timer and needs the event loop, can interrupt a pattern that backtracks.
        if ((node as ESTree.RegExpLiteral).regex) {
          throw new InterpreterError('Regular expressions are not supported');
        }
        if (typeof node.value === 'bigint' && !this.checkedLiterals.has(node)) {
          if (bitsOf(node.value) > MAX_BIGINT_BITS) throw bigIntTooLarge();
          this.checkedLiterals.add(node);
        }
        return node.value;
      case 'Identifier':
        return scope.has(node.name) ? scope.get(node.name) : this.readGlobal(node.name);
      case 'TemplateLiteral':
        return this.evalTemplate(node, scope);
      case 'ArrayExpression': {
        const arr: unknown[] = [];
        for (const el of node.elements) {
          if (el?.type === 'SpreadElement') {
            this.spreadInto(arr, await this.evalExpr(el.argument, scope));
            continue;
          }
          const item = el == null ? undefined : await this.evalExpr(el, scope);
          this.charge(SLOT_BYTES);
          arr.push(item);
        }
        return arr;
      }
      case 'ObjectExpression': {
        const obj: Record<string, unknown> = {};
        for (const prop of node.properties) {
          if (prop.type === 'SpreadElement') {
            const spread = await this.evalExpr(prop.argument, scope);
            if (spread && typeof spread === 'object') {
              for (const [k, v] of Object.entries(spread as Record<string, unknown>)) {
                this.tick();
                if (!BLOCKED_KEYS.has(k)) {
                  assertStorable(obj, k, v);
                  this.charge(MEMBER_BYTES);
                  obj[k] = v;
                }
              }
            }
            continue;
          }
          if (prop.kind !== 'init') throw new InterpreterError('Getters and setters are not supported');
          const key = await this.propKey(prop, scope);
          if (BLOCKED_KEYS.has(key)) throw new InterpreterError(`Forbidden property key: ${key}`);
          const member = await this.evalExpr(prop.value as ESTree.Expression, scope);
          assertStorable(obj, key, member);
          this.charge(MEMBER_BYTES);
          obj[key] = member;
        }
        return obj;
      }
      case 'UnaryExpression':
        return this.evalUnary(node, scope);
      case 'UpdateExpression': {
        const ref = await this.resolveReference(node.argument, scope);
        const current = ref.get();
        this.arrayOperands(current);
        this.work(operandSize(current));
        const before = Number(current);
        const after = node.operator === '++' ? before + 1 : before - 1;
        ref.set(after);
        return node.prefix ? after : before;
      }
      case 'BinaryExpression':
        return this.evalBinary(node, scope);
      case 'LogicalExpression': {
        const left = await this.evalExpr(node.left, scope);
        if (node.operator === '&&') return truthy(left) ? this.evalExpr(node.right, scope) : left;
        if (node.operator === '||') return truthy(left) ? left : this.evalExpr(node.right, scope);
        return left ?? (await this.evalExpr(node.right, scope)); // ??
      }
      case 'ConditionalExpression':
        return (await this.evalTest(node.test, scope))
          ? this.evalExpr(node.consequent, scope)
          : this.evalExpr(node.alternate, scope);
      case 'SequenceExpression': {
        let last: unknown;
        for (const expression of node.expressions) last = await this.evalExpr(expression, scope);
        return last;
      }
      case 'ChainExpression':
        try {
          return await this.evalExpr(node.expression, scope);
        } catch (e) {
          if (e instanceof ChainShortCircuit) return undefined;
          throw e;
        }
      case 'MemberExpression': {
        const { object, key } = await this.evalMemberTarget(node, scope);
        return readProperty(object, key);
      }
      case 'CallExpression':
        return this.evalCall(node, scope);
      case 'NewExpression':
        return this.evalNew(node, scope);
      case 'AwaitExpression': {
        const awaited = await this.evalExpr(node.argument, scope);
        await this.turns.yield();
        return awaited;
      }
      case 'AssignmentExpression':
        return this.evalAssignment(node, scope);
      case 'ArrowFunctionExpression':
        return this.makeFunction(node, scope, '', !CALLED_IN_PLACE.has(node));
      case 'FunctionExpression':
        return this.makeFunction(node, scope);
      default:
        throw new InterpreterError(`Unsupported expression: ${node.type}`);
    }
  }

  /**
   * `s += x` or `s = s + x…` as a statement: append to a variable.
   *
   * The engine does not copy a text to append to it: the new text links to the old one, and is
   * written out as a text of its own when something first looks into it. A loop that appends to
   * one variable therefore allocates what it appends, and is charged that. What is not charged
   * yet, the length of the text that was appended to, stays owed on the variable: it is paid by
   * the first read that could look into the new text or keep it (`Scope.get`), because from then
   * on it can exist as a full copy next to the texts it was built from. Nothing else can get
   * hold of the new text: as a statement, the assignment has no value.
   */
  private async execAppend(name: string, operands: ESTree.Expression[], scope: Scope): Promise<unknown> {
    this.tick();
    const { sum, owed } = await this.appendTo(name, operands, scope);
    scope.append(name, sum, owed);
    return sum;
  }

  /**
   * The value of the variable `name` with the operands appended, charged for what is appended.
   *
   * @returns The sum, and what is still owed for it when it is a text that was appended to a text
   */
  private async appendTo(
    name: string,
    operands: ESTree.Expression[],
    scope: Scope,
  ): Promise<{ sum: unknown; owed: number }> {
    const variable = scope.initialized(name);
    // Read as it is, without paying what is owed: the sum below is all that gets hold of it
    const start: unknown = variable.value;
    const owedAtStart = variable.owed;
    let sum = start;
    for (const operand of operands) {
      // Each sum is a step, as in any other expression
      this.tick();
      const right = await this.evalExpr(operand, scope);
      const left = sum;
      sum = this.binary('+', left, right, true);
      if (typeof sum === 'string') this.charge((sum.length - (typeof left === 'string' ? left.length : 0)) * 2);
    }
    let owed = 0;
    if (typeof sum === 'string' && typeof start === 'string') {
      // Still owed from earlier appends when nothing read the variable in between (not while
      // the operands were evaluated either); otherwise the text that was appended to.
      owed = owedAtStart > 0 && variable.owed === owedAtStart ? owedAtStart : start.length * 2;
    }
    return { sum, owed };
  }

  /**
   * The value a function returns. In a callback that `reduce` called with a text, the
   * accumulator itself and what is appended to it (`return text + item`) are returned as an
   * {@link AccumulatedText}, without paying what is owed for them: `reduce` carries it on.
   */
  private async evalReturned(node: ESTree.Expression, scope: Scope): Promise<unknown> {
    const name = scope.accumulator;
    if (name === undefined) return this.evalExpr(node, scope);
    if (node.type === 'ConditionalExpression') {
      // `first ? item : text + item`: the branch that is taken is what is returned
      this.tick();
      const branch = (await this.evalTest(node.test, scope)) ? node.consequent : node.alternate;
      return this.evalReturned(branch, scope);
    }
    if (node.type === 'Identifier' && node.name === name) {
      const variable = scope.slot(name);
      if (variable !== undefined && typeof variable.value === 'string') {
        this.tick();
        return new AccumulatedText(variable.value, variable.owed);
      }
    } else {
      const appended = appendedTo(name, node);
      if (appended !== undefined && scope.has(name)) {
        this.tick();
        const { sum, owed } = await this.appendTo(name, appended, scope);
        return typeof sum === 'string' ? new AccumulatedText(sum, owed) : sum;
      }
    }
    return this.evalExpr(node, scope);
  }

  /**
   * The variable an identifier names when it holds an appended text that is still owed for.
   * For the readers that learn nothing but its length or that it is a text.
   */
  private appendedText(node: ESTree.Node, scope: Scope): string | undefined {
    if (node.type !== 'Identifier') return undefined;
    const variable = scope.slot(node.name);
    return variable !== undefined && variable.owed > 0 && typeof variable.value === 'string'
      ? variable.value
      : undefined;
  }

  /** Evaluate a condition. Whether a text is empty is known from its length. */
  private async evalTest(node: ESTree.Expression, scope: Scope): Promise<boolean> {
    const text = this.appendedText(node, scope);
    if (text !== undefined) {
      this.tick();
      return text.length > 0;
    }
    return truthy(await this.evalExpr(node, scope));
  }

  private async evalTemplate(node: ESTree.TemplateLiteral, scope: Scope): Promise<string> {
    let out = '';
    // Charged as it is written: the values are evaluated in between
    const add = (part: string): void => {
      out += part;
      if (out.length > MAX_JOIN_LENGTH) throw new InterpreterError(TEXT_TOO_LONG);
      this.charge(part.length * 2);
    };
    for (let i = 0; i < node.quasis.length; i++) {
      add(node.quasis[i].value.cooked ?? '');
      if (i < node.expressions.length) {
        const value = await this.evalExpr(node.expressions[i], scope);
        this.arrayOperands(value);
        this.bigIntAsText(value);
        add(String(value));
      }
    }
    this.work(out.length * WRITE_WORK);
    return out;
  }

  private async evalUnary(node: ESTree.UnaryExpression, scope: Scope): Promise<unknown> {
    // `typeof name` is 'undefined' for a name that is not defined, never an error (ECMAScript).
    // The helpers the enclave injects after validation (the computed-key guard, the deadline
    // guard) probe optional runtime globals this way, and this runtime provides neither.
    if (
      node.operator === 'typeof' &&
      node.argument.type === 'Identifier' &&
      !scope.has(node.argument.name) &&
      !Object.prototype.hasOwnProperty.call(this.globals, node.argument.name)
    ) {
      return 'undefined';
    }
    if (node.operator === 'delete') {
      if (node.argument.type !== 'MemberExpression') throw new InterpreterError('Only a property can be deleted');
      const { object, key } = await this.evalMemberTarget(node.argument, scope);
      this.assertChangeable(object);
      assertKeyAllowed(key);
      return delete (object as Record<string, unknown>)[key];
    }
    if (node.operator === '!' || node.operator === 'typeof') {
      const text = this.appendedText(node.argument, scope);
      if (text !== undefined) {
        this.tick();
        return node.operator === '!' ? text.length === 0 : 'string';
      }
    }
    const v = await this.evalExpr(node.argument, scope);
    switch (node.operator) {
      case '!':
        return !truthy(v);
      case '-': {
        this.numericOperand(v);
        const negated: unknown = -(v as number);
        if (typeof negated === 'bigint') this.countBigInt(negated);
        return negated;
      }
      case '+':
        this.numericOperand(v);
        return +(v as number);
      case 'typeof':
        return typeof v;
      case '~': {
        this.numericOperand(v);
        const inverted: unknown = ~(v as number);
        if (typeof inverted === 'bigint') this.countBigInt(inverted);
        return inverted;
      }
      case 'void':
        return undefined;
      default:
        throw new InterpreterError(`Unsupported unary operator: ${node.operator}`);
    }
  }

  /** An operand the engine reads a number from: an array is joined first, a text is read through. */
  private numericOperand(value: unknown): void {
    this.arrayOperands(value);
    this.work(operandSize(value));
  }

  private async evalBinary(node: ESTree.BinaryExpression, scope: Scope): Promise<unknown> {
    if (node.left.type === 'PrivateIdentifier') throw new InterpreterError('Private names are not supported');
    if (node.operator === '+') return this.evalSum(node, scope);
    if (node.operator === '===' || node.operator === '!==') {
      // An appended text and a literal that is not a text of the same length are not equal,
      // and that is known without looking into the text (`s !== ''`).
      const literal = node.left.type === 'Literal' ? node.left : node.right.type === 'Literal' ? node.right : undefined;
      const text = this.appendedText(literal === node.left ? node.right : node.left, scope);
      if (literal !== undefined && text !== undefined && !(literal as ESTree.RegExpLiteral).regex) {
        const value: unknown = literal.value;
        if (typeof value !== 'string' || value.length !== text.length) {
          this.tick();
          this.tick();
          return node.operator === '!==';
        }
      }
    }
    const l = await this.evalExpr(node.left, scope);
    const r = await this.evalExpr(node.right, scope);
    if (node.operator === 'in') {
      const key = this.keyText(l);
      if (r === null || (typeof r !== 'object' && typeof r !== 'function')) {
        throw new TypeError(notSearchableText(r, key));
      }
      if (BLOCKED_KEYS.has(key)) throw new InterpreterError(`Forbidden property access: ${key}`);
      return key in (r as object);
    }
    if (node.operator === 'instanceof') {
      if (typeof r !== 'function') {
        const isObject = typeof r === 'object' && r !== null;
        throw new TypeError(`Right-hand side of 'instanceof' is not ${isObject ? 'callable' : 'an object'}`);
      }
      const check = this.options.instanceChecks?.get(r);
      if (!check) throw new InterpreterError('instanceof works with the built-in types the sandbox provides only');
      return check(l);
    }
    return this.binary(node.operator, l, r);
  }

  /**
   * `a + b + c`: the operands from left to right, and one sum after the other. Only the last
   * sum is a value the script gets hold of; the ones before it are part of it, so each is
   * charged for what it adds to the one before.
   */
  private async evalSum(node: ESTree.BinaryExpression, scope: Scope): Promise<unknown> {
    const operands: ESTree.Expression[] = [];
    let first: ESTree.Expression | ESTree.PrivateIdentifier = node;
    while (first.type === 'BinaryExpression' && first.operator === '+') {
      operands.push(first.right);
      first = first.left;
    }
    if (first.type === 'PrivateIdentifier') throw new InterpreterError('Private names are not supported');
    let sum = await this.evalExpr(first, scope);
    let chargedLength = 0;
    for (let i = operands.length - 1; i >= 0; i--) {
      // Each sum is a step (the outermost one was counted when this expression was reached)
      if (i < operands.length - 1) this.tick();
      const right = await this.evalExpr(operands[i], scope);
      sum = this.binary('+', sum, right, true);
      if (typeof sum !== 'string') continue;
      this.charge((sum.length - chargedLength) * 2);
      chargedLength = sum.length;
    }
    return sum;
  }

  /**
   * Apply a binary operator to two values.
   *
   * @param partOfSum - The result of `+` is one of the sums of a longer one: the caller charges
   *   for the text that comes of it
   */
  private binary(operator: string, left: unknown, right: unknown, partOfSum = false): unknown {
    if (typeof left !== 'bigint' && typeof right !== 'bigint') return this.operate(operator, left, right, partOfSum);
    this.checkBigIntOperands(operator, left, right);
    const result = this.operate(operator, left, right, partOfSum);
    if (typeof result === 'bigint') this.countBigInt(result);
    return result;
  }

  private operate(operator: string, left: unknown, right: unknown, partOfSum: boolean): unknown {
    // Whether the engine converts an operand next to `other`. A strict comparison converts
    // nothing, and a loose one only an operand that is compared with a primitive value: next
    // to `null`, `undefined` or another object it is compared as it is. Every other operator
    // converts both operands.
    const strict = operator === '===' || operator === '!==';
    const loose = operator === '==' || operator === '!=';
    const convertsNextTo = (other: unknown): boolean =>
      !strict &&
      (!loose || (other !== null && other !== undefined && typeof other !== 'object' && typeof other !== 'function'));
    // An array that is converted is written as text
    this.arrayOperands(convertsNextTo(right) ? left : undefined, convertsNextTo(left) ? right : undefined);
    // Two texts are compared char by char, and a number is read out of a text char by char.
    // `+` only links two texts.
    if (operator !== '+') {
      if (typeof left === 'string' && typeof right === 'string') this.work(Math.min(left.length, right.length));
      else if (typeof left === 'string' && convertsNextTo(right)) this.work(left.length);
      else if (typeof right === 'string' && convertsNextTo(left)) this.work(right.length);
    }
    const l = left as never;
    const r = right as never;
    switch (operator) {
      case '+': {
        const sum: unknown = (l as number) + (r as number);
        // A text is charged in full: the engine links it to its operands at first, and writes
        // it out as a text of its own as soon as something looks into it.
        if (typeof sum === 'string' && !partOfSum) this.charge(sum.length * 2);
        return sum;
      }
      case '-':
        return (l as number) - (r as number);
      case '*':
        return (l as number) * (r as number);
      case '/':
        return (l as number) / (r as number);
      case '%':
        return (l as number) % (r as number);
      case '**':
        return (l as number) ** (r as number);
      case '==':
        return l == r;
      case '!=':
        return l != r;
      case '===':
        return l === r;
      case '!==':
        return l !== r;
      case '<':
        return l < r;
      case '<=':
        return l <= r;
      case '>':
        return l > r;
      case '>=':
        return l >= r;
      case '&':
        return (l as number) & (r as number);
      case '|':
        return (l as number) | (r as number);
      case '^':
        return (l as number) ^ (r as number);
      case '<<':
        return (l as number) << (r as number);
      case '>>':
        return (l as number) >> (r as number);
      case '>>>':
        return (l as number) >>> (r as number);
      default:
        throw new InterpreterError(`Unsupported binary operator: ${operator}`);
    }
  }

  /**
   * Resolve a member expression to the object and the key it names, blocking escape keys.
   * Inside an optional chain, a `?.` on `null` or `undefined` ends the chain. With `isWritten`
   * the write refuses `null` and `undefined`, after the value was worked out.
   */
  private async evalMemberTarget(
    node: ESTree.MemberExpression,
    scope: Scope,
    isWritten = false,
  ): Promise<MemberTarget> {
    if (node.object.type === 'Super') throw new InterpreterError('super is not supported');
    // The length of an appended text is read off the variable (a text has no other member that
    // can be read without looking into it, and none that can be written)
    const text =
      !node.computed && node.property.type === 'Identifier' && node.property.name === 'length'
        ? this.appendedText(node.object, scope)
        : undefined;
    if (text !== undefined) {
      this.tick();
      return { object: text, key: 'length' };
    }
    const object = await this.evalExpr(node.object, scope);
    if (node.optional && (object === null || object === undefined)) throw new ChainShortCircuit();
    if (node.property.type === 'PrivateIdentifier') throw new InterpreterError('Private names are not supported');
    const name = node.computed ? await this.evalExpr(node.property, scope) : undefined;
    const key = node.computed ? this.keyText(name) : (node.property as ESTree.Identifier).name;
    if (BLOCKED_KEYS.has(key)) throw new InterpreterError(`Forbidden property access: ${key}`);
    if ((object === null || object === undefined) && !isWritten) {
      throw new TypeError(notReadableText(object, key));
    }
    // A refused key names no property: an object that has none stands in for the value
    return { object: name === REFUSED_KEY ? Object.create(null) : object, key };
  }

  /** A variable or a member as something that can be read and assigned. */
  private async resolveReference(node: ESTree.Expression | ESTree.Pattern, scope: Scope): Promise<Reference> {
    if (node.type === 'Identifier') {
      const name = node.name;
      return {
        get: () => scope.get(name),
        set: (value) => scope.set(name, value),
      };
    }
    if (node.type === 'MemberExpression') {
      const { object, key } = await this.evalMemberTarget(node, scope);
      return {
        get: () => readProperty(object, key),
        set: (value) => this.writeMember(object, key, value),
      };
    }
    throw new InterpreterError(`Unsupported assignment target: ${node.type}`);
  }

  /**
   * Only data a script owns can be changed: arrays and plain objects that are not frozen. The
   * globals, functions (the host's built-ins among them, which the whole process shares), dates
   * and the error copies are not: a property set on one of them would be seen by host code.
   */
  private assertChangeable(object: unknown): void {
    if (!isScriptData(object)) {
      throw new InterpreterError('Only objects and arrays the script created can be changed');
    }
    if (Object.isFrozen(object)) throw new TypeError('Cannot change a read-only value');
  }

  private writeMember(object: unknown, key: string, value: unknown): void {
    if (object === null || (typeof object !== 'object' && typeof object !== 'function')) {
      throw new TypeError(notWritableText(object, key));
    }
    this.assertChangeable(object);
    assertKeyAllowed(key);
    assertStorable(object, key, value);
    if (Array.isArray(object)) {
      const checked = checkArrayWrite(object, key, value);
      if (checked.length > object.length) this.charge((checked.length - object.length) * SLOT_BYTES);
      value = checked.value;
    }
    if (addsMember(object, key)) this.charge(MEMBER_BYTES);
    (object as Record<string, unknown>)[key] = value;
  }

  /** What an iterable yields, for a consumer that keeps it (see {@link chargedItems}). */
  private itemsOf(iterable: unknown): unknown {
    return chargedItems(iterable, (bytes) => this.charge(bytes));
  }

  /** Append what an iterable yields to an array, one step and one length check per item, each item charged. */
  private spreadInto(target: unknown[], iterable: unknown): void {
    if (!isIterable(iterable)) {
      throw new TypeError('Spread syntax requires ...iterable[Symbol.iterator] to be a function');
    }
    for (const value of this.itemsOf(iterable) as Iterable<unknown>) this.append(target, value);
  }

  private append(target: unknown[], value: unknown): void {
    this.tick();
    if (target.length >= MAX_ARRAY_LENGTH) {
      throw new InterpreterError(`An array cannot be longer than ${MAX_ARRAY_LENGTH} items`);
    }
    this.charge(SLOT_BYTES);
    target.push(value);
  }

  /**
   * What the elements of an array pattern take of an iterable: an item for each, and for a rest
   * element the array of the others. Nothing beyond that is read.
   */
  private itemsFor(elements: ESTree.ArrayPattern['elements'], iterable: unknown, refusal: string): unknown[] {
    if (!isIterable(iterable)) throw new TypeError(refusal);
    const rest = elements[elements.length - 1]?.type === 'RestElement' ? ([] as unknown[]) : undefined;
    const single = rest ? elements.length - 1 : elements.length;
    const items: unknown[] = [];
    if (elements.length === 0) return items;
    for (const value of this.itemsOf(iterable) as Iterable<unknown>) {
      if (items.length < single) {
        this.tick();
        items.push(value);
        if (items.length === single && !rest) break;
      } else if (rest) this.append(rest, value);
    }
    if (rest) items[single] = rest;
    return items;
  }

  /** @param callback - The place of an argument the called function only calls (see {@link CALLBACK_PLACES}) */
  private async evalArguments(
    nodes: Array<ESTree.Expression | ESTree.SpreadElement>,
    scope: Scope,
    callback?: number,
  ): Promise<unknown[]> {
    const args: unknown[] = [];
    for (const a of nodes) {
      if (a.type === 'SpreadElement') this.spreadInto(args, await this.evalExpr(a.argument, scope));
      else if (a.type === 'ArrowFunctionExpression' && args.length === callback) {
        this.tick();
        // Nothing can hold it when the call returns
        args.push(this.makeFunction(a, scope, '', false));
      } else args.push(await this.evalExpr(a, scope));
    }
    return args;
  }

  private async evalNew(node: ESTree.NewExpression, scope: Scope): Promise<unknown> {
    if (node.callee.type === 'Super') throw new InterpreterError('super is not supported');
    const callee = await this.evalExpr(node.callee, scope);
    const args = await this.evalArguments(node.arguments, scope);
    if (typeof callee !== 'function' || this.interpretedFunctions.has(callee)) {
      throw new TypeError(`${expressionText(node.callee)} is not a constructor`);
    }
    const construct = this.options.constructors?.get(callee);
    if (!construct) throw new InterpreterError('new works with the built-in types the sandbox provides only');
    if (!ARRAY_DATA_FUNCTIONS.has(callee as object)) {
      this.arrayOperands(...args);
      // A date or an error is made from a text by reading it
      for (const arg of args) this.work(typeof arg === 'string' ? arg.length : 0);
    }
    const value = construct(args);
    this.chargeValue(value);
    // A date, a Set or a Map, without its entries
    if (!Array.isArray(value) && !isScriptError(value)) this.charge(MEMBER_BYTES);
    return value;
  }

  private async evalCall(node: ESTree.SimpleCallExpression, scope: Scope): Promise<unknown> {
    let fn: unknown;
    let thisArg: unknown;
    let member: (MemberTarget & { value: unknown }) | undefined;
    if (node.callee.type === 'MemberExpression') {
      const target = await this.evalMemberTarget(node.callee, scope);
      member = { ...target, value: readProperty(target.object, target.key) };
      fn = member.value;
      thisArg = member.object;
    } else if (node.callee.type === 'Super') {
      throw new InterpreterError('super is not supported');
    } else {
      const inPlace = calledInPlace(node.callee);
      if (inPlace) CALLED_IN_PLACE.add(inPlace);
      fn = await this.evalExpr(node.callee, scope);
      thisArg = undefined;
    }
    if ((node as ESTree.SimpleCallExpression).optional && (fn === null || fn === undefined)) {
      throw new ChainShortCircuit();
    }

    const args = await this.evalArguments(node.arguments, scope, CALLBACK_PLACES.get(fn as object));
    if (typeof fn !== 'function') throw new TypeError(`${expressionText(node.callee)} is not a function`);
    return this.callFunction(fn, thisArg, args, scope.depth);
  }

  /**
   * Call a function with a receiver and arguments: an interpreted function, or a built-in or host
   * function after the checks that apply to it. `call` and `apply` are resolved to the function
   * they invoke first, so those checks cannot be passed by the way a call is written.
   *
   * @param depth - How many calls deep the code that makes this call runs
   */
  private async callFunction(fn: unknown, thisArg: unknown, args: unknown[], depth: number): Promise<unknown> {
    // Once the run has been ended no call is made for the script: a call is where a script
    // reaches the host (a tool, the console), and a chain that was waiting when the execution
    // returned may get here without passing a step.
    if (this.fatal !== undefined) throw this.fatal;
    for (let hops = 0; fn === FunctionProtoCall || fn === FunctionProtoApply || fn === FunctionProtoBind; hops++) {
      const name = fn === FunctionProtoCall ? 'call' : fn === FunctionProtoApply ? 'apply' : 'bind';
      if (typeof thisArg !== 'function' || hops >= 8) {
        throw new InterpreterError(`'${name}' works on a function only`);
      }
      // Generic built-ins write to their receiver (`[].push.call(target, value)` sets
      // `target[n]`), and the built-in functions are objects the whole host process shares: a
      // function is never accepted as that receiver.
      if (typeof args[0] === 'function') {
        throw new InterpreterError(`'${name}' cannot make a function the receiver of a call`);
      }
      const target: unknown = thisArg;
      if (fn === FunctionProtoBind) return this.bindFunction(target, args[0], args.slice(1));
      thisArg = args[0];
      args = fn === FunctionProtoCall ? this.restOf(args, 1) : this.argumentList(args[1]);
      fn = target;
    }
    if (typeof fn !== 'function') throw new TypeError(`${valueText(fn)} is not a function`);

    // A function of the script counts itself as it starts (see makeFunction): it is told the
    // depth it is called from. What it returns was charged when it was made.
    if (this.interpretedFunctions.has(fn)) {
      const interpreted = fn as (...a: unknown[]) => unknown;
      return await this.withCallerDepth(depth, () => interpreted.apply(thisArg, args));
    }

    // A built-in or host function runs in one step of the engine, which nothing can interrupt:
    // the clock is read before it starts.
    this.checkClock();
    const own = this.enterCall(depth, CALL_BYTES);
    try {
      args = this.checkBuiltinCall(fn, thisArg, args);
      // Higher-order array methods must AWAIT the (async) interpreter callbacks —
      // native Array.map/filter/sort don't await, so run our own implementations.
      const arrayMethod = ARRAY_METHODS.get(fn);
      if (arrayMethod !== undefined && HIGHER_ORDER_ARRAY_METHODS.has(arrayMethod) && typeof args[0] === 'function') {
        return await this.callArrayMethod(thisArg as unknown[], arrayMethod, args, own);
      }
      if (ITEM_MAPPERS.has(fn) && makesPairs(args[0])) args = [this.itemsOf(args[0]), ...args.slice(1)];
      if (ITEM_MAPPERS.has(fn) && typeof args[1] === 'function') {
        const items = (fn as (source: unknown) => unknown[])(args[0]);
        this.work(items.length);
        this.chargeValue(items);
        return await this.mapItems(items, args[1], own);
      }
      if (arrayMethod === 'toLocaleString') {
        const text = this.arrayLocaleText(thisArg as unknown[], args, new Set(), { length: 0 }, 0);
        this.chargeValue(text);
        return text;
      }
      const stringMethod = arrayMethod === undefined ? STRING_METHODS.get(fn) : undefined;
      if (stringMethod !== undefined && REPLACE_METHODS.has(stringMethod) && typeof args[1] === 'function') {
        return await this.replaceMatches(stringMethod, thisArg as string, String(args[0]), args[1], own);
      }
      this.countRead(fn, arrayMethod, stringMethod, thisArg, args);

      let result = this.searchInPieces(arrayMethod, stringMethod, thisArg, args);
      if (result === NOT_SEARCHED) {
        // Whether a text is in a text is asked as where it is: how far the engine went is
        // then known (see countSearched)
        const asIndex = stringMethod === 'includes' && typeof thisArg === 'string';
        // A function of the script that the built-in invokes while it starts is its callee
        const builtin = (asIndex ? StringProtoIndexOf : fn) as (...a: unknown[]) => unknown;
        const builtinArgs = args;
        const returned = this.withCallerDepth(own, () => builtin.apply(thisArg, builtinArgs));
        result = returned instanceof Promise ? await this.settled(returned) : await returned;
        this.countSearched(arrayMethod, stringMethod, thisArg, args, result);
        if (asIndex) result = result !== -1;
      }
      if (stringMethod === 'split' && Array.isArray(result)) {
        if (result.length > MAX_ARRAY_LENGTH) {
          throw new InterpreterError(`An array cannot be longer than ${MAX_ARRAY_LENGTH} items`);
        }
      }
      // What the call wrote
      this.work(typeof result === 'string' ? result.length * WRITE_WORK : operandSize(result));
      this.chargeValue(result);
      if (PAIR_METHODS.has(fn)) return handsOutPairs(result as object);
      if (ITERATOR_NEXT_METHODS.has(fn)) {
        // `{ value, done }`, and the pair in it
        const isPair = makesPairs(thisArg) && !(result as IteratorResult<unknown>).done;
        this.charge(2 * MEMBER_BYTES + (isPair ? PAIR_BYTES : 0));
      }
      return result;
    } finally {
      this.leaveCall(CALL_BYTES);
    }
  }

  private async settled(promise: Promise<unknown>): Promise<unknown> {
    try {
      return await promise;
    } catch (reason) {
      this.markRejection(reason);
      throw reason;
    }
  }

  private markRejection(reason: unknown): void {
    if (typeof reason === 'object' && reason !== null) this.rejections.add(reason);
  }

  /**
   * Count what a built-in or host function reads before it is called: its receiver, where the
   * method goes through it (a search, a conversion, a copy; not a method that reads one char or
   * works at the end of an array), and the texts among the arguments it converts or searches
   * for. A value a function only keeps is not read: an item to push, the array a callback is
   * handed with every item. An array that is read as text was counted where it was measured,
   * and what the call makes is counted when it returns.
   */
  private countRead(
    fn: object,
    arrayMethod: string | undefined,
    stringMethod: string | undefined,
    receiver: unknown,
    args: unknown[],
  ): void {
    let read = 0;
    if (typeof receiver === 'string') {
      // A search for a place is counted by how far it goes, when it has answered
      const counted = stringMethod === undefined || !ARRAY_SEARCHES.has(stringMethod);
      if (counted && (stringMethod === undefined || !CONSTANT_STRING_METHODS.has(stringMethod))) {
        read += receiver.length;
      }
    } else if (Array.isArray(receiver)) {
      const counted = arrayMethod !== 'indexOf' && arrayMethod !== 'lastIndexOf';
      if (counted && (arrayMethod === undefined || !CONSTANT_ARRAY_METHODS.has(arrayMethod))) read += receiver.length;
    } else if (typeof receiver === 'bigint') {
      // Its own methods write it out
      this.bigIntAsText(receiver);
    }
    if (!ARRAY_DATA_FUNCTIONS.has(fn)) {
      const isData = arrayMethod === undefined ? undefined : ARRAY_DATA_ARGUMENTS.get(arrayMethod);
      const converted = CONVERTED_ARGUMENTS.get(fn) ?? args.length;
      for (let i = 0; i < args.length && i < converted; i++) {
        if (isData?.(i)) continue;
        const arg: unknown = args[i];
        if (typeof arg === 'string') read += arg.length;
        else this.bigIntAsText(arg);
      }
    }
    if (stringMethod === 'localeCompare' && typeof receiver === 'string') {
      // Compared by the rules of a locale, as far as the shorter of the two goes
      const other: unknown = args[0];
      read =
        Math.min(receiver.length, typeof other === 'string' ? other.length : receiver.length) * LOCALE_COMPARE_WORK;
    }
    this.work(read);
  }

  /**
   * Count a search for a place by how far the engine went: from where it started to where it
   * found what it looked for, or to the end. A script that goes through a long text with
   * `indexOf(text, position)` pays for the text once, not once per call.
   *
   * @param index - What the engine answered: the place, or -1
   */
  private countSearched(
    arrayMethod: string | undefined,
    stringMethod: string | undefined,
    receiver: unknown,
    args: unknown[],
    index: unknown,
  ): void {
    if (typeof index !== 'number') return;
    const position: unknown = args[1];
    if (typeof receiver === 'string' && stringMethod !== undefined && ARRAY_SEARCHES.has(stringMethod)) {
      const length = receiver.length;
      if (stringMethod === 'lastIndexOf') {
        // Without a position, or with one that is not a number, the search starts at the end
        const given = Number(position);
        const from = Number.isNaN(given) ? length : Math.min(Math.max(Math.trunc(given), 0), length);
        this.work(index === -1 ? from : from - index);
      } else {
        const from = Math.min(Math.max(integerOf(position), 0), length);
        this.work(index === -1 ? length - from : index - from);
      }
    } else if (Array.isArray(receiver) && (arrayMethod === 'indexOf' || arrayMethod === 'lastIndexOf')) {
      const length = receiver.length;
      if (arrayMethod === 'lastIndexOf') {
        const given = args.length > 1 ? integerOf(position) : length - 1;
        const from = given >= 0 ? Math.min(given, length - 1) : length + given;
        this.work(index === -1 ? from + 1 : from - index);
      } else {
        const given = integerOf(position);
        const from = Math.min(given >= 0 ? given : Math.max(length + given, 0), length);
        this.work(index === -1 ? length - from : index - from);
      }
    }
  }

  /**
   * Make a search whose cost in the engine is the product of two lengths, piece by piece: a text
   * in a text (the engine can need a comparison of the whole pattern at every position of a
   * text that nearly matches everywhere), or a long text among the items of an array (every
   * item of the same length can be compared to its end). Between the pieces a step is counted
   * and the clock is read, so that one such call ends with the budget or the deadline like any
   * other code. The answer is the engine's.
   *
   * @returns The result, or {@link NOT_SEARCHED} for a call that is not such a search or small
   *   enough to be one piece: the engine makes it
   */
  private searchInPieces(
    arrayMethod: string | undefined,
    stringMethod: string | undefined,
    receiver: unknown,
    args: unknown[],
  ): unknown {
    const wanted: unknown = args[0];
    if (typeof wanted !== 'string') return NOT_SEARCHED;
    // A position the engine refuses to convert is left for the engine to refuse (it does so
    // before it searches)
    const method = arrayMethod ?? stringMethod;
    if (typeof args[1] === 'bigint' && method !== undefined && ARRAY_SEARCHES.has(method)) return NOT_SEARCHED;
    if (stringMethod !== undefined && typeof receiver === 'string' && TEXT_SEARCHES.has(stringMethod)) {
      const small = receiver.length * wanted.length <= SEARCH_PIECE_WORK;
      if (small || wanted.length === 0 || wanted.length > receiver.length) return NOT_SEARCHED;
      return this.searchText(stringMethod, receiver, wanted, args);
    }
    if (arrayMethod !== undefined && Array.isArray(receiver) && ARRAY_SEARCHES.has(arrayMethod)) {
      const small = receiver.length * wanted.length <= SEARCH_PIECE_WORK;
      if (small || wanted.length <= LONG_SEARCH_TEXT) return NOT_SEARCHED;
      return this.searchArray(arrayMethod, receiver, wanted, args);
    }
    return NOT_SEARCHED;
  }

  /** The first place at or after `from` where `pattern` starts in `text`, or -1. */
  private findForward(text: string, pattern: string, from: number): number {
    const last = text.length - pattern.length;
    const starts = Math.max(1, Math.floor(SEARCH_PIECE_WORK / pattern.length));
    for (let at = from; at <= last; at += starts) {
      // Between two pieces: a step, and a look at the clock
      if (at !== from) {
        this.tick();
        this.checkClock();
      }
      // The part of the text a match that starts in this piece can cover
      const end = Math.min(at + starts - 1, last) + pattern.length;
      const found = text.substring(at, end).indexOf(pattern);
      // Counted as far as the engine went: to the match, or through the piece
      this.work(found === -1 ? end - at : found + pattern.length);
      if (found !== -1) return at + found;
    }
    return -1;
  }

  /** The last place at or before `from` where `pattern` starts in `text`, or -1. */
  private findBackward(text: string, pattern: string, from: number): number {
    const starts = Math.max(1, Math.floor(SEARCH_PIECE_WORK / pattern.length));
    for (let high = from; high >= 0; high -= starts) {
      if (high !== from) {
        this.tick();
        this.checkClock();
      }
      const low = Math.max(0, high - starts + 1);
      const end = high + pattern.length;
      const found = text.substring(low, end).lastIndexOf(pattern);
      this.work(found === -1 ? end - low : end - low - found);
      if (found !== -1) return low + found;
    }
    return -1;
  }

  /** `text.indexOf(pattern)` and the other searches for a text in a text, as the engine answers them. */
  private searchText(name: string, text: string, pattern: string, args: unknown[]): unknown {
    const length = text.length;
    const patternLength = pattern.length;
    switch (name) {
      case 'indexOf':
        return this.findForward(text, pattern, Math.min(Math.max(integerOf(args[1]), 0), length));
      case 'includes':
        return this.findForward(text, pattern, Math.min(Math.max(integerOf(args[1]), 0), length)) !== -1;
      case 'lastIndexOf': {
        // Without a position, or with one that is not a number, the search starts at the end
        const position = Number(args[1]);
        const from = Number.isNaN(position) ? Number.POSITIVE_INFINITY : Math.trunc(position);
        return this.findBackward(text, pattern, Math.min(Math.max(from, 0), length - patternLength));
      }
      case 'split': {
        // The limit was made a number where the call was checked
        const limit = args[1] as number;
        const pieces: string[] = [];
        if (limit === 0) return pieces;
        let at = 0;
        for (let hit = this.findForward(text, pattern, 0); hit !== -1; hit = this.findForward(text, pattern, at)) {
          pieces.push(text.substring(at, hit));
          if (pieces.length >= limit) return pieces;
          at = hit + patternLength;
        }
        pieces.push(text.substring(at));
        return pieces;
      }
      default: {
        // replace, replaceAll: the replacement is a text here (anything else was refused)
        const replacement = String(args[1]);
        const parts: string[] = [];
        let at = 0;
        let hit = this.findForward(text, pattern, 0);
        while (hit !== -1) {
          parts.push(text.substring(at, hit), expandReplacement(replacement, text, hit, pattern));
          at = hit + patternLength;
          hit = name === 'replace' ? -1 : this.findForward(text, pattern, at);
        }
        parts.push(text.substring(at));
        return parts.join('');
      }
    }
  }

  /** `array.indexOf(text)`, `lastIndexOf` and `includes` for a long text, as the engine answers them. */
  private searchArray(name: string, array: unknown[], wanted: string, args: unknown[]): number | boolean {
    const length = array.length;
    // Only a text of the same length can be equal, and comparing one can read all of it
    const same = (item: unknown): boolean => {
      if (typeof item !== 'string' || item.length !== wanted.length) {
        this.work(1);
        return false;
      }
      this.work(wanted.length);
      return item === wanted;
    };
    if (name === 'lastIndexOf') {
      let index = args.length > 1 ? integerOf(args[1]) : length - 1;
      index = index >= 0 ? Math.min(index, length - 1) : length + index;
      for (; index >= 0; index--) if (same(array[index])) return index;
      return -1;
    }
    let index = integerOf(args[1]);
    if (index < 0) index = Math.max(length + index, 0);
    for (; index < length; index++) if (same(array[index])) return name === 'includes' ? true : index;
    return name === 'includes' ? false : -1;
  }

  /**
   * Count a call that starts `callerDepth` calls deep and holds up to `bytes` until it returns.
   * What the unfinished calls hold together is charged as far as it is more than it ever was.
   *
   * @returns The depth the call itself runs at
   */
  private enterCall(callerDepth: number, bytes: number): number {
    const depth = callerDepth + 1;
    if (depth > this.options.maxCallDepth) {
      throw new RangeError('Maximum call stack size exceeded');
    }
    if (this.pendingCalls >= this.maxPendingCalls) {
      throw new InterpreterError(`Too many calls in progress at once (${this.maxPendingCalls})`);
    }
    this.pendingCalls++;
    this.pendingBytes += bytes;
    const more = this.pendingBytes - this.chargedPendingBytes;
    if (more > 0) {
      this.chargedPendingBytes = this.pendingBytes;
      this.charge(more);
    }
    return depth;
  }

  private leaveCall(bytes: number): void {
    this.pendingCalls--;
    this.pendingBytes -= bytes;
  }

  /**
   * Make a call with `depth` as the depth a function of the script is called from, if one starts
   * during it. It covers the synchronous part of the call, which is where a function starts.
   */
  private withCallerDepth<T>(depth: number, call: () => T): T {
    const previous = this.callerDepth;
    this.callerDepth = depth;
    try {
      return call();
    } finally {
      this.callerDepth = previous;
    }
  }

  /** The argument list of `apply`: an array, an object with a length, or nothing. */
  private argumentList(value: unknown): unknown[] {
    if (value === null || value === undefined) return [];
    if (typeof value !== 'object') throw new TypeError('CreateListFromArrayLike called on non-object');
    const list = arrayLikeItems(value);
    this.charge(list.length * 8);
    return list;
  }

  /**
   * `fn.bind(receiver, ...args)`: a function that calls `fn` through {@link callFunction}, so
   * that what is checked for a call of `fn` is checked for a call of the bound function too.
   */
  private bindFunction(target: unknown, boundThis: unknown, boundArgs: unknown[]): (...rest: unknown[]) => unknown {
    this.charge(FUNCTION_BYTES + (boundArgs.length + 2) * SLOT_BYTES);
    const bound = (...rest: unknown[]): Promise<unknown> => {
      this.charge((boundArgs.length + rest.length) * SLOT_BYTES);
      // The bound function is called as a built-in is: one call deep where it is called from,
      // and the function it stands for one deeper.
      const result = this.callFunction(target, boundThis, [...boundArgs, ...rest], this.callerDepth);
      // As for an interpreted function: a call nobody awaits must not become an unhandled rejection.
      result.then(undefined, ignoreRejection);
      return result;
    };
    this.provided.add(bound);
    return bound;
  }

  /**
   * The checks before a built-in or host function runs. The engine performs such a call in one
   * step, out of reach of the step budget, and what the call allocates is only known to the
   * budget when it exists: whatever could make that large is refused here, from the arguments.
   *
   * @returns The arguments to call the function with
   */
  private checkBuiltinCall(fn: object, thisArg: unknown, args: unknown[]): unknown[] {
    const arrayMethod = ARRAY_METHODS.get(fn);
    const stringMethod = arrayMethod === undefined ? STRING_METHODS.get(fn) : undefined;
    const otherMethod = arrayMethod === undefined && stringMethod === undefined ? OTHER_METHODS.get(fn) : undefined;
    const engineMethod = arrayMethod !== undefined || stringMethod !== undefined || otherMethod !== undefined;

    // What a script can call is listed. A function that is neither a method of a value a script
    // holds nor provided by the host is one the engine added somewhere a script can reach
    // (on its iterators, for one): nothing here knows what it does with its arguments.
    if (
      !engineMethod &&
      fn !== ARRAY_ITERATOR_NEXT &&
      fn !== FunctionProtoToString &&
      !this.provided.has(fn) &&
      !LIBRARY_FUNCTIONS.has(fn)
    ) {
      throw new InterpreterError('This built-in function is not available in the sandbox');
    }
    if (otherMethod !== undefined && !RECEIVERS[otherMethod.kind].accepts(thisArg, otherMethod.name)) {
      const { kind, name } = otherMethod;
      throw new InterpreterError(`${kind} '${name}' works on ${RECEIVERS[kind].noun} only`);
    }

    // Arrays where the function takes a text or a number: the engine joins them.
    let arrayText = 0;
    if (!ARRAY_DATA_FUNCTIONS.has(fn)) {
      const isData = arrayMethod === undefined ? undefined : ARRAY_DATA_ARGUMENTS.get(arrayMethod);
      const converted = CONVERTED_ARGUMENTS.get(fn) ?? args.length;
      let measure: TextMeasure | undefined;
      const measureArray = (value: unknown[]): void => {
        measure ??= newTextMeasure();
        measureArrayText(value, 1, measure, 0);
        if (measure.length > MAX_JOIN_LENGTH) throw new InterpreterError(TEXT_TOO_LONG);
      };
      for (let i = 0; i < args.length && i < converted; i++) {
        const arg: unknown = args[i];
        if (Array.isArray(arg) && !isData?.(i)) measureArray(arg);
      }
      if (arrayMethod === undefined && stringMethod === undefined && Array.isArray(thisArg)) measureArray(thisArg);
      const measured = measure as TextMeasure | undefined;
      arrayText = measured?.length ?? 0;
      this.work(arrayText * WRITE_WORK + (measured?.work ?? 0));
    }

    if (stringMethod !== undefined) args = this.checkStringMethod(stringMethod, thisArg, args, arrayText);
    else if (arrayMethod !== undefined) args = this.checkArrayMethod(arrayMethod, thisArg, args);

    // An engine built-in gets a function only where it keeps it as data (an item to push, a
    // value to look for). A callback of an array method is called by the interpreter, which
    // awaits it and checks the call; any other built-in would call it by itself, or turn it
    // into text.
    const callbackTaken =
      arrayMethod !== undefined && HIGHER_ORDER_ARRAY_METHODS.has(arrayMethod) && typeof args[0] === 'function';
    if (engineMethod && !callbackTaken) {
      const isReplacer = (index: number): boolean => index === 1;
      const isData =
        arrayMethod !== undefined
          ? ARRAY_DATA_ARGUMENTS.get(arrayMethod)
          : stringMethod !== undefined && REPLACE_METHODS.has(stringMethod)
            ? isReplacer
            : undefined;
      for (let i = 0; i < args.length; i++) {
        if (typeof args[i] !== 'function' || isData?.(i)) continue;
        const kind = arrayMethod !== undefined ? 'Array' : stringMethod !== undefined ? 'String' : otherMethod?.kind;
        const name = arrayMethod ?? stringMethod ?? otherMethod?.name;
        throw new InterpreterError(`${kind} '${name}' does not take a function in the sandbox`);
      }
    }

    const convert = ARGUMENT_CONVERSIONS.get(fn);
    if (convert) args = convert(args);
    const cost = CALL_COSTS.get(fn);
    if (cost) this.charge(cost(args));
    return args;
  }

  private checkStringMethod(name: string, receiver: unknown, args: unknown[], arrayText: number): unknown[] {
    // These methods accept any receiver and convert it; a script has no use for that.
    if (typeof receiver !== 'string') throw new InterpreterError(`String '${name}' works on a string only`);

    // These build a regular expression from their STRING argument inside the engine: the
    // same uninterruptible matching as a literal, without a literal.
    if (name === 'match' || name === 'matchAll' || name === 'search') {
      throw new InterpreterError(`String '${name}' is not supported: it runs a regular expression`);
    }

    // What is searched for is converted once, here: an array becomes its text (measured above),
    // and the search is made with that text, in pieces when it is long.
    if (TEXT_SEARCHES.has(name) && args.length > 0) {
      const pattern = convertedOnce(args[0], String);
      if (pattern !== args[0]) args = [pattern, ...args.slice(1)];
    }

    if (REPLACE_METHODS.has(name)) {
      if (typeof args[1] === 'function') return args;
      const text = String(convertedOnce(args[1], String));
      // The replacement is written once per match, and each `$` in it can stand for a part of
      // the receiver as long as the receiver itself (`$&`, the text before or after the match).
      const search: unknown = args[0];
      const searchLength = typeof search === 'string' ? search.length : 0;
      const matches =
        name === 'replace' ? 1 : searchLength > 0 ? Math.floor(receiver.length / searchLength) : receiver.length + 1;
      let dollars = 0;
      for (let at = text.indexOf('$'); at !== -1; at = text.indexOf('$', at + 1)) dollars++;
      const perMatch = text.length + dollars * receiver.length;
      if (matches * perMatch > MAX_STRING_OP_LENGTH) {
        throw new InterpreterError(
          `String '${name}' could produce more than ${MAX_STRING_OP_LENGTH} chars with this replacement`,
        );
      }
      return [args[0], text];
    }

    // Cap string-amplifying ops whose allocation the step budget can't see.
    if (name === 'repeat' || name === 'padStart' || name === 'padEnd') {
      // The count is converted once: the number that is checked is the number the engine gets
      const count = convertedOnce(args[0], Number);
      const n = Number(count);
      const produced = name === 'repeat' ? receiver.length * (n > 0 ? n : 0) : Math.max(receiver.length, n > 0 ? n : 0);
      if (produced > MAX_STRING_OP_LENGTH) {
        const sizes = name === 'repeat' ? `: ${megabytesOf(produced)}MB > ${megabytesOf(MAX_STRING_OP_LENGTH)}MB` : '';
        throw new RangeError(`String.${name} would exceed memory limit${sizes}`);
      }
      return args.length === 0 ? args : [count, ...args.slice(1)];
    }

    // One call appends every argument; with a spread that is one string, many times.
    if (name === 'concat') {
      let produced = receiver.length + arrayText;
      for (let i = 0; i < args.length && produced <= MAX_JOIN_LENGTH; i++) {
        const arg: unknown = args[i];
        if (typeof arg === 'string') produced += arg.length;
        else if (!Array.isArray(arg)) produced += scalarTextLength(arg, newTextMeasure());
      }
      if (produced > MAX_JOIN_LENGTH) {
        throw new InterpreterError(`String 'concat' would produce more than ${MAX_JOIN_LENGTH} chars`);
      }
      return args;
    }

    // A normalization form can write several chars for one: up to four when it only takes
    // composed chars apart, up to eighteen when it also replaces compatibility chars. A char of
    // the basic Latin range is never changed.
    if (name === 'normalize') {
      const form = convertedOnce(args[0], String);
      const growth = form === 'NFKC' || form === 'NFKD' ? 18 : 4;
      if (receiver.length * growth > MAX_JOIN_LENGTH) {
        let produced = 0;
        for (let i = 0; i < receiver.length && produced <= MAX_JOIN_LENGTH; i++) {
          produced += receiver.charCodeAt(i) < 0x80 ? 1 : growth;
        }
        if (produced > MAX_JOIN_LENGTH) {
          throw new InterpreterError(`String 'normalize' could produce more than ${MAX_JOIN_LENGTH} chars`);
        }
      }
      return args.length === 0 ? args : [form, ...args.slice(1)];
    }

    // The engine stops at the limit it is given: the array it builds is never longer than a
    // script's arrays may be, plus the one item that shows the limit was passed.
    if (name === 'split') {
      const asked = args[1] === undefined ? Number.POSITIVE_INFINITY : Number(args[1]) >>> 0;
      return [args[0], Math.min(asked, MAX_ARRAY_LENGTH + 1)];
    }

    return args;
  }

  private checkArrayMethod(name: string, receiver: unknown, args: unknown[]): unknown[] {
    // These methods accept any receiver with a `length`: `{ length: 1e9 }` is no array, and the
    // engine would work through it as if it were one.
    if (!Array.isArray(receiver)) throw new InterpreterError(`Array '${name}' works on an array only`);

    const tooLong = (): never => {
      throw new InterpreterError(`An array cannot be longer than ${MAX_ARRAY_LENGTH} items`);
    };

    switch (name) {
      // Written by the interpreter itself, one item at a time (see arrayLocaleText): how long
      // the text of a number or a date is depends on the locale and the options.
      case 'toLocaleString':
        return args;
      // `join` writes every item and a separator between them into one string, in one step; so
      // does the conversion to text.
      case 'join':
      case 'toString': {
        // The separator is converted once: the text that is measured is the text that is written
        const given = name !== 'join' || args.length === 0 ? undefined : convertedOnce(args[0], String);
        const separator = given === undefined ? ',' : String(given);
        const measure = newTextMeasure();
        measureArrayText(receiver, separator.length, measure, 0);
        if (measure.length > MAX_JOIN_LENGTH) {
          throw new InterpreterError(`Array '${name}' would produce more than ${MAX_JOIN_LENGTH} chars`);
        }
        this.work(measure.work);
        return name === 'join' && args.length > 0 ? [given, ...args.slice(1)] : args;
      }
      // Without a comparison function the engine compares the items as text: strings as they
      // are, and an array among the items joined, again for every comparison.
      case 'sort':
      case 'toSorted': {
        if (typeof args[0] === 'function') return args;
        const measure = newTextMeasure();
        let chars = 0;
        for (let i = 0; i < receiver.length && measure.length <= MAX_JOIN_LENGTH; i++) {
          const item: unknown = receiver[i];
          if (Array.isArray(item)) measureArrayText(item, 1, measure, 1);
          else chars += typeof item === 'string' ? item.length : 32;
        }
        if (measure.length > MAX_JOIN_LENGTH) throw new InterpreterError(TEXT_TOO_LONG);
        // A sort compares each item about as often as the array can be halved, and a comparison
        // of two texts that start alike reads them to where they differ: the engine does all of
        // it in one step, so it is counted, and refused when it could be too much for one.
        const compared = (chars + measure.length) * (Math.ceil(Math.log2(receiver.length + 1)) + 6);
        if (compared > MAX_CALL_WORK) {
          throw new InterpreterError(`Array '${name}' would compare more text than one call may`);
        }
        this.work(compared);
        return args;
      }
      // Growth by the arguments (a spread makes them many): charged before it happens.
      case 'push':
      case 'unshift':
        if (receiver.length + args.length > MAX_ARRAY_LENGTH) tooLong();
        this.charge(args.length * 8);
        return args;
      case 'splice':
      case 'toSpliced': {
        const added = Math.max(0, args.length - 2);
        if (receiver.length + added > MAX_ARRAY_LENGTH) tooLong();
        if (name === 'splice') this.charge(added * 8);
        return args;
      }
      // A new array of the receiver and every array among the arguments: one array, given many
      // times, is small in memory and large once copied.
      case 'concat': {
        let length = receiver.length;
        for (let i = 0; i < args.length && length <= MAX_ARRAY_LENGTH; i++) {
          const arg: unknown = args[i];
          length += Array.isArray(arg) ? arg.length : 1;
        }
        if (length > MAX_ARRAY_LENGTH) tooLong();
        return args;
      }
      case 'flat': {
        // The depth is converted once: the depth that is measured is the depth the engine gets
        const given = convertedOnce(args[0], Number);
        const depth = given === undefined ? 1 : Number(given);
        if (flatLength(receiver, Number.isNaN(depth) ? 0 : depth, MAX_ARRAY_LENGTH) > MAX_ARRAY_LENGTH) tooLong();
        return args.length === 0 ? args : [given, ...args.slice(1)];
      }
      default:
        return args;
    }
  }

  /**
   * `array.toLocaleString(locales, options)`: the text of every item in the locale's format,
   * joined by commas, as the engine writes it. The engine does it in one step and the length of
   * what an item becomes is not known beforehand (a number can take hundreds of chars with the
   * right options), so the items are converted here one at a time: each counts as a step, and
   * the text is refused as soon as it is longer than a script's longest text.
   */
  private arrayLocaleText(
    array: unknown[],
    args: unknown[],
    active: Set<unknown[]>,
    written: { length: number },
    depth: number,
  ): string {
    if (depth > MAX_TEXT_NESTING) throw new InterpreterError(TEXT_TOO_LONG);
    const parts: string[] = [];
    active.add(array);
    try {
      for (let i = 0; i < array.length; i++) {
        this.tick();
        const item: unknown = array[i];
        let text = '';
        if (Array.isArray(item) && (item as { toLocaleString?: unknown }).toLocaleString === ArrayProtoToLocaleString) {
          // The engine writes nothing for an array it is already converting
          if (!active.has(item)) text = this.arrayLocaleText(item, args, active, written, depth + 1);
        } else if (item !== null && item !== undefined) {
          text = String((item as { toLocaleString(...options: unknown[]): unknown }).toLocaleString(...args));
          written.length += text.length;
        }
        if (i > 0) written.length += 1;
        if (written.length > MAX_JOIN_LENGTH) {
          throw new InterpreterError(`Array 'toLocaleString' would produce more than ${MAX_JOIN_LENGTH} chars`);
        }
        parts.push(text);
      }
    } finally {
      active.delete(array);
    }
    return parts.join(',');
  }

  private callbackInvoker(callback: unknown, depth: number): (...args: unknown[]) => Promise<unknown> {
    if (!this.interpretedFunctions.has(callback as object)) {
      return (...args) => this.callFunction(callback, undefined, args, depth);
    }
    const interpreted = callback as (...args: unknown[]) => Promise<unknown>;
    return (...args) => this.withCallerDepth(depth, () => interpreted(...args));
  }

  private async mapItems(items: unknown[], callback: unknown, depth: number): Promise<unknown[]> {
    const invoke = this.callbackInvoker(callback, depth);
    const mapped: unknown[] = [];
    this.charge(items.length * 8);
    for (let index = 0; index < items.length; index++) {
      this.tick();
      mapped.push(await invoke(items[index], index));
    }
    return mapped;
  }

  private async replaceMatches(
    name: string,
    text: string,
    pattern: string,
    callback: unknown,
    depth: number,
  ): Promise<string> {
    const invoke = this.callbackInvoker(callback, depth);
    const parts: string[] = [];
    let length = text.length;
    let copied = 0;
    let match = this.findForward(text, pattern, 0);
    while (match !== -1) {
      this.tick();
      this.charge(MATCH_BYTES);
      const replacement = this.keyText(await invoke(pattern, match, text));
      length += replacement.length - pattern.length;
      if (length > MAX_STRING_OP_LENGTH && length > text.length) {
        throw new InterpreterError(
          `String '${name}' could produce more than ${MAX_STRING_OP_LENGTH} chars with this replacement`,
        );
      }
      parts.push(text.substring(copied, match), replacement);
      copied = match + pattern.length;
      match = name === 'replace' ? -1 : this.findForward(text, pattern, match + Math.max(pattern.length, 1));
    }
    parts.push(text.substring(copied));
    const result = parts.join('');
    this.work(result.length * WRITE_WORK);
    this.chargeValue(result);
    return result;
  }

  /**
   * Async implementations of the higher-order array methods, so interpreter
   * callbacks (which are async — they may `await` tool calls) are awaited. Each
   * iteration ticks the step budget.
   */
  private async callArrayMethod(arr: unknown[], method: string, args: unknown[], depth: number): Promise<unknown> {
    // The callback is a call the array method makes, `depth` calls deep: every iteration says
    // so again, because the method waits for the callback in between. A function of the script
    // is called as it is. Anything else (a built-in such as `String`, a host function, a bound
    // function) is called the way a call the script writes is: with the checks of
    // {@link checkBuiltinCall}, and what it returns charged to the budget.
    const callback: unknown = args[0];
    const interpreted = this.interpretedFunctions.has(callback as object)
      ? (callback as (...callbackArgs: unknown[]) => unknown)
      : undefined;
    const cb = this.callbackInvoker(callback, depth);
    const each = (i: number): Promise<unknown> => {
      this.tick();
      return cb(arr[i], i, arr);
    };
    switch (method) {
      case 'map': {
        const out: unknown[] = [];
        for (let i = 0; i < arr.length; i++) {
          const mapped = await each(i);
          this.charge(SLOT_BYTES);
          out.push(mapped);
        }
        return out;
      }
      case 'flatMap': {
        const out: unknown[] = [];
        for (let i = 0; i < arr.length; i++) {
          const v = await each(i);
          if (Array.isArray(v)) this.spreadInto(out, v);
          else {
            this.charge(SLOT_BYTES);
            out.push(v);
          }
        }
        return out;
      }
      case 'filter': {
        const out: unknown[] = [];
        for (let i = 0; i < arr.length; i++) {
          if (!truthy(await each(i))) continue;
          this.charge(SLOT_BYTES);
          out.push(arr[i]);
        }
        return out;
      }
      case 'forEach':
        for (let i = 0; i < arr.length; i++) await each(i);
        return undefined;
      case 'some':
        for (let i = 0; i < arr.length; i++) if (truthy(await each(i))) return true;
        return false;
      case 'every':
        for (let i = 0; i < arr.length; i++) if (!truthy(await each(i))) return false;
        return true;
      case 'find':
        for (let i = 0; i < arr.length; i++) if (truthy(await each(i))) return arr[i];
        return undefined;
      case 'findIndex':
        for (let i = 0; i < arr.length; i++) if (truthy(await each(i))) return i;
        return -1;
      case 'findLast':
        for (let i = arr.length - 1; i >= 0; i--) if (truthy(await each(i))) return arr[i];
        return undefined;
      case 'findLastIndex':
        for (let i = arr.length - 1; i >= 0; i--) if (truthy(await each(i))) return i;
        return -1;
      case 'reduce':
      case 'reduceRight': {
        const reducer = cb as unknown as (acc: unknown, v: unknown, i: number, a: unknown[]) => Promise<unknown>;
        const fromRight = method === 'reduceRight';
        const length = arr.length;
        const indexOf = (n: number): number => (fromRight ? length - 1 - n : n);
        let acc: unknown;
        let start = 0;
        if (args.length > 1) acc = args[1];
        else {
          if (arr.length === 0) throw new TypeError('Reduce of empty array with no initial value');
          acc = arr[indexOf(0)];
          start = 1;
        }
        // What is still owed for `acc` while it is a text the callback appends to
        let owed = 0;
        for (let n = start; n < length; n++) {
          this.tick();
          const index = indexOf(n);
          let pending: Promise<unknown>;
          if (interpreted !== undefined && typeof acc === 'string') {
            // A function of the script is told what is owed for the text it is handed, and
            // answers with what is owed for the text it returns (see AccumulatedText)
            this.accumulatorOwed = owed;
            try {
              pending = reducer(acc, arr[index], index, arr);
            } finally {
              this.accumulatorOwed = undefined;
            }
          } else {
            pending = reducer(acc, arr[index], index, arr);
          }
          const next = await pending;
          if (next instanceof AccumulatedText) {
            acc = next.value;
            owed = next.owed;
          } else {
            acc = next;
            owed = 0;
          }
        }
        // The result is a value like any other: what is owed for it is paid before the script has it
        if (owed > 0) this.charge(owed);
        return acc;
      }
      case 'sort':
      case 'toSorted': {
        // As the engine: holes skipped, `undefined` last and never compared, the array written after the sort
        const sortsInPlace = method === 'sort';
        if (sortsInPlace) this.assertChangeable(arr);
        const length = arr.length;
        // The items and the merge buffer are charged before they are filled; every slot read is work
        this.charge(length * 16);
        this.work(length * SLOT_WORK);
        const items: unknown[] = [];
        for (let i = 0; i < length; i++) {
          if (!sortsInPlace || i in arr) items.push(arr[i]);
        }
        const scratch: unknown[] = new Array(items.length);
        const compare = cb as unknown as (left: unknown, right: unknown) => Promise<unknown>;
        const sorted = await mergeSorted(items, scratch, async (left, right) => {
          this.tick();
          if (left === undefined) return right !== undefined;
          if (right === undefined) return false;
          return this.binary('>', await compare(left, right), 0) === true;
        });
        if (!sortsInPlace) return sorted;
        this.assertChangeable(arr);
        this.work(length * SLOT_WORK);
        for (let i = 0; i < sorted.length; i++) {
          arr[i] = sorted[i];
        }
        for (let i = sorted.length; i < length; i++) {
          delete arr[i];
        }
        return arr;
      }
      default:
        throw new InterpreterError(`Unsupported array method: ${method}`);
    }
  }

  private async evalAssignment(node: ESTree.AssignmentExpression, scope: Scope): Promise<unknown> {
    if (node.operator === '=') {
      if (node.left.type === 'MemberExpression') {
        // The target is worked out before the value, as in ECMAScript.
        const { object, key } = await this.evalMemberTarget(node.left, scope, true);
        const assigned = await this.evalExpr(node.right, scope);
        this.writeMember(object, key, assigned);
        return assigned;
      }
      const value = await this.evalExpr(node.right, scope);
      await this.applyPattern(node.left, value, scope, 'assign', node.right);
      return value;
    }

    const ref = await this.resolveReference(node.left, scope);
    const current = ref.get();
    // `a ||= b`, `a &&= b`, `a ??= b`: the right side is only evaluated when it is assigned.
    if (node.operator === '||=' || node.operator === '&&=' || node.operator === '??=') {
      const assign =
        node.operator === '||='
          ? !truthy(current)
          : node.operator === '&&='
            ? truthy(current)
            : current === null || current === undefined;
      if (!assign) return current;
      const value = await this.evalExpr(node.right, scope);
      ref.set(value);
      return value;
    }
    // Compound assignment: x += y, etc.
    const next = this.binary(node.operator.slice(0, -1), current, await this.evalExpr(node.right, scope));
    ref.set(next);
    return next;
  }

  /**
   * Give the names in a pattern their values: a declaration (`const` / `let`), a parameter list
   * or an assignment (`[a, o.b] = …`). Defaults and rest elements are handled here.
   */
  private async applyPattern(
    pattern: ESTree.Pattern,
    value: unknown,
    scope: Scope,
    mode: PatternMode,
    source?: PatternSource,
  ): Promise<void> {
    switch (pattern.type) {
      case 'Identifier':
        if (mode === 'assign') scope.set(pattern.name, value);
        else scope.declare(pattern.name, value, mode === 'let');
        return;
      case 'MemberExpression': {
        if (mode !== 'assign') throw new InterpreterError('Unsupported binding pattern: MemberExpression');
        const { object, key } = await this.evalMemberTarget(pattern, scope, true);
        this.writeMember(object, key, value);
        return;
      }
      case 'AssignmentPattern':
        await this.applyPattern(
          pattern.left,
          value === undefined ? await this.evalExpr(pattern.right, scope) : value,
          scope,
          mode,
          source,
        );
        return;
      case 'ArrayPattern': {
        const refusal = notIterableText(value, mode === 'assign' && source !== 'loop' ? undefined : source);
        const items = this.itemsFor(pattern.elements, value, refusal);
        for (let i = 0; i < pattern.elements.length; i++) {
          const element = pattern.elements[i];
          if (!element) continue;
          const taker = element.type === 'RestElement' ? element.argument : element;
          await this.applyPattern(taker, items[i], scope, mode, 'nested');
        }
        return;
      }
      case 'ObjectPattern': {
        if (value === null || value === undefined) {
          throw new TypeError(notDestructurableText(pattern, value, source));
        }
        const members = value as Record<string, unknown>;
        const taken = new Set<string>();
        for (const prop of pattern.properties) {
          if (prop.type === 'RestElement') {
            const rest: Record<string, unknown> = {};
            for (const key of Object.keys(members)) {
              this.tick();
              if (taken.has(key) || BLOCKED_KEYS.has(key)) continue;
              assertStorable(rest, key, members[key]);
              this.charge(MEMBER_BYTES);
              rest[key] = members[key];
            }
            await this.applyPattern(prop.argument, rest, scope, mode, 'nested');
            continue;
          }
          // Resolve the key for BOTH identifier (`{ constructor: x }`) and string/number literal
          // (`{ "constructor": x }`) forms. Reading only `prop.key.name` left literal keys as
          // `undefined`, so a blocked key smuggled as a string literal escaped this check (GHSA-3279).
          if (prop.computed) throw new InterpreterError('Computed destructuring keys are not allowed');
          let key: string;
          if (prop.key.type === 'Identifier') key = prop.key.name;
          else if (prop.key.type === 'Literal') key = String(prop.key.value);
          else throw new InterpreterError('Unsupported destructuring key');
          if (BLOCKED_KEYS.has(key)) throw new InterpreterError(`Forbidden destructured key: ${key}`);
          taken.add(key);
          await this.applyPattern(prop.value, readProperty(members, key), scope, mode, 'nested');
        }
        return;
      }
      default:
        throw new InterpreterError(`Unsupported binding pattern: ${pattern.type}`);
    }
  }

  /** A new array of the items from `start` on: for a rest parameter, and for the arguments of `call` after the receiver. */
  private restOf(items: unknown[], start: number): unknown[] {
    this.charge((items.length - start) * SLOT_BYTES);
    return items.slice(start);
  }

  /**
   * Build an interpreter-backed function (declaration / arrow / expression).
   *
   * @param isKept - Whether the script can hold the function: it is charged then, with the
   *   variables around it that no function held before
   */
  private makeFunction(
    node: FunctionNode,
    closure: Scope,
    name = node.type === 'ArrowFunctionExpression' ? '' : (node.id?.name ?? ''),
    isKept = true,
  ): (...args: unknown[]) => Promise<unknown> {
    if (node.generator) throw new InterpreterError('Generator functions are not supported');
    // A named function expression can call itself by its name, which only its own body sees.
    const selfName = node.type === 'FunctionExpression' && node.id ? node.id.name : undefined;
    const outer = selfName === undefined ? closure : closure.child();
    if (isKept) {
      this.charge(FUNCTION_BYTES);
      outer.capture();
    }
    // One small function each, named as it is made (a name that is defined later takes more than
    // the function itself): what a call does is shared
    const interpreted = { [name]: (...args: unknown[]) => this.startCall(node, outer, args) }[name];
    this.interpretedFunctions.add(interpreted);
    if (selfName !== undefined) outer.declare(selfName, interpreted, false);
    return interpreted;
  }

  /** Start a call of a function of the script, from whatever {@link callerDepth} says. */
  private startCall(node: FunctionNode, outer: Scope, args: unknown[]): Promise<unknown> {
    // Read and taken as the function is called, before anything of it is awaited: it is meant for
    // this call and no other
    const accumulatorOwed = this.accumulatorOwed;
    this.accumulatorOwed = undefined;
    const result = this.runCall(node, outer, args, this.callerDepth, accumulatorOwed);
    // Whoever awaits this promise still sees a rejection. This handler only keeps a call that
    // nobody awaits (a callback a host built-in invoked and dropped) from becoming an unhandled
    // rejection, which by default ends the host process.
    result.then(undefined, ignoreRejection);
    return result;
  }

  private async runCall(
    node: FunctionNode,
    outer: Scope,
    args: unknown[],
    callerDepth: number,
    accumulatorOwed: number | undefined,
  ): Promise<unknown> {
    // Counted here, where the function starts, so that it holds whoever calls it: the
    // interpreter for a call the script writes, or a built-in that was handed the function.
    const held = heldByCall(node);
    const fnScope = outer.activation(this.enterCall(callerDepth, held));
    try {
      for (let i = 0; i < node.params.length; i++) {
        const param = node.params[i];
        if (param.type === 'RestElement') {
          await this.applyPattern(param.argument, this.restOf(args, i), fnScope, 'let');
          break;
        }
        await this.applyPattern(param, args[i], fnScope, 'let');
      }
      // Called by `reduce` with a text: the parameter that holds it is a variable that is
      // appended to, with what `reduce` still owes for the text
      const first = node.params[0];
      if (accumulatorOwed !== undefined && first?.type === 'Identifier' && typeof args[0] === 'string') {
        const accumulator = fnScope.slot(first.name);
        if (accumulator !== undefined) {
          accumulator.owed = accumulatorOwed;
          fnScope.accumulator = first.name;
        }
      }
      if (node.body.type === 'BlockStatement') {
        await this.execBlock(node.body.body, fnScope);
        return undefined;
      }
      return await this.evalReturned(node.body, fnScope); // arrow shorthand
    } catch (e) {
      if (e instanceof ReturnSignal) return e.value;
      if (node.async) this.markRejection(e);
      throw e;
    } finally {
      this.leaveCall(held);
    }
  }

  /** A computed property key as text. An array as a key is its items, joined. */
  private keyText(value: unknown): string {
    this.arrayOperands(value);
    this.bigIntAsText(value);
    // The engine reads a key through to look it up
    this.work(operandSize(value));
    const key = String(value);
    this.charge(nameBytes(value, key));
    return key;
  }

  private async propKey(prop: ESTree.Property, scope: Scope): Promise<string> {
    if (prop.computed) return this.keyText(await this.evalExpr(prop.key as ESTree.Expression, scope));
    if (prop.key.type === 'Identifier') return prop.key.name;
    if (prop.key.type === 'Literal') return String(prop.key.value);
    throw new InterpreterError('Unsupported property key');
  }

  private readGlobal(name: string): unknown {
    // `__proto__` is never a global, whatever the object that holds the globals was built from
    if (name !== '__proto__' && Object.prototype.hasOwnProperty.call(this.globals, name)) return this.globals[name];
    throw new ReferenceError(`${name} is not defined`);
  }
}

// ── helpers ───────────────────────────────────────────────────────────────--
/** The items in order, stable, in O(n log n) comparisons: a bottom-up merge sort between two buffers. */
async function mergeSorted(
  items: unknown[],
  scratch: unknown[],
  comesAfter: (left: unknown, right: unknown) => Promise<boolean>,
): Promise<unknown[]> {
  let source = items;
  let target = scratch;
  for (let width = 1; width < source.length; width *= 2) {
    for (let start = 0; start < source.length; start += 2 * width) {
      const middle = Math.min(start + width, source.length);
      const end = Math.min(start + 2 * width, source.length);
      let left = start;
      let right = middle;
      let next = start;
      while (left < middle && right < end) {
        if (await comesAfter(source[left], source[right])) {
          target[next] = source[right];
          right++;
        } else {
          target[next] = source[left];
          left++;
        }
        next++;
      }
      while (left < middle) {
        target[next] = source[left];
        left++;
        next++;
      }
      while (right < end) {
        target[next] = source[right];
        right++;
        next++;
      }
    }
    const merged = target;
    target = source;
    source = merged;
  }
  return source;
}

function truthy(v: unknown): boolean {
  return Boolean(v);
}
function isIterable(v: unknown): boolean {
  return v != null && typeof (v as { [Symbol.iterator]?: unknown })[Symbol.iterator] === 'function';
}

/**
 * Whether a value is data a script may change: an array, or an object whose prototype is
 * `Object.prototype` or nothing. That is what literals, `JSON.parse` and tool results are made of.
 *
 * The two prototypes themselves fit that description (`Array.prototype` is an array, and the
 * prototype of `Object.prototype` is nothing) and are nobody's data: every object and array of the
 * process inherits from them.
 */
export function isScriptData(value: unknown): boolean {
  if (value === Object.prototype || value === Array.prototype) return false;
  if (Array.isArray(value)) return true;
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** What a built-in reads when it is given `value`: the chars of a text, the items of an array. */
function operandSize(value: unknown): number {
  return typeof value === 'string' || Array.isArray(value) ? value.length : 0;
}

/** The size of a text of `chars` chars, in whole megabytes. */
function megabytesOf(chars: number): number {
  return Math.round((chars * 2) / 1024 / 1024);
}

/** The items of an object that has a `length`, as the engine lists them, up to the longest array a script may make. */
export function arrayLikeItems(source: object): unknown[] {
  if (Array.isArray(source)) return [...source];
  const length = Math.max(integerOf((source as { length?: unknown }).length), 0);
  if (length > MAX_ARRAY_LENGTH) throw new RangeError(`An array cannot be longer than ${MAX_ARRAY_LENGTH} items`);
  return Array.from({ length }, (_, index) => (source as Record<number, unknown>)[index]);
}

/** A position or count as the engine reads it: a whole number, 0 when it is not a number. */
function integerOf(value: unknown): number {
  const number = Number(value);
  return Number.isNaN(number) ? 0 : Math.trunc(number);
}

/**
 * The text a match is replaced by, for a search for a text: `$$` is a dollar sign, `$&` the
 * match, `` $` `` the text before it and `$'` the text after it. Nothing else is a pattern here
 * (a search for a text has no groups).
 */
function expandReplacement(template: string, text: string, at: number, matched: string): string {
  if (!template.includes('$')) return template;
  let out = '';
  for (let i = 0; i < template.length; i++) {
    const next = template[i] === '$' ? template[i + 1] : undefined;
    if (next === '$') out += '$';
    else if (next === '&') out += matched;
    else if (next === '`') out += text.substring(0, at);
    else if (next === "'") out += text.substring(at + matched.length);
    else {
      out += template[i];
      continue;
    }
    i++;
  }
  return out;
}

/**
 * An argument a built-in converts, converted here instead when the conversion is one the engine
 * would repeat: of an object, whose answer need not be the same twice. Any other value is passed
 * on as it is, and the engine converts it (or refuses it) as it always does.
 */
function convertedOnce(value: unknown, convert: (value: unknown) => unknown): unknown {
  return typeof value === 'object' && value !== null ? convert(value) : value;
}

/**
 * Check `array[key] = value` against the longest array a script may make, wherever the write is
 * made: an assignment, or a built-in that copies members onto an array.
 *
 * @returns What to write (a length is converted here, once: the number that is checked is the
 *   number that is set) and the length the array has afterwards
 * @throws InterpreterError when the array would be longer than {@link MAX_ARRAY_LENGTH}
 */
export function checkArrayWrite(
  array: unknown[],
  key: string,
  value: unknown,
  currentLength: number = array.length,
): { value: unknown; length: number } {
  if (key === 'length') value = convertedOnce(value, Number);
  const length = arrayLengthAfterWrite(currentLength, key, value);
  if (length > MAX_ARRAY_LENGTH) {
    throw new InterpreterError(`An array cannot be longer than ${MAX_ARRAY_LENGTH} items`);
  }
  return { value, length };
}

/**
 * What `name`, the text of `value`, is charged where it names a member: it is written for that,
 * unless the value is a text already or the number of a slot.
 */
export function nameBytes(value: unknown, name: string): number {
  if (value === null || typeof value === 'string' || Number.isInteger(value)) return 0;
  return typeof value === 'object' || typeof value === 'bigint' || typeof value === 'number' ? name.length * 2 : 0;
}

/** Whether a key names a slot of an array: a canonical non-negative integer. Any other key is a plain property. */
function isIndex(key: string): boolean {
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && String(index) === key;
}

/**
 * Whether `object[key] = value` gives a value of the script a member it does not have. A slot of
 * an array is none: it is charged with the length of the array.
 */
export function addsMember(object: object, key: string): boolean {
  return !Object.prototype.hasOwnProperty.call(object, key) && !(Array.isArray(object) && isIndex(key));
}

/** The length an array of `currentLength` has after `array[key] = value`. */
function arrayLengthAfterWrite(currentLength: number, key: string, value: unknown): number {
  if (key === 'length') {
    const length = Number(value);
    if (!Number.isInteger(length) || length < 0) throw new RangeError('Invalid array length');
    return length;
  }
  return isIndex(key) ? Math.max(currentLength, Number(key) + 1) : currentLength;
}
