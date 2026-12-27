/**
 * The tool policy on the host's side
 *
 * The double VM checks each tool call against `doubleVm.parentValidation` in its parent VM. The
 * other sandboxes have no parent VM: there the same rules are applied here, in this process,
 * before the host's tool handler is called.
 *
 * - `PortableEnclave` applies the whole policy, with the defaults of the double VM.
 * - `Enclave` applies the members the host set, when a `sandboxAdapter` runs the scripts or the
 *   double VM is off (see {@link operationPolicyOf}).
 *
 * @packageDocumentation
 */

import { DEFAULT_SUSPICIOUS_PATTERNS } from './double-vm/suspicious-patterns';
import type { OperationHistory, ParentValidationConfig, SuspiciousPattern } from './double-vm/types';
import { CallRefusedError, refusedCallOf, type RefusedCall, type RefusedCallCode } from './refused-call';
import { ReplayedCallCursor, type ReplayedCall } from './replayed-calls';
import { DEFAULT_DOUBLE_VM_CONFIG } from './types';
import type { HostToolHandler } from './types';

const RAPID_ENUMERATION = 'RAPID_ENUMERATION';

/** The rules of a policy that apply; what is absent is not checked */
export interface OperationPolicyRules {
  readonly allowedOperationPattern?: RegExp;
  readonly blockedOperationPatterns: readonly RegExp[];
  readonly maxOperationsPerSecond?: number;
  /** How many calls of one operation pass in five seconds, for the operations without an override */
  readonly rapidEnumerationThreshold?: number;
  readonly rapidEnumerationOverrides: Readonly<Record<string, number>>;
  readonly detectors: readonly SuspiciousPattern[];
}

/** A pattern of the policy's own, so that matching never writes to the `lastIndex` of the host's */
function ownPattern({ source, flags }: RegExp): RegExp {
  return new RegExp(source, flags);
}

/**
 * The rules `validation` asks for, from the members that are set and nothing else: without
 * `maxOperationsPerSecond` there is no rate, and the built-in detectors run when
 * `blockSuspiciousSequences` is `true`, not when it is left out.
 *
 * @returns `undefined` when no member asks for a check
 */
export function operationPolicyOf(
  validation: Partial<ParentValidationConfig> | undefined,
): OperationPolicyRules | undefined {
  if (!validation) return undefined;
  const { validateOperationNames, allowedOperationPattern, maxOperationsPerSecond, blockSuspiciousSequences } =
    validation;
  const detects = blockSuspiciousSequences !== false;
  const builtIn = blockSuspiciousSequences === true;
  const rules: OperationPolicyRules = {
    // `validateOperationNames` switches the allowlist only, in every runtime
    allowedOperationPattern:
      allowedOperationPattern && validateOperationNames !== false ? ownPattern(allowedOperationPattern) : undefined,
    blockedOperationPatterns: (validation.blockedOperationPatterns ?? []).map(ownPattern),
    maxOperationsPerSecond,
    rapidEnumerationThreshold: detects
      ? (validation.rapidEnumerationThreshold ??
        (builtIn ? DEFAULT_DOUBLE_VM_CONFIG.parentValidation.rapidEnumerationThreshold : undefined))
      : undefined,
    rapidEnumerationOverrides: detects ? { ...validation.rapidEnumerationOverrides } : {},
    detectors: [
      ...(builtIn ? DEFAULT_SUSPICIOUS_PATTERNS.filter(({ id }) => id !== RAPID_ENUMERATION) : []),
      ...(detects ? (validation.suspiciousPatterns ?? []) : []),
    ],
  };
  const applies =
    rules.allowedOperationPattern !== undefined ||
    rules.blockedOperationPatterns.length > 0 ||
    rules.maxOperationsPerSecond !== undefined ||
    rules.rapidEnumerationThreshold !== undefined ||
    Object.keys(rules.rapidEnumerationOverrides).length > 0 ||
    rules.detectors.length > 0;
  return applies ? rules : undefined;
}

/** The policy of one run: what has been called so far, and whether the next call passes. */
export class OperationPolicy {
  private readonly history: OperationHistory[] = [];
  private readonly globalCallTimes: number[] = [];
  private readonly replay: ReplayedCallCursor;
  private readonly rateLimitMessage: string;
  /** Whether a rule looks at the names and arguments of earlier calls. (The rate needs only their times.) */
  private readonly looksBack: boolean;
  private replayShift = 0;

  constructor(
    private readonly rules: OperationPolicyRules,
    private readonly onRefusedCall: (refusal: RefusedCall) => void,
    replayedCalls?: readonly ReplayedCall[],
    private replayResumeAtMs?: number,
  ) {
    this.replay = new ReplayedCallCursor(replayedCalls);
    this.looksBack =
      rules.detectors.length > 0 ||
      rules.rapidEnumerationThreshold !== undefined ||
      Object.keys(rules.rapidEnumerationOverrides).length > 0;
    this.rateLimitMessage = `Operation rate limit exceeded (${rules.maxOperationsPerSecond} operations/second)`;
  }

  private refuse(code: RefusedCallCode, name: string, message: string, pattern?: string): Error {
    const refusal = refusedCallOf(code, name, pattern);
    if (refusal) this.onRefusedCall(refusal);
    return new CallRefusedError(message);
  }

