/**
 * Routes a script's console calls to a host `consoleHandler` instead of the host console.
 *
 * @packageDocumentation
 */

import { MEMBERS_PER_TICK, utf8LengthWithin } from './bounded-json';
import { hasHostStackReserve } from './stack-reserve';

/** A console method a script can call. */
export type ConsoleLevel = 'log' | 'info' | 'warn' | 'error' | 'debug';

/**
 * Receives each console call of a script as its level and formatted line. Its return value is
 * ignored and anything it throws or rejects with is swallowed.
 *
 * It is not called for a console call a script makes with the stack nearly full (less than
 * HOST_STACK_RESERVE_BYTES left, see ./stack-reserve): that line is dropped. A handler that
 * started there would be cut off wherever the stack ends, which for one that writes to
 * `process.stdout` leaves the stream unusable for the rest of the process.
 */
export type ConsoleHandler = (level: ConsoleLevel, message: string) => void;

export interface ConsoleLimits {
  maxConsoleCalls: number;
  /** The most bytes all lines together take in UTF-8 */
  maxConsoleOutputBytes: number;
}

const CONSOLE_LEVELS: ReadonlySet<unknown> = new Set<ConsoleLevel>(['log', 'info', 'warn', 'error', 'debug']);

const ignoreRejection = (): undefined => undefined;

/**
 * Host end of the sandbox console for one execution: accepts only a known level and a string,
 * re-applies the limits, and never returns a value or throws.
 */
export function createConsoleSink(
  handler: ConsoleHandler,
  limits: ConsoleLimits,
): (level: unknown, message: unknown) => void {
  let callCount = 0;
  let totalBytes = 0;

  return (level: unknown, message: unknown): void => {
    if (!CONSOLE_LEVELS.has(level) || typeof message !== 'string') return;
    callCount++;
    totalBytes += utf8LengthWithin(message, limits.maxConsoleOutputBytes);
    if (callCount > limits.maxConsoleCalls || totalBytes > limits.maxConsoleOutputBytes) return;
    try {
      if (!hasHostStackReserve()) return;
      Promise.resolve(handler(level as ConsoleLevel, message)).catch(ignoreRejection);
    } catch {
      // The handler's errors never reach the script.
    }
  };
}

/** Source of a factory of `textWithin(value, limit)` (see ./bounded-json) for a realm, given its own built-ins, a value to throw and its deadline check. */
export const TEXT_WITHIN_SOURCE = `
(function (isArray, toText, WeakSetCtor, objectCreate, tooLarge, tick) {
  'use strict';
  var apply = Reflect.apply;
  var weakHas = WeakSetCtor.prototype.has;
  var weakAdd = WeakSetCtor.prototype.add;
  var weakDelete = WeakSetCtor.prototype['delete'];
  function lengthOf(array) {
    var length = array.length;
    return typeof length === 'number' && length > 0 ? length : 0;
  }
  return function textWithin(value, limit) {
    if (!isArray(value)) {
      var converted = toText(value);
      if (converted.length > limit) throw tooLarge;
      return converted;
    }
    var text = '';
    var visits = 0;
    var joining = new WeakSetCtor();
    // The arrays being joined, outermost first, with their lengths and the next index of each
    var arrays = objectCreate(null);
    var lengths = objectCreate(null);
    var next = objectCreate(null);
    var depth = 1;
    arrays[0] = value;
    lengths[0] = lengthOf(value);
    next[0] = 0;
    apply(weakAdd, joining, [value]);
    while (depth > 0) {
      var top = depth - 1;
      var index = next[top];
      if (index >= lengths[top]) {
        apply(weakDelete, joining, [arrays[top]]);
        arrays[top] = undefined;
        depth--;
        continue;
      }
      if (++visits > limit + 1) throw tooLarge;
      if (tick && visits % ${MEMBERS_PER_TICK} === 0) tick();
      next[top] = index + 1;
      if (index > 0) {
        text += ',';
        if (text.length > limit) throw tooLarge;
      }
      var item = arrays[top][index];
      if (item === null || item === undefined) continue;
      if (isArray(item)) {
        if (apply(weakHas, joining, [item])) continue;
        apply(weakAdd, joining, [item]);
        arrays[depth] = item;
        lengths[depth] = lengthOf(item);
        next[depth] = 0;
        depth++;
        continue;
      }
      var piece = toText(item);
      if (text.length + piece.length > limit) throw tooLarge;
      text += piece;
    }
    return text;
  };
})
`.trim();

