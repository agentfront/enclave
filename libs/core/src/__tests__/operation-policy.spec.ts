/**
 * The tool policy the enclave applies in front of the tool handler: which rules an option gives, and
 * what each rule says about a call.
 */

import type { SuspiciousPattern } from '../double-vm/types';
import { OperationPolicy, operationPolicyOf, withOperationPolicy } from '../operation-policy';
import type { RefusedCall } from '../refused-call';

type Validation = NonNullable<Parameters<typeof operationPolicyOf>[0]>;

const detector = (id: string, detect: SuspiciousPattern['detect']): SuspiciousPattern => ({
  id,
  description: `detector ${id}`,
  detect,
});

/** A policy with the answers it gives: `undefined` for a call that passes, the message otherwise */
function policy(validation: Validation) {
  const rules = operationPolicyOf(validation);
  if (!rules) throw new Error('the option asks for no check');
  const refused: RefusedCall[] = [];
  const applied = new OperationPolicy(rules, (refusal) => refused.push(refusal));
  const messageOf = (call: () => void): string | undefined => {
    try {
      call();
      return undefined;
    } catch (error) {
      return (error as Error).message;
    }
  };
  return {
    refused,
    applied,
    call: (name: string, args: Record<string, unknown> = {}) => messageOf(() => applied.toolCall(name, args)),
    globalCall: () => messageOf(() => applied.globalCall()),
  };
}

describe('operationPolicyOf', () => {
  it.each<[string, Validation | undefined]>([
    ['no option', undefined],
    ['an empty option', {}],
    ['members that are undefined', { allowedOperationPattern: undefined, maxOperationsPerSecond: undefined }],
    ['checks that are switched off', { validateOperationNames: false, blockSuspiciousSequences: false }],
    ['empty lists', { blockedOperationPatterns: [], suspiciousPatterns: [], rapidEnumerationOverrides: {} }],
  ])('has no rules for %s', (_what, validation) => {
    expect(operationPolicyOf(validation)).toBeUndefined();
  });

  it('has the rules that are set, and no defaults for the others', () => {
    expect(operationPolicyOf({ maxOperationsPerSecond: 5 })).toEqual({
      allowedOperationPattern: undefined,
      blockedOperationPatterns: [],
      maxOperationsPerSecond: 5,
      rapidEnumerationThreshold: undefined,
      rapidEnumerationOverrides: {},
      detectors: [],
    });
  });

  it('has the built-in detectors and their threshold with blockSuspiciousSequences: true', () => {
    const rules = operationPolicyOf({ blockSuspiciousSequences: true });

    expect(rules?.rapidEnumerationThreshold).toBe(30);
    expect(rules?.detectors.map(({ id }) => id)).toContain('EXFIL_LIST_SEND');
  });

  it('has the blocklist, and not the allowlist, with validateOperationNames: false', () => {
    const rules = operationPolicyOf({
      validateOperationNames: false,
      allowedOperationPattern: /^notes:/,
      blockedOperationPatterns: [/^admin:/],
    });

    expect(rules).toMatchObject({ allowedOperationPattern: undefined, blockedOperationPatterns: [/^admin:/] });
  });
});