  private rateLimitExceeded(now: number): boolean {
    while (!this.replay.replaying && this.history.length && now - this.history[0].timestamp > 60_000) {
      this.history.shift();
    }
    while (this.globalCallTimes.length && now - this.globalCallTimes[0] > 2000) this.globalCallTimes.shift();
    if (this.rules.maxOperationsPerSecond === undefined) return false;
    const recentTools = this.history.filter((entry) => now - entry.timestamp < 1000).length;
    const recentGlobals = this.globalCallTimes.filter((at) => now - at < 1000).length;
    return recentTools + recentGlobals >= this.rules.maxOperationsPerSecond;
  }

  private resumeLive(now: number): void {
    if (this.replay.replaying || this.replayResumeAtMs === undefined) return;
    this.replayShift = now - this.replayResumeAtMs;
    this.replayResumeAtMs = undefined;
  }

  /** A call into a function from `globals`: it counts towards the rate, together with the tool calls */
  globalCall(): void {
    const now = Date.now();
    this.resumeLive(now);
    if (this.rateLimitExceeded(now)) throw new Error(this.rateLimitMessage);
    this.globalCallTimes.push(now);
  }

  /** @throws CallRefusedError when a rule refuses the call */
  toolCall(name: string, args: Record<string, unknown>): void {
    const now = Date.now();
    this.resumeLive(now);
    const replayed = this.replay.match(name);
    if (!replayed && this.rateLimitExceeded(now)) {
      throw this.refuse('RATE_LIMIT_EXCEEDED', name, this.rateLimitMessage);
    }
    if (typeof name !== 'string' || name.length === 0) throw new TypeError('Operation name must be a non-empty string');
    const { allowedOperationPattern: allowed, blockedOperationPatterns } = this.rules;
    if (allowed) {
      allowed.lastIndex = 0;
      if (!allowed.test(name)) {
        throw this.refuse('OPERATION_NOT_ALLOWED', name, `Operation "${name}" does not match allowed pattern`);
      }
    }
    for (const blocked of blockedOperationPatterns) {
      blocked.lastIndex = 0;
      if (blocked.test(name)) {
        throw this.refuse('OPERATION_BLOCKED', name, `Operation "${name}" matches blocked pattern`);
      }
    }
    if (!replayed) this.checkSequence(name, args, now);
    this.history.push(
      replayed
        ? this.replayedEntry(replayed, args, now)
        : {
            operationName: this.looksBack ? name : '',
            timestamp: now,
            argKeys: this.looksBack ? Object.keys(args) : [],
          },
    );
    this.replay.pass(replayed);
    if (!replayed) this.replayResumeAtMs = undefined;
  }

  /** What a detector is shown of the calls so far: while a replay lasts, the history itself keeps older ones too. */
  private recentHistory(now: number): OperationHistory[] {
    if (!this.replay.replaying) return this.history;
    const first = this.history.findIndex((entry) => now - entry.timestamp <= 60_000);
    return first < 0 ? [] : this.history.slice(first);
  }

  private checkSequence(name: string, args: Record<string, unknown>, now: number): void {
    const { rapidEnumerationOverrides: overrides } = this.rules;
    // An override is an entry of the table itself
    const threshold = Object.hasOwn(overrides, name) ? overrides[name] : this.rules.rapidEnumerationThreshold;
    if (threshold !== undefined) {
      const recentSame = this.history.filter((entry) => entry.operationName === name && now - entry.timestamp < 5000);
      if (recentSame.length >= threshold) {
        throw this.refuse(
          'SUSPICIOUS_SEQUENCE',
          name,
          `Suspicious pattern detected: Rapid enumeration of resources [${RAPID_ENUMERATION}]`,
          RAPID_ENUMERATION,
        );
      }
    }
    const shownHistory = this.recentHistory(now);
    for (const pattern of this.rules.detectors) {
      let detected: boolean;
      try {
        detected = pattern.detect(name, args, shownHistory);
      } catch {
        // A detector that throws refuses the call
        throw this.refuse(
          'SUSPICIOUS_SEQUENCE',
          name,
          `Suspicious pattern detector failed: ${pattern.description} [${pattern.id}]`,
          pattern.id,
        );
      }
      if (detected) {
        throw this.refuse(
          'SUSPICIOUS_SEQUENCE',
          name,
          `Suspicious pattern detected: ${pattern.description} [${pattern.id}]`,
          pattern.id,
        );
      }
    }
  }

  private replayedEntry(listed: ReplayedCall, args: Record<string, unknown>, now: number): OperationHistory {
    this.replayShift = now - listed.elapsedMs;
    const currentReplayShift = () => this.replayShift;
    return {
      operationName: listed.toolName,
      argKeys: Object.keys(args),
      get timestamp() {
        return listed.elapsedMs + currentReplayShift();
      },
    };
  }
}

/** `handler`, called for the tool calls `policy` lets pass */
export function withOperationPolicy(handler: HostToolHandler, policy: OperationPolicy): HostToolHandler {
  return (toolName, args) => {
    try {
      policy.toolCall(toolName, args ?? {});
    } catch (error: unknown) {
      return Promise.reject(error);
    }
    return handler(toolName, args);
  };
}
