/**
 * Options of the tool policy (`doubleIframe.parentValidation`, `customSerializablePatterns`)
 *
 * Members of the tool policy have the type that is applied, or the constructor refuses them;
 * `undefined` and `null` keep the default.
 *
 * @packageDocumentation
 */

import type { ParentValidationConfig, SerializableSuspiciousPattern } from '../types';

/** A copy of `value` without the own properties that are `undefined` or `null` */
export function withoutUnset<T extends object>(value: T | null | undefined): Partial<T> {
  return Object.fromEntries(
    Object.entries(value ?? {}).filter(([, member]) => member !== undefined && member !== null),
  ) as Partial<T>;
}

/** The number a limit is compared as: a number written as text counts as that number */
function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const number = Number(value);
  return Number.isNaN(number) ? undefined : number;
}

/** How often an operation may be repeated */
function threshold(name: string, value: unknown): number {
  const count = asNumber(value);
  if (count === undefined || !Number.isInteger(count) || count < 1) {
    throw new TypeError(`${name} must be an integer of at least 1`);
  }
  return count;
}

/** Whether a RegExp can be made from what the frames are given of `value`, so that one of another frame is one */
function isPattern(value: unknown): boolean {
  const { source, flags } = (value ?? {}) as { source?: unknown; flags?: unknown };
  if (typeof source !== 'string' || source === '' || (flags !== undefined && typeof flags !== 'string')) return false;
  try {
    RegExp(source, flags);
    return true;
  } catch {
    return false;
  }
}

/**
 * The members of `doubleIframe.parentValidation` the host has given, checked.
 *
 * @throws TypeError naming the member that cannot be applied
 */
export function readToolPolicy(given: Partial<ParentValidationConfig> | undefined): Partial<ParentValidationConfig> {
  const policy = withoutUnset(given);
  const name = (member: string): string => `doubleIframe.parentValidation.${member}`;

  if (policy.allowedOperationPattern !== undefined && !isPattern(policy.allowedOperationPattern)) {
    throw new TypeError(`${name('allowedOperationPattern')} must be a RegExp`);
  }
  if (policy.blockedOperationPatterns !== undefined) {
    if (!Array.isArray(policy.blockedOperationPatterns)) {
      throw new TypeError(`${name('blockedOperationPatterns')} must be a list of RegExp`);
    }
    // A copy, in which a hole of the list is an entry too
    policy.blockedOperationPatterns = [...policy.blockedOperationPatterns];
    policy.blockedOperationPatterns.forEach((pattern, index) => {
      if (!isPattern(pattern)) throw new TypeError(`${name('blockedOperationPatterns')}[${index}] must be a RegExp`);
    });
  }
  if (policy.suspiciousPatterns !== undefined && !Array.isArray(policy.suspiciousPatterns)) {
    throw new TypeError(`${name('suspiciousPatterns')} must be a list of patterns`);
  }
  if (policy.maxOperationsPerSecond !== undefined) {
    const rate = asNumber(policy.maxOperationsPerSecond);
    if (rate === undefined || !Number.isFinite(rate)) {
      throw new TypeError(`${name('maxOperationsPerSecond')} must be a finite number`);
    }
    policy.maxOperationsPerSecond = rate;
  }
  if (policy.rapidEnumerationThreshold !== undefined) {
    policy.rapidEnumerationThreshold = threshold(name('rapidEnumerationThreshold'), policy.rapidEnumerationThreshold);
  }
  if (policy.rapidEnumerationOverrides !== undefined) {
    if (typeof policy.rapidEnumerationOverrides !== 'object') {
      throw new TypeError(`${name('rapidEnumerationOverrides')} must be an object of numbers by tool name`);
    }
    policy.rapidEnumerationOverrides = Object.fromEntries(
      Object.entries(withoutUnset(policy.rapidEnumerationOverrides)).map(([tool, count]) => [
        tool,
        threshold(`${name('rapidEnumerationOverrides')}[${JSON.stringify(tool.slice(0, 40))}]`, count),
      ]),
    );
  }
  return policy;
}

/** @throws TypeError for an entry without source text to run in the outer frame */
export function assertSerializablePatterns(patterns: Iterable<SerializableSuspiciousPattern>): void {
  if (typeof patterns[Symbol.iterator] !== 'function') {
    throw new TypeError('customSerializablePatterns must be an array of patterns');
  }
  [...patterns].forEach((pattern: unknown, index) => {
    const body = (pattern as { detectBody?: unknown } | null | undefined)?.detectBody;
    if (typeof body !== 'string' || body.trim() === '') {
      throw new TypeError(
        `customSerializablePatterns[${index}] must have a detectBody: the body of its detect function as text. ` +
          'A detector written as a function goes in doubleIframe.parentValidation.suspiciousPatterns.',
      );
    }
  });
}
