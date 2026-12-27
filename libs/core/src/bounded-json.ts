/**
 * JSON text measured as it is written, for the host side of a tool call.
 *
 * A value referenced many times is written as many times, so the JSON text of a small value can
 * be far longer than the value is large, and writing it calls every getter and `toJSON` on the
 * way each time. {@link stringifyWithin} writes the text with `JSON.stringify` and gives up as soon
 * as it would be longer than a limit, so the work done on a value that does not fit is in
 * proportion to the limit. The realms of the sandbox have their own copy of the same rule (the
 * tool bridges and the console).
 *
 * @packageDocumentation
 */

/**
 * How many members a walk through a value of a script goes through for one check of its deadline (see ./deadline-guard).
 * A value referenced many times makes a long walk of few steps of the script.
 */
export const MEMBERS_PER_TICK = 32;

const JSONStringify = JSON.stringify;
const ReflectApply = Reflect.apply;
const ArrayIsArray = Array.isArray;
const StringValueOf = String.prototype.valueOf;
const NumberValueOf = Number.prototype.valueOf;
const StringCharCodeAt = String.prototype.charCodeAt;

/** The length of `text` as JSON.stringify writes it, quotes included. */
export function quotedJsonLength(text: string): number {
  let length = 2;
  for (let i = 0; i < text.length; i++) {
    const code: number = ReflectApply(StringCharCodeAt, text, [i]);
    if (code === 0x22 || code === 0x5c) length += 2;
    else if (code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) length += 2;
    else if (code < 0x20) length += 6;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next: number = i + 1 < text.length ? ReflectApply(StringCharCodeAt, text, [i + 1]) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        length += 2;
        i++;
      } else length += 6;
    } else if (code >= 0xdc00 && code <= 0xdfff) length += 6;
    else length += 1;
  }
  return length;
}

/** Thrown by {@link stringifyWithin} when the text would be longer than its limit. */
export class JsonTooLargeError extends Error {
  constructor(limit: number) {
    super(`JSON text exceeds ${limit} bytes`);
    this.name = 'JsonTooLargeError';
  }
}

/** A separate work limit for values with many members omitted from their JSON text. */
export class JsonTraversalLimitError extends Error {
  constructor(limit: number) {
    super(`JSON traversal exceeds ${limit} members`);
    this.name = 'JsonTraversalLimitError';
  }
}

/** `value` as `String` writes it, or a JsonTooLargeError past `limit` chars; an array is joined here, visiting at most `limit + 1` elements. (`tick`: see {@link stringifyWithin}) */
export function textWithin(value: unknown, limit: number, tick?: () => void): string {
  if (!Array.isArray(value)) {
    const converted = String(value);
    if (converted.length > limit) throw new JsonTooLargeError(limit);
    return converted;
  }
  let text = '';
  let visits = 0;
  const joining = new Set<unknown>([value]);
  // The arrays being joined, outermost first, with the next index of each
  const arrays: Array<{ items: readonly unknown[]; length: number; next: number }> = [
    { items: value, length: lengthOf(value), next: 0 },
  ];
  while (arrays.length > 0) {
    const top = arrays[arrays.length - 1];
    if (top.next >= top.length) {
      joining.delete(top.items);
      arrays.pop();
      continue;
    }
    if (++visits > limit + 1) throw new JsonTooLargeError(limit);
    if (tick && visits % MEMBERS_PER_TICK === 0) tick();
    const index = top.next++;
    if (index > 0) {
      text += ',';
      if (text.length > limit) throw new JsonTooLargeError(limit);
    }
    const item = top.items[index];
    if (item === null || item === undefined) continue;
    if (Array.isArray(item)) {
      if (joining.has(item)) continue;
      joining.add(item);
      arrays.push({ items: item, length: lengthOf(item), next: 0 });
      continue;
    }
    const piece = String(item);
    if (text.length + piece.length > limit) throw new JsonTooLargeError(limit);
    text += piece;
  }
  return text;
}

function lengthOf(array: readonly unknown[]): number {
  const length: unknown = array.length;
  return typeof length === 'number' && length > 0 ? length : 0;
}

/** Whether a value has the internal slot that a built-in's valueOf reads. */
function hasSlot(valueOf: () => unknown, value: unknown): boolean {
  try {
    ReflectApply(valueOf, value, []);
    return true;
  } catch {
    return false;
  }
}

/**
 * The JSON text of `value`, as `JSON.stringify` writes it, or a {@link JsonTooLargeError} as soon
 * as it would be longer than `limit` bytes. What each member adds is counted as it is written,
 * escapes included, and the count is a lower bound of its UTF-8 bytes (a code unit is at least
 * one byte), so a value whose text is within the limit is never given up. The members
 * `JSON.stringify` visits are bounded separately, including members it omits (a function,
 * undefined). The work cap allows at least 10,000 visits and at most 1,000,000. A traversal
 * refusal raises {@link JsonTraversalLimitError}. Any other error of `JSON.stringify` (a cycle, a BigInt,
 * a getter that throws) is thrown as it is.
 *
 * @param tick The deadline check of the script the value belongs to, made every {@link MEMBERS_PER_TICK} members
 */
export function stringifyWithin(value: unknown, limit: number, tick?: () => void): string | undefined {
  let bytes = 0;
  let visits = 0;
  const maxVisits = Math.max(10_000, Math.min(1_000_000, limit * 10));
  let root = true;
  return JSONStringify(value, function (this: unknown, key: string, member: unknown): unknown {
    if (++visits > maxVisits) throw new JsonTraversalLimitError(maxVisits);
    if (tick && visits % MEMBERS_PER_TICK === 0) tick();
    // A String or Number object is written as what it converts to; converted here, the way
    // JSON.stringify converts it and once, so the count is of what is written. (An array is neither)
    if (member !== null && typeof member === 'object' && !ArrayIsArray(member)) {
      if (hasSlot(StringValueOf, member)) member = String(member);
      else if (hasSlot(NumberValueOf, member)) member = Number(member);
    }
    let added: number;
    switch (typeof member) {
      case 'string':
        added = member.length + 2;
        break;
      case 'number':
        added = Number.isFinite(member) ? String(member).length : 4;
        break;
      case 'boolean':
        added = member ? 4 : 5;
        break;
      case 'object':
      case 'bigint':
        added = member === null ? 4 : 2;
        break;
      default:
        added = 0;
    }
    let keyed = false;
    if (!root) {
      // An element of an array is written, as null if nothing else; a member of an object that
      // is written has its key in front of it.
      if (ArrayIsArray(this)) added = added || 4;
      else if (added > 0) {
        added += key.length + 3;
        keyed = true;
      }
    }
    // Escapes only add: counted where the text may still fit, so the work stays in proportion to the limit
    if (bytes + added <= limit) {
      if (typeof member === 'string') added += quotedJsonLength(member) - member.length - 2;
      if (keyed) added += quotedJsonLength(key) - key.length - 2;
    }
    root = false;
    bytes += added;
    if (bytes > limit) throw new JsonTooLargeError(limit);
    return member;
  });
}

/** The number of bytes `value` takes in UTF-8. */
export function utf8Length(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

/**
 * {@link utf8Length} for a comparison with `limit`: a text of more chars than that is over it (no
 * char takes less than a byte) and is not read.
 */
export function utf8LengthWithin(value: string, limit: number): number {
  return value.length > limit ? value.length : utf8Length(value);
}