describe('OperationPolicy', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('decides by the name of the operation', () => {
    const { call, refused } = policy({
      allowedOperationPattern: /^(notes|admin):/g,
      blockedOperationPatterns: [/^admin:/],
    });

    expect(call('notes:read')).toBeUndefined();
    expect(call('notes:read')).toBeUndefined();
    expect(call('mail:send')).toBe('Operation "mail:send" does not match allowed pattern');
    expect(call('admin:reset')).toBe('Operation "admin:reset" matches blocked pattern');
    expect(refused).toEqual([
      { code: 'OPERATION_NOT_ALLOWED', toolName: 'mail:send' },
      { code: 'OPERATION_BLOCKED', toolName: 'admin:reset' },
    ]);
  });

  it.each<[string, RegExp]>([
    ['g', /^admin:/g],
    ['y', /admin:/y],
    ['g and y', /admin:/gy],
  ])('gives the same answer for every call of a name, with the flag %s on a pattern', (_flags, pattern) => {
    const refused = 'Operation "admin:reset" matches blocked pattern';
    const blocks = policy({ blockedOperationPatterns: [pattern] });
    const allows = policy({ allowedOperationPattern: pattern });

    expect([1, 2, 3].map(() => blocks.call('admin:reset'))).toEqual([refused, refused, refused]);
    expect([1, 2, 3].map(() => allows.call('admin:reset'))).toEqual([undefined, undefined, undefined]);
  });

  it('leaves the patterns it was given as they are', () => {
    const allowedOperationPattern = /^notes:/g;
    const blockedOperationPatterns = [/read/g];
    policy({ allowedOperationPattern, blockedOperationPatterns }).call('notes:read');

    expect([allowedOperationPattern, ...blockedOperationPatterns].map(({ lastIndex }) => lastIndex)).toEqual([0, 0]);
  });

  it('counts tool calls and calls into globals towards the rate of one second', () => {
    const { call, globalCall, refused } = policy({ maxOperationsPerSecond: 2 });
    const over = 'Operation rate limit exceeded (2 operations/second)';

    expect([call('a:a'), globalCall(), call('b:b'), globalCall()]).toEqual([undefined, undefined, over, over]);
    jest.advanceTimersByTime(1000);
    expect([globalCall(), call('b:b'), call('c:c')]).toEqual([undefined, undefined, over]);
    expect(refused.map(({ code }) => code)).toEqual(['RATE_LIMIT_EXCEEDED', 'RATE_LIMIT_EXCEEDED']);
  });

  it('lets an operation repeat as often as its threshold says within five seconds', () => {
    const { call, refused } = policy({ rapidEnumerationThreshold: 2, rapidEnumerationOverrides: { 'b:b': 1 } });
    const over = 'Suspicious pattern detected: Rapid enumeration of resources [RAPID_ENUMERATION]';

    expect([call('a:a'), call('a:a'), call('a:a')]).toEqual([undefined, undefined, over]);
    expect([call('b:b'), call('b:b')]).toEqual([undefined, over]);
    jest.advanceTimersByTime(5000);
    expect([call('a:a'), call('b:b')]).toEqual([undefined, undefined]);
    expect(refused[0]).toEqual({ code: 'SUSPICIOUS_SEQUENCE', toolName: 'a:a', pattern: 'RAPID_ENUMERATION' });
  });

  it('asks each detector, and refuses the call one detects or throws for', () => {
    const { call, refused } = policy({
      suspiciousPatterns: [
        detector('AFTER_OPEN', (name, _args, history) => name === 'mail:send' && history.length > 0),
        detector('BY_TITLE', (_name, args) => (args as { title: string }).title.startsWith('draft')),
      ],
    });

    expect(call('notes:open', { title: 'a note' })).toBeUndefined();
    expect(call('mail:send', { title: 'a note' })).toBe(
      'Suspicious pattern detected: detector AFTER_OPEN [AFTER_OPEN]',
    );
    expect(call('notes:open')).toBe('Suspicious pattern detector failed: detector BY_TITLE [BY_TITLE]');
    expect(refused).toEqual([
      { code: 'SUSPICIOUS_SEQUENCE', toolName: 'mail:send', pattern: 'AFTER_OPEN' },
      { code: 'SUSPICIOUS_SEQUENCE', toolName: 'notes:open', pattern: 'BY_TITLE' },
    ]);
  });
});

describe('withOperationPolicy', () => {
  it('calls the handler for a call that passes, and rejects for one that does not', async () => {
    const handler = jest.fn(async (name: string) => name);
    const { applied } = policy({ blockedOperationPatterns: [/^admin:/] });
    const policed = withOperationPolicy(handler, applied);

    await expect(policed('notes:read', { id: 1 })).resolves.toBe('notes:read');
    await expect(policed('admin:reset', {})).rejects.toThrow('matches blocked pattern');
    expect(handler.mock.calls).toEqual([['notes:read', { id: 1 }]]);
  });
});
