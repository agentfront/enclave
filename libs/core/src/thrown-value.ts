/**
 * What a thrown value says about itself, as text of the host
 *
 * A script can throw anything: an object whose `message` is another object, a function, a Proxy,
 * `null`. Whatever it is, the caller of `run()` gets `result.error` with `name`, `message` and
 * `stack` as the strings they are declared to be, of bounded length: an application logs them,
 * concatenates them and serializes the result, and none of that may run code of the script or
 * depend on the size of what was thrown.
 *
 * A member of the thrown value is read once and used only if it is a string. Nothing is called
 * on the value and nothing is converted: an object in the place of a string is not asked for its
 * text, it is left out.
 *
 * @packageDocumentation
 */

import { types } from './value-brands';

/** The longest `name` reported for a thrown value. */
export const MAX_THROWN_NAME_LENGTH = 256;

/** The longest `message` reported for a thrown value. */
export const MAX_THROWN_MESSAGE_LENGTH = 16 * 1024;

/** The longest `stack` taken from a thrown value (the stack-trace policy cuts further). */
export const MAX_THROWN_STACK_LENGTH = 64 * 1024;

const ReflectGet = Reflect.get;
const ReflectGetOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;

/** What {@link describeThrown} could read. A member that was not a string is absent. */
export interface ThrownDescription {
  name?: string;
  message?: string;
  stack?: string;
}

