/**
 * `JSON.stringify` of a sandbox realm: written in one pass that counts its output, charges it to `memoryLimit` and checks the deadline.
 *
 * @packageDocumentation
 */

import { numericLiteral } from './enclave-options';
import { REALM_TICK_FN } from './deadline-guard';

/** The most a script's `JSON.stringify` may produce, in bytes of the memory accounting (two per char), as in the interpreter. */
export const MAX_JSON_TEXT_BYTES = 32 * 1024 * 1024;

/** Chars written between two charges to the memory tracker. */
export const JSON_CHARGE_CHARS = 8192;

/** Members written between two deadline checks. */
export const JSON_MEMBERS_PER_TICK = 32;

/** Chars of one string scanned between two deadline checks. */
export const JSON_CHARS_PER_TICK = 256;

/** Strings at least this long are measured, and their size charged, before they are quoted. */
export const JSON_MEASURED_CHARS = 1024;

/**
 * Source that replaces the realm's `JSON.stringify` with one that writes the same text within its budget; run it after `__safe_tick`, `__host_memory_track__` and `__host_is_boxed__` are defined.
 *
 * @param memoryLimit The execution's memory limit in bytes, 0 for none
 */
export function realmJsonSource(memoryLimit: number): string {
  return `
(function (memoryLimit, track, tick, isBoxed) {
  'use strict';
  var apply = Reflect.apply;
  var isArray = Array.isArray;
  var keysOf = Object.keys;
  var objectCreate = Object.create;
  var defineProperty = Object.defineProperty;
  var numberValueOf = Number.prototype.valueOf;
  var stringValueOf = String.prototype.valueOf;
  var booleanValueOf = Boolean.prototype.valueOf;
  var bigintValueOf = typeof BigInt === 'function' ? BigInt.prototype.valueOf : undefined;
  var charCodeAt = String.prototype.charCodeAt;
  var stringSlice = String.prototype.slice;
  var StringCtor = String;
  var TypeErrorCtor = TypeError;
  var RangeErrorCtor = RangeError;
  var json = JSON;
  var quoteText = json.stringify;
  var regExpExec = RegExp.prototype.exec;
  // A char JSON.stringify writes as an escape: a quote, a backslash, a control char or a surrogate
  var ESCAPED = /["\\\\\\u0000-\\u001f\\ud800-\\udfff]/;
  var MAX_SAFE_INTEGER = 9007199254740991;
  var CHARGE_CHARS = ${JSON_CHARGE_CHARS};
  var MEMBERS_PER_TICK = ${JSON_MEMBERS_PER_TICK};
  var CHARS_PER_TICK = ${JSON_CHARS_PER_TICK};
  var MEASURED_CHARS = ${JSON_MEASURED_CHARS};
  var CAP_CHARS = ${MAX_JSON_TEXT_BYTES / 2};
  var limited = memoryLimit > 0 && typeof track === 'function';
  // The budget of one call: the memory limit, and never more than the cap
  var limitBinds = limited && memoryLimit / 2 <= CAP_CHARS;
  var maxChars = limitBinds ? (memoryLimit - (memoryLimit % 2)) / 2 : CAP_CHARS;
  var SPACES = '          ';

  function hasSlot(valueOf, value) {
    try {
      apply(valueOf, value, []);
      return true;
    } catch (e) {
      return false;
    }
  }

  function toInteger(value) {
    var number = +value;
    if (number !== number) return 0;
    if (number === Infinity || number === -Infinity) return number;
    return number < 0 ? -((-number) - ((-number) % 1)) : number - (number % 1);
  }

  function toLength(value) {
    if (typeof value === 'number' && (value >>> 0) === value) return value;
    var integer = toInteger(value);
    if (integer <= 0) return 0;
    return integer > MAX_SAFE_INTEGER ? MAX_SAFE_INTEGER : integer;
  }

  function charge(state) {
    var bytes = state.pending * 2;
    state.pending = 0;
    if (bytes > 0) track(bytes);
  }

  function refuse(state) {
    // Past the memory limit, the tracker answers with the execution's memory-limit error
    if (limitBinds) charge(state);
    if (limitBinds) throw new RangeErrorCtor('JSON.stringify would exceed memory limit');
    throw new RangeErrorCtor('JSON.stringify would produce more than ' + (CAP_CHARS * 2 / 1024 / 1024) + 'MB of text');
  }

  // Counts chars before they are written, and charges them in batches
  function reserve(state, chars) {
    state.used += chars;
    if (limited) state.pending += chars;
    if (state.used > maxChars) refuse(state);
    if (limited && state.pending >= CHARGE_CHARS) charge(state);
  }

  function emit(state, text) {
    reserve(state, text.length);
    state.out += text;
  }

  function newline(state, indent) {
    reserve(state, 1 + indent.length);
    state.out += '\\n';
    state.out += indent;
  }

  // The length of the quoted text, counted the way JSON.stringify escapes it; a long scan checks the deadline
  function quotedLength(text) {
    var length = 2;
    // Counted in chars scanned: a surrogate pair moves i on by two
    var untilTick = CHARS_PER_TICK;
    for (var i = 0; i < text.length; i++) {
      if (i >= untilTick) {
        untilTick = i + CHARS_PER_TICK;
        if (tick !== null) tick();
      }
      var code = apply(charCodeAt, text, [i]);
      if (code === 0x22 || code === 0x5c) length += 2;
      else if (code < 0x20) length += (code === 8 || code === 9 || code === 10 || code === 12 || code === 13) ? 2 : 6;
      else if (code >= 0xd800 && code <= 0xdbff) {
        var next = i + 1 < text.length ? apply(charCodeAt, text, [i + 1]) : 0;
        if (next >= 0xdc00 && next <= 0xdfff) {
          length += 2;
          i++;
        } else length += 6;
      } else if (code >= 0xdc00 && code <= 0xdfff) length += 6;
      else length += 1;
    }
    return length;
  }

  // The exact length of a long text once quoted: its length and the quotes, unless it has a char to escape
  function measuredLength(text) {
    return apply(regExpExec, ESCAPED, [text]) === null ? text.length + 2 : quotedLength(text);
  }

  function emitQuoted(state, text) {
    if (text.length < MEASURED_CHARS) {
      var short = quoteText(text);
      reserve(state, short.length);
      state.out += short;
      return;
    }
    // A long text is measured and charged first: the run's budget sees it before it is quoted
    reserve(state, measuredLength(text));
    if (limited) charge(state);
    state.out += quoteText(text);
  }

  function tickMember(state) {
    if (--state.untilTick === 0) {
      state.untilTick = MEMBERS_PER_TICK;
      if (tick !== null) tick();
    }
  }

  // The kind of a boxed primitive, read from its internal slot as JSON.stringify reads it; no property of the value is read
  function unbox(value) {
    if (isArray(value)) return value;
    if (isBoxed !== null && isBoxed(value) !== true) return value;
    if (hasSlot(numberValueOf, value)) return +value;
    if (hasSlot(stringValueOf, value)) return StringCtor(value);
    if (hasSlot(booleanValueOf, value)) return apply(booleanValueOf, value, []);
    if (bigintValueOf !== undefined && hasSlot(bigintValueOf, value)) return apply(bigintValueOf, value, []);
    return value;
  }

  // SerializeJSONProperty up to the value it writes, for the value read from holder[key]: toJSON, the replacer, the boxed primitives
  function resolve(state, holder, key, value) {
    var type = typeof value;
    if (value !== null && (type === 'object' || type === 'function' || type === 'bigint')) {
      var toJSON = value.toJSON;
      if (typeof toJSON === 'function') value = apply(toJSON, value, [typeof key === 'string' ? key : StringCtor(key)]);
    }
    if (state.replacer !== undefined) value = apply(state.replacer, holder, [typeof key === 'string' ? key : StringCtor(key), value]);
    if (value !== null && typeof value === 'object') value = unbox(value);
    return value;
  }

  // The quoted key and its colon, written once per call and reused for every member of that name
  function emitKey(state, key) {
    var prefix = state.prefixes[key];
    if (prefix === undefined) {
      // A long key is measured and charged first, like a long text
      if (key.length >= MEASURED_CHARS) {
        var keyLength = measuredLength(key) + (state.gap === '' ? 1 : 2);
        reserve(state, keyLength);
        if (limited) charge(state);
        prefix = quoteText(key) + (state.gap === '' ? ':' : ': ');
        state.out += prefix;
        return;
      }
      prefix = quoteText(key) + (state.gap === '' ? ':' : ': ');
      state.prefixes[key] = prefix;
    }
    emit(state, prefix);
  }

  function isWritten(value) {
    var type = typeof value;
    return type !== 'undefined' && type !== 'function' && type !== 'symbol';
  }

  function enter(state, value) {
    var stack = state.stack;
    for (var i = 0; i < stack.length; i++) {
      if (stack[i] === value) throw new TypeErrorCtor('Converting circular structure to JSON');
    }
    stack[stack.length] = value;
  }

  function write(state, value, indent) {
    if (value === null) return emit(state, 'null');
    var type = typeof value;
    if (type === 'boolean') return emit(state, value ? 'true' : 'false');
    if (type === 'string') return emitQuoted(state, value);
    if (type === 'number') return emit(state, value - value === 0 ? StringCtor(value) : 'null');
    if (type === 'bigint') throw new TypeErrorCtor('Do not know how to serialize a BigInt');
    if (isArray(value)) return writeArray(state, value, indent);
    return writeObject(state, value, indent);
  }

  function writeObject(state, value, indent) {
    enter(state, value);
    var gap = state.gap;
    var inner = gap === '' ? indent : indent + gap;
    var keys = state.keys !== undefined ? state.keys : keysOf(value);
    var written = false;
    emit(state, '{');
    for (var i = 0; i < keys.length; i++) {
      tickMember(state);
      var key = keys[i];
      var member = resolve(state, value, key, value[key]);
      if (!isWritten(member)) continue;
      if (written) emit(state, ',');
      if (gap !== '') newline(state, inner);
      emitKey(state, key);
      write(state, member, inner);
      written = true;
    }
    if (written && gap !== '') newline(state, indent);
    emit(state, '}');
    state.stack.length = state.stack.length - 1;
  }

  function writeArray(state, value, indent) {
    enter(state, value);
    var gap = state.gap;
    var inner = gap === '' ? indent : indent + gap;
    var length = toLength(value.length);
    emit(state, '[');
    for (var i = 0; i < length; i++) {
      tickMember(state);
      if (i > 0) emit(state, ',');
      if (gap !== '') newline(state, inner);
      var item = resolve(state, value, i, value[i]);
      if (isWritten(item)) write(state, item, inner);
      else emit(state, 'null');
    }
    if (length > 0 && gap !== '') newline(state, indent);
    emit(state, ']');
    state.stack.length = state.stack.length - 1;
  }

  // The keys an array replacer names, in its order and once each
  function propertyList(state, replacer) {
    var list = [];
    var seen = objectCreate(null);
    var length = toLength(replacer.length);
    for (var k = 0; k < length; k++) {
      tickMember(state);
      var entry = replacer[k];
      var item;
      if (typeof entry === 'string') item = entry;
      else if (typeof entry === 'number') item = StringCtor(entry);
      else if (entry !== null && typeof entry === 'object' && (hasSlot(stringValueOf, entry) || hasSlot(numberValueOf, entry))) item = StringCtor(entry);
      else continue;
      if (seen[item] === true) continue;
      seen[item] = true;
      list[list.length] = item;
    }
    return list;
  }

  function gapOf(space) {
    if (space !== null && typeof space === 'object') {
      if (hasSlot(numberValueOf, space)) space = +space;
      else if (hasSlot(stringValueOf, space)) space = StringCtor(space);
    }
    if (typeof space === 'number') {
      var count = toInteger(space);
      if (count > 10) count = 10;
      return count >= 1 ? apply(stringSlice, SPACES, [0, count]) : '';
    }
    if (typeof space === 'string') return space.length <= 10 ? space : apply(stringSlice, space, [0, 10]);
    return '';
  }

  // A method: like the built-in, it is not a constructor and has no prototype
  var methods = {
    stringify(value, replacer, space) {
      var state = { replacer: undefined, keys: undefined, gap: '', stack: [], out: '', used: 0, pending: 0, untilTick: MEMBERS_PER_TICK, prefixes: objectCreate(null) };
      if (typeof replacer === 'function') state.replacer = replacer;
      else if (isArray(replacer)) state.keys = propertyList(state, replacer);
      state.gap = gapOf(space);
      var wrapper = {};
      defineProperty(wrapper, '', { value: value, writable: true, enumerable: true, configurable: true });
      try {
        var root = resolve(state, wrapper, '', value);
        if (!isWritten(root)) return undefined;
        write(state, root, '');
      } catch (error) {
        // The text written before a throw is charged too; past the limit, the tracker's error is thrown instead
        if (limited) charge(state);
        throw error;
      }
      if (limited) charge(state);
      return state.out;
    }
  };
  defineProperty(json, 'stringify', { value: methods.stringify, writable: true, enumerable: false, configurable: true });
})(${numericLiteral('memoryLimit', memoryLimit)}, (typeof __host_memory_track__ === 'function') ? __host_memory_track__ : null, (typeof ${REALM_TICK_FN} === 'function') ? ${REALM_TICK_FN} : null, (typeof __host_is_boxed__ === 'function') ? __host_is_boxed__ : null);
`.trim();
}