/**
 * Source of a factory of `utf8Length(text, limit)` for a realm, given its own `charCodeAt`: the
 * bytes a text takes in UTF-8, or something above `limit` where it takes more. Counting stops there.
 */
export const UTF8_LENGTH_SOURCE = `
(function (charCodeAt) {
  'use strict';
  var apply = Reflect.apply;
  return function utf8Length(text, limit) {
    // No char takes less than a byte, so a text of more chars than the limit is not read
    var bytes = text.length;
    for (var i = 0; i < text.length && bytes <= limit; i++) {
      var code = apply(charCodeAt, text, [i]);
      if (code < 0x80) continue;
      bytes += code < 0x800 ? 1 : 2;
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        // The two chars of a pair take four bytes together
        var next = apply(charCodeAt, text, [i + 1]);
        if (next >= 0xdc00 && next <= 0xdfff) i++;
      }
    }
    return bytes;
  };
})
`.trim();

/**
 * Evaluated in a sandbox realm, returns `install(write, maxCalls, maxBytes)`, which builds the
 * script's console there: a frozen, null-prototype object whose realm-local methods format their
 * arguments, enforce the limits with realm errors, then call `write(level, line)` and discard its
 * result and errors. (A string it throws is passed on: the deadline has passed, the line is not written.)
 */