function bounded(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

/** The member `key` of `value` if it is a string, read once; whatever the read throws is ignored. */
function stringMember(value: object, key: string, max: number): string | undefined {
  try {
    const member: unknown = ReflectGet(value, key);
    return typeof member === 'string' ? bounded(member, max) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The name, message and stack of a thrown value, each only if the value holds it as a string.
 *
 * - A thrown string is the message.
 * - `null`, `undefined` and the other primitives are named in the message.
 * - An object or function is asked for `name`, `message` and `stack`; what is not a string there
 *   is absent from the result, and the caller puts its own default in its place.
 */
export function describeThrown(thrown: unknown): ThrownDescription {
  if (typeof thrown === 'string') {
    return { message: bounded(thrown, MAX_THROWN_MESSAGE_LENGTH) };
  }
  if (thrown === null || thrown === undefined) {
    return { message: `The script threw ${String(thrown)}` };
  }
  if (typeof thrown === 'symbol') {
    return { message: 'The script threw a symbol' };
  }
  if (typeof thrown !== 'object' && typeof thrown !== 'function') {
    // A number, a boolean or a bigint: its text is the engine's own
    return { message: bounded(`The script threw the ${typeof thrown} ${String(thrown)}`, MAX_THROWN_MESSAGE_LENGTH) };
  }
  const name = stringMember(thrown, 'name', MAX_THROWN_NAME_LENGTH);
  const message = stringMember(thrown, 'message', MAX_THROWN_MESSAGE_LENGTH);
  const stack = stringMember(thrown, 'stack', MAX_THROWN_STACK_LENGTH);
  return {
    ...(name !== undefined ? { name } : {}),
    ...(message !== undefined ? { message } : {}),
    ...(stack !== undefined ? { stack } : {}),
  };
}

/**
 * Whether a thrown value carries the code of the memory-limit error (read once, nothing called).
 * That alone does not make it one: the caller also asks its memory tracker.
 */
export function isMemoryLimitPayload(thrown: unknown): boolean {
  if (thrown === null || (typeof thrown !== 'object' && typeof thrown !== 'function')) return false;
  try {
    return ReflectGet(thrown, 'code') === 'MEMORY_LIMIT_EXCEEDED';
  } catch {
    return false;
  }
}

/**
 * How a limit of the run refuses, wherever it does: what a `catch` of the script finds as the message, from its first
 * character to its last, as an error of the script or of a function of the host can begin with the same words. What the
 * memory tracker refused is not here: it counts its refusals, and the caller asks it (see `chargeAfterRead`).
 */
const LIMIT_REFUSAL = new RegExp(
  `^(?:${[
    'Script execution timed out after \\S+ms',
    'Maximum (?:iteration|tool call|global function call) limit exceeded(?: \\(\\S+\\)|(?: \\(\\S+\\))?\\. This limit prevents [\\w ]+\\.)',
    'Console (?:call|output size) limit exceeded \\(max: \\S+(?: bytes)?\\)\\. This limit prevents I/O flood attacks\\.',
    'Operation rate limit exceeded \\(\\S+ operations/second\\)',
    '(?:Array\\.join|JSON\\.stringify|String\\.\\w+) would exceed memory limit(?:: \\S+MB > \\S+MB)?',
  ].join('|')})$`,
);

/** How many values are asked for their message where reading it throws the next one */
const MOST_THROWN = 8;

/** Whether an object holds a member itself, as a value: reading it runs no code. */
function holdsValue(target: object, key: string | number): boolean {
  if (types.isProxy(target)) return false;
  const held = ReflectGetOwnPropertyDescriptor(target, key);
  return held !== undefined && 'value' in held;
}

/**
 * Reading the result runs the script's getters. A property whose getter throws is left out; one that a limit refused is
 * no such property: the run fails with what it threw, as it does where the script is refused outside a getter.
 *
 * A result that is measured before it is copied is gone through twice, and its getters are called once: the copy gets
 * the answer that was measured, and a call a getter makes counts once.
 */
export class ReadOfResult {
  private refusal: { thrown: unknown } | undefined;
  /** What getters answered (or threw), by the object and the name */
  private readonly answers: WeakMap<object, Map<string | number, { value: unknown } | { thrown: unknown }>> | undefined;

  /** @param twice Whether the result is gone through twice */
  constructor(twice: boolean) {
    if (twice) this.answers = new WeakMap();
  }

  /** For `read` of the sanitizer */
  readonly member = (target: object, key: string | number): unknown => {
    if (this.answers === undefined || holdsValue(target, key)) return this.ask(target, key);
    let ofTarget = this.answers.get(target);
    if (ofTarget === undefined) this.answers.set(target, (ofTarget = new Map()));
    let answer = ofTarget.get(key);
    if (answer === undefined) {
      try {
        answer = { value: this.ask(target, key) };
      } catch (thrown) {
        answer = { thrown };
      }
      ofTarget.set(key, answer);
    }
    if ('thrown' in answer) throw answer.thrown;
    return answer.value;
  };

  private ask(target: object, key: string | number): unknown {
    try {
      return ReflectGet(target, key);
    } catch (thrown) {
      this.failed(thrown);
      throw thrown;
    }
  }

  /**
   * Keeps the first refusal. The message of what was thrown can be a getter too, and what a limit refused that one with
   * is thrown in its place. (One after the other that throws is no error of its own: it is taken for a refusal)
   */
  private failed(thrown: unknown): void {
    if (this.refusal !== undefined) return;
    for (let asked = 0; asked < MOST_THROWN; asked++) {
      try {
        const isObject = (typeof thrown === 'object' && thrown !== null) || typeof thrown === 'function';
        const message: unknown = isObject ? ReflectGet(thrown as object, 'message') : thrown;
        if (typeof message !== 'string' || !LIMIT_REFUSAL.test(bounded(message, MAX_THROWN_MESSAGE_LENGTH))) return;
        break;
      } catch (next) {
        thrown = next;
      }
    }
    this.refusal = { thrown };
  }

  /** Throws what a limit refused a getter with, if one did */
  throwRefusal(): void {
    if (this.refusal !== undefined) throw this.refusal.thrown;
  }
}

/** The message for a thrown object or function that has no message of its own. */
export const THROWN_WITHOUT_MESSAGE = 'The script threw a value that is not an error';

/**
 * `result.error` as plain text, whoever built it: `name` and `message` are strings of bounded
 * length, `stack` and `code` are strings or absent. An adapter that is not one of the built-in
 * ones (`sandboxAdapter`) hands back what it likes; this is applied to every result.
 */
export function normalizeErrorText<T extends { name?: unknown; message?: unknown; stack?: unknown; code?: unknown }>(
  error: T,
): T & { name: string; message: string; stack?: string; code?: string } {
  const { name, message, stack, code, ...rest } = error;
  return {
    ...rest,
    name: typeof name === 'string' && name ? bounded(name, MAX_THROWN_NAME_LENGTH) : 'Error',
    message: typeof message === 'string' ? bounded(message, MAX_THROWN_MESSAGE_LENGTH) : THROWN_WITHOUT_MESSAGE,
    ...(typeof stack === 'string' ? { stack: bounded(stack, MAX_THROWN_STACK_LENGTH) } : {}),
    ...(typeof code === 'string' ? { code: bounded(code, MAX_THROWN_NAME_LENGTH) } : {}),
  } as T & { name: string; message: string; stack?: string; code?: string };
}