export const CONSOLE_FACTORY_SOURCE = `
(function () {
  'use strict';
  var stringify = JSON.stringify;
  // The realm's own String, even where a sandbox global shadows it.
  var toText = ''.constructor;
  var freeze = Object.freeze;
  var RealmError = Error;
  var apply = Reflect.apply;
  var isArray = Array.isArray;
  var stringValueOf = ''.constructor.prototype.valueOf;
  var numberValueOf = (0).constructor.prototype.valueOf;
  var charCodeAt = ''.constructor.prototype.charCodeAt;
  // The deadline check of the realm (see ./deadline-guard), where there is one
  var tick = typeof __safe_tick === 'function' ? __safe_tick : null;

  // Whether a value has the internal slot that a built-in's valueOf reads.
  function hasSlot(valueOf, value) {
    try {
      apply(valueOf, value, []);
      return true;
    } catch (e) {
      return false;
    }
  }

  // The length of a text as JSON.stringify writes it, quotes and escapes included
  function quotedLength(text) {
    var length = 2;
    for (var i = 0; i < text.length; i++) {
      var code = apply(charCodeAt, text, [i]);
      if (code === 34 || code === 92 || code === 8 || code === 9 || code === 10 || code === 12 || code === 13) length += 2;
      else if (code < 32) length += 6;
      else if (code < 0xd800 || code > 0xdfff) length += 1;
      else {
        var next = code <= 0xdbff && i + 1 < text.length ? apply(charCodeAt, text, [i + 1]) : 0;
        if (next >= 0xdc00 && next <= 0xdfff) {
          length += 2;
          i++;
        } else length += 6;
      }
    }
    return length;
  }

  // The JSON text of a value, given up as soon as it would be longer than limit characters. A
  // value referenced many times is written as many times, so the text can be far longer than the
  // value is large. What each member adds is counted as JSON.stringify writes it, and the count
  // is a lower bound of its length (an escape only adds), so a text within the limit is never
  // given up. The members JSON.stringify visits are counted as well, also those it leaves out (a
  // function, undefined): at most as many as the limit has characters.
  var TOO_LARGE = {};
  // More members to visit than the limit has characters: the object is written as text instead
  var TOO_MANY = {};
  var textWithin = ${TEXT_WITHIN_SOURCE}(isArray, toText, WeakSet, Object.create, TOO_LARGE, tick);
  var utf8Length = ${UTF8_LENGTH_SOURCE}(charCodeAt);
  function stringifyWithin(value, limit) {
    var length = 0;
    var visits = 0;
    var root = true;
    return stringify(value, function (key, member) {
      if (++visits > limit) throw TOO_MANY;
      if (tick && visits % ${MEMBERS_PER_TICK} === 0) tick();
      // A String or Number object is written as what it converts to; converted here, the way
      // JSON.stringify converts it and once, so the count is of what is written. (An array is neither)
      if (member !== null && typeof member === 'object' && !isArray(member)) {
        if (hasSlot(stringValueOf, member)) member = toText(member);
        else if (hasSlot(numberValueOf, member)) member = +member;
      }
      var added;
      var kind = typeof member;
      if (kind === 'string') added = member.length + 2;
      else if (kind === 'number') added = member - member === 0 ? ('' + member).length : 4;
      else if (kind === 'boolean') added = member ? 4 : 5;
      else if (kind === 'object' || kind === 'bigint') added = member === null ? 4 : 2;
      else added = 0;
      var keyed = false;
      if (!root) {
        // An element of an array is written, as null if nothing else; a member of an object
        // that is written has its key in front of it.
        if (isArray(this)) added = added || 4;
        else if (added > 0) {
          added += key.length + 3;
          keyed = true;
        }
      }
      // Escapes only add: counted where the text may still fit, so the work stays in proportion to the limit
      if (length + added <= limit) {
        if (kind === 'string') added += quotedLength(member) - member.length - 2;
        if (keyed) added += quotedLength(key) - key.length - 2;
      }
      root = false;
      length += added;
      if (length > limit) throw TOO_LARGE;
      return member;
    });
  }

  // An argument as the line writes it: an object only within room (its JSON, or where JSON cannot, its text), else TOO_LARGE
  function formatArgument(value, room) {
    if (value === undefined) return 'undefined';
    if (value === null) return 'null';
    if (typeof value === 'object') {
      if (room <= 0) throw TOO_LARGE;
      try {
        var json = stringifyWithin(value, room);
        return json === undefined ? '' : json;
      } catch (e) {
        if (e === TOO_LARGE) throw e;
        // (Throws again where the time is over)
        if (tick) tick();
        return textWithin(value, room);
      }
    }
    return toText(value);
  }

  return function install(write, maxCalls, maxBytes) {
    var callCount = 0;
    var totalBytes = 0;

    function tooLarge() {
      return new RealmError('Console output size limit exceeded (max: ' + maxBytes + ' bytes). This limit prevents I/O flood attacks.');
    }

    function method(level) {
      return (...args) => {
        // One console call can follow another with no check in between: rows.forEach(console.log)
        if (tick) tick();
        callCount++;
        if (callCount > maxCalls) {
          throw new RealmError('Console call limit exceeded (max: ' + maxCalls + '). This limit prevents I/O flood attacks.');
        }
        // The line is measured as it is built: what an argument may add is the room the limit
        // leaves, so the work done on a line that does not fit is in proportion to the limit.
        var line = '';
        var lineBytes = 0;
        for (var i = 0; i < args.length; i++) {
          var separator = i === 0 ? '' : ' ';
          var text;
          try {
            text = formatArgument(args[i], maxBytes - totalBytes - lineBytes - separator.length);
          } catch (e) {
            if (e !== TOO_LARGE) throw e;
            totalBytes = maxBytes + 1;
            throw tooLarge();
          }
          lineBytes += separator.length;
          lineBytes += utf8Length(text, maxBytes - totalBytes - lineBytes);
          line += separator + text;
          if (totalBytes + lineBytes > maxBytes) {
            totalBytes = maxBytes + 1;
            throw tooLarge();
          }
        }
        totalBytes += lineBytes;
        if (totalBytes > maxBytes) {
          throw tooLarge();
        }
        try {
          write(level, line);
        } catch (e) {
          // A string is the deadline's (see ./deadline-guard), never the handler's
          if (typeof e === 'string') throw e;
        }
      };
    }

    return freeze({
      __proto__: null,
      log: method('log'),
      info: method('info'),
      warn: method('warn'),
      error: method('error'),
      debug: method('debug')
    });
  };
})()
`.trim();
