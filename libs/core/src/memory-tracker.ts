/**
 * Memory Tracker for VM Execution
 *
 * Provides allocation tracking and memory limit enforcement for the VM adapter.
 * Since Node.js vm module doesn't support native memory limits, this tracker
 * monitors allocations via instrumented code and proxy wrappers.
 *
 * @packageDocumentation
 */

import { handedOverLimit } from './handed-over';
import { hasHostStackReserve, STACK_EXHAUSTED_MESSAGE } from './stack-reserve';
import { describeThrown, isMemoryLimitPayload, type ThrownDescription } from './thrown-value';
import type { ExecutionError } from './types';

/**
 * Configuration for memory tracking
 */
export interface MemoryTrackerConfig {
  /** Maximum total bytes allowed (0 = unlimited) */
  memoryLimit: number;
  /** Enable string size tracking */
  trackStrings: boolean;
  /** Enable array size tracking */
  trackArrays: boolean;
  /** Enable object property tracking */
  trackObjects: boolean;
}

/**
 * Snapshot of memory usage at a point in time
 */
export interface MemoryUsageSnapshot {
  /** Current tracked bytes (sum of estimated allocation sizes) */
  trackedBytes: number;
  /** Peak tracked bytes during execution */
  peakTrackedBytes: number;
  /** Number of allocation operations tracked */
  allocationCount: number;
}

/**
 * Error thrown when memory limit is exceeded
 */
export class MemoryLimitError extends Error {
  /** Error code for identification */
  public readonly code = 'MEMORY_LIMIT_EXCEEDED';

  constructor(
    message: string,
    /** Bytes used when limit was exceeded */
    public readonly usedBytes: number,
    /** Configured limit in bytes */
    public readonly limitBytes: number,
  ) {
    super(message);
    this.name = 'MemoryLimitError';
    // Maintain proper stack trace in V8
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, MemoryLimitError);
    }
  }
}

/**
 * The largest BigInt a script may hold, in bits (about 315,000 decimal digits). The engine
 * allows a thousand times that for one value, and its arithmetic on such values runs for
 * seconds in one step; at this size no single operation takes more than a few hundredths of one.
 */
export const MAX_BIGINT_BITS = 2 ** 20;

/** Bytes a new entry of a script's Set or Map is charged: a key and a value or a link. */
export const COLLECTION_ENTRY_BYTES = 16;

/**
 * Estimate the memory size of a string in V8
 *
 * V8 uses 2 bytes per character (UTF-16) plus object overhead.
 * For strings > 12 chars, V8 uses heap allocation with ~40 bytes overhead.
 * For short strings, V8 may use inline storage.
 *
 * @param str String to estimate size for
 * @returns Estimated size in bytes
 */
export function estimateStringSize(str: string): number {
  // UTF-16 encoding: 2 bytes per character
  // Object overhead: ~40 bytes for heap strings
  // Short strings (<= 12 chars) may be inline, but we still count them
  return str.length * 2 + 40;
}

/**
 * Estimate the memory size of an array in V8
 *
 * Arrays have object overhead plus pointers to elements.
 * We estimate 8 bytes per element (pointer size on 64-bit).
 *
 * @param length Array length
 * @param elementEstimate Optional per-element size estimate
 * @returns Estimated size in bytes
 */
export function estimateArraySize(length: number, elementEstimate = 8): number {
  // Array object overhead: ~32 bytes
  // Each element: pointer (8 bytes) + element overhead
  return 32 + length * elementEstimate;
}

/**
 * Estimate the memory size of an object in V8
 *
 * Objects have base overhead plus per-property storage.
 *
 * @param propertyCount Number of properties
 * @returns Estimated size in bytes
 */
export function estimateObjectSize(propertyCount: number): number {
  // Object overhead: ~56 bytes (header, hidden class pointer, etc.)
  // Per property: ~32 bytes (key, value, descriptor)
  return 56 + propertyCount * 32;
}

/**
 * Memory tracker for VM execution
 *
 * Tracks allocations via instrumented code and enforces memory limits.
 * Use `start()` before execution and `getSnapshot()` after for stats.
 *
 * @example
 * ```typescript
 * const tracker = new MemoryTracker({ memoryLimit: 10 * 1024 * 1024 }); // 10MB
 * tracker.start();
 *
 * // During execution, track allocations:
 * tracker.track(estimateStringSize(someString));
 *
 * // After execution, get stats:
 * const snapshot = tracker.getSnapshot();
 * console.log(`Peak memory: ${snapshot.peakTrackedBytes} bytes`);
 * ```
 */
export class MemoryTracker {
  private trackedBytes = 0;
  private peakTrackedBytes = 0;
  private allocationCount = 0;
  /** Whether this tracker has refused an allocation since it was started */
  private limitExceeded = false;
  /** The first refusal since it was started */
  private refusal: MemoryLimitError | undefined;
  /** The latest refusal since it was started */
  private latestRefusal: MemoryLimitError | undefined;
  /** The refusal because of the second total: the run fails with it, whatever the script does with the error */
  private handedOverRefusal: MemoryLimitError | undefined;
  /** How many allocations this tracker has refused since it was started */
  private refusalCount = 0;
  /** Called at the first such refusal */
  private handedOverListener: ((refusal: MemoryLimitError) => void) | undefined;
  private askRealm: (() => void) | undefined;
  /** Called at each refusal of a run with the count so far */
  private refusalListener: ((count: number) => void) | undefined;
  private readonly config: MemoryTrackerConfig;

  constructor(config: Partial<MemoryTrackerConfig> = {}) {
    this.config = {
      memoryLimit: config.memoryLimit ?? 0,
      trackStrings: config.trackStrings ?? true,
      trackArrays: config.trackArrays ?? true,
      trackObjects: config.trackObjects ?? true,
    };
  }

  /**
   * Start tracking (resets all counters)
   */
  start(): void {
    this.trackedBytes = 0;
    this.peakTrackedBytes = 0;
    this.allocationCount = 0;
    this.limitExceeded = false;
    this.refusal = undefined;
    this.latestRefusal = undefined;
    this.handedOverRefusal = undefined;
    this.handedOverListener = undefined;
    this.refusalCount = 0;
    this.refusalListener = undefined;
  }

  /** Calls `listener` with the number of refusals so far at each refusal of the run, and now if there were some already. */
  onRefusal(listener: (count: number) => void): void {
    this.refusalListener = listener;
    if (this.refusalCount > 0) listener(this.refusalCount);
  }

  /**
   * Whether the limit was exceeded since tracking started: the tracker itself refused an
   * allocation. An error that only says so about itself is not evidence of that.
   */
  hasExceededLimit(): boolean {
    return this.limitExceeded;
  }

  /** The error of the first allocation this tracker refused since it was started, if any. */
  getRefusal(): MemoryLimitError | undefined {
    return this.refusal;
  }

  /** The error of the latest allocation this tracker refused since it was started, if any. */
  getLatestRefusal(): MemoryLimitError | undefined {
    return this.latestRefusal;
  }

  /** How many allocations this tracker has refused since it was started. */
  getRefusalCount(): number {
    return this.refusalCount;
  }

  /**
   * Track an allocation
   *
   * @param bytes Number of bytes allocated
   * @throws {MemoryLimitError} If memory limit is exceeded
   */
  track(bytes: number): void {
    // The size comes from arithmetic done inside the sandbox, so it is untrusted. NaN is the
    // dangerous case: `NaN <= 0` is false, and adding it would turn the running total into NaN,
    // after which `trackedBytes > memoryLimit` is false forever and the limit is silently off.
    // A value that is not a number at all, or NaN, is therefore refused when a limit is set
    // (fail closed) and ignored otherwise.
    if (typeof bytes !== 'number' || Number.isNaN(bytes)) {
      if (this.config.memoryLimit > 0) {
        this.limitExceeded = true;
        throw this.refused(
          new MemoryLimitError(
            'Memory limit exceeded: allocation size is not a number',
            this.trackedBytes,
            this.config.memoryLimit,
          ),
        );
      }
      return;
    }
    if (bytes <= 0) return;

    this.trackedBytes += bytes;
    this.allocationCount++;

    if (this.trackedBytes > this.peakTrackedBytes) {
      this.peakTrackedBytes = this.trackedBytes;
    }

    // Check limit (0 = unlimited)
    if (this.config.memoryLimit > 0 && this.trackedBytes > this.config.memoryLimit) {
      this.limitExceeded = true;
      throw this.refused(
        new MemoryLimitError(
          `Memory limit exceeded: ${this.formatBytes(this.trackedBytes)} used > ${this.formatBytes(
            this.config.memoryLimit,
          )} limit`,
          this.trackedBytes,
          this.config.memoryLimit,
        ),
      );
    }
  }

  /** Refuses because of the second total, of what the script was handed (see ./handed-over). */
  refuseHandedOver(): never {
    // (Before anything is recorded: the listener is called once, and at a full stack that call would fail. See askHandedOver)
    if (!hasHostStackReserve()) throw new RangeError(STACK_EXHAUSTED_MESSAGE);
    this.limitExceeded = true;
    const refusal = this.refused(
      new MemoryLimitError(
        `Memory limit exceeded: the values the script made, copies included, come to more than ${this.formatBytes(
          handedOverLimit(this.config.memoryLimit),
        )}, the most with a limit of ${this.formatBytes(this.config.memoryLimit)}`,
        this.trackedBytes,
        this.config.memoryLimit,
      ),
    );
    if (this.handedOverRefusal === undefined) {
      this.handedOverRefusal = refusal;
      this.handedOverListener?.(refusal);
    }
    throw refusal;
  }

  /**
   * Ends the run where the second total is passed. The realm refuses at the step that passes it, but at a full stack that
   * fails, and the script can catch the failure and go on to call a tool, or to return. So the host asks too: wherever it
   * looks whether the run is over, and when the script is. Throws only where the stack is still full.
   */
  askHandedOver(): void {
    try {
      this.askRealm?.();
    } catch (error) {
      if (this.handedOverRefusal === undefined) throw error;
    }
  }

  /** Takes what refuses in the realm where the second total is passed */
  onAsk(askRealm: () => void): void {
    this.askRealm = askRealm;
  }

  /**
   * What the script answers with, or the refusal because of the second total as soon as there is one. The run is over
   * with it, whether the script caught it, or waits for something else. `end` is called at the refusal, before the
   * script goes on. (To be called before the script starts: `start` starts it)
   */
  untilHandedOver<T>(start: () => T | Promise<T>, end: () => void): Promise<T> {
    const refused = new Promise<never>((_resolve, reject) => {
      this.handedOverListener = (refusal) => {
        end();
        reject(refusal);
      };
    });
    // (A script that fails before it waits leaves this one without anybody who looks at it)
    refused.catch(() => undefined);
    return Promise.race([start(), refused]);
  }

  /** The first refusal because of the second total, if there was one */
  getHandedOverRefusal(): MemoryLimitError | undefined {
    return this.handedOverRefusal;
  }

  /** Records a refusal of the run, tells the listener the count so far, and returns it */
  private refused(error: MemoryLimitError): MemoryLimitError {
    if (this.refusal === undefined) this.refusal = error;
    this.latestRefusal = error;
    this.refusalCount++;
    this.refusalListener?.(this.refusalCount);
    return error;
  }

  /**
   * Track a string allocation
   *
   * @param str String that was allocated
   * @throws {MemoryLimitError} If memory limit is exceeded
   */
  trackString(str: string): void {
    if (!this.config.trackStrings) return;
    this.track(estimateStringSize(str));
  }

  /**
   * Track an array allocation
   *
   * @param length Array length
   * @param elementEstimate Optional per-element size estimate
   * @throws {MemoryLimitError} If memory limit is exceeded
   */
  trackArray(length: number, elementEstimate?: number): void {
    if (!this.config.trackArrays) return;
    this.track(estimateArraySize(length, elementEstimate));
  }

  /**
   * Track an object allocation
   *
   * @param propertyCount Number of properties
   * @throws {MemoryLimitError} If memory limit is exceeded
   */
  trackObject(propertyCount: number): void {
    if (!this.config.trackObjects) return;
    this.track(estimateObjectSize(propertyCount));
  }

  /**
   * Release tracked memory (for GC simulation)
   *
   * @param bytes Number of bytes to release
   */
  release(bytes: number): void {
    // Same reasoning as track(): never let NaN (or a negative "release") into the running total.
    if (typeof bytes !== 'number' || !(bytes > 0)) return;
    this.trackedBytes = Math.max(0, this.trackedBytes - bytes);
  }

  /**
   * Get current memory usage snapshot
   *
   * @returns Snapshot of memory usage
   */
  getSnapshot(): MemoryUsageSnapshot {
    return {
      trackedBytes: this.trackedBytes,
      peakTrackedBytes: this.peakTrackedBytes,
      allocationCount: this.allocationCount,
    };
  }

  /**
   * Get configured memory limit
   *
   * @returns Memory limit in bytes (0 = unlimited)
   */
  getLimit(): number {
    return this.config.memoryLimit;
  }

  /**
   * Check if tracking is enabled
   *
   * @returns True if any tracking is enabled
   */
  isEnabled(): boolean {
    return this.config.trackStrings || this.config.trackArrays || this.config.trackObjects;
  }

  /**
   * Format bytes as human-readable string
   *
   * @param bytes Number of bytes
   * @returns Formatted string (e.g., "10.5MB")
   */
  private formatBytes(bytes: number): string {
    if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(2)}GB`;
    if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)}MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(2)}KB`;
    return `${bytes}B`;
  }
}

/** What the realm's accounting (see ./realm-memory) hands the host. */
export interface RealmAccounting {
  chargePending: () => void;
  noteRefusal: (count: number) => void;
  /** The realm's `RegExp` with the text of a BigInt counted, for the double VM; undefined without a memory limit */
  patterns: unknown;
  /** The realm's own `Set`, `Map`, `WeakSet` and `WeakMap` charge each new entry from here on: called right before the script */
  countCollections: () => void;
  /** Refuses an item of a list, by how many there are with it, before it is added */
  anotherItem: (count: number) => void;
  /** The slots of the longest list the limit holds */
  mostSlots: number;
  /**
   * The realm's own method of a name, for a list, a text, a set, an iterator helper or a function of another
   * realm; null without a memory limit. See the end of `realmArrayAccountingSource` in ./realm-memory.
   */
  onCopy:
    | ((
        name: string,
        arity: number,
        list: unknown,
        fill: unknown,
        fillNext: unknown,
        handOver?: unknown,
      ) => (...args: unknown[]) => unknown)
    | null;
  /** (`text`: the text, or a function that answers with it) */
  onText: ((name: string, arity: number, text: unknown) => (...args: unknown[]) => unknown) | null;
  onSet: ((name: string, arity: number, set: unknown, method: unknown) => (...args: unknown[]) => unknown) | null;
  onHelper: ((helper: unknown) => () => unknown) | null;
  /** Refuses a list by the length it states, before anything of it is read */
  checkLength: (length: number, label: string) => void;
  /** Counts the text of an error a script gets, once. Null without a memory limit */
  caught: ((error: unknown) => void) | null;
  /** Counts what a call of `then` holds (1) until its promise has settled (-1). Null without a memory limit */
  countThen: ((calls: 1 | -1) => void) | null;
  /** The list of arguments that is given to `apply`, within what the limit holds */
  argumentList: (given: unknown, label: string) => unknown;
  /** What a `for...of` over a value goes through */
  oneByOne: (iterable: unknown) => unknown;
  /** The realm's own `values`, `keys` or `entries` of a built-in of the host. `start` answers with what puts the next item into a list */
  steps: (name: string, start: unknown) => () => unknown;
  /** Adds to what the script was handed (see ./handed-over), and refuses past the limit of that total */
  hand: (bytes: number) => void;
}

function isRealmAccounting(value: unknown): value is RealmAccounting {
  if (value === null || typeof value !== 'object') return false;
  const accounting = value as Partial<RealmAccounting>;
  return typeof accounting.chargePending === 'function' && typeof accounting.noteRefusal === 'function';
}

/**
 * Tells a realm's accounting of each refusal: after one it still charges in batches, after two it refuses before adding.
 * `payNoted` is that of the realm's checks (see ./deadline-guard).
 */
export function connectRealmAccounting(
  tracker: MemoryTracker | undefined,
  accounting: unknown,
  payNoted: () => void,
): void {
  if (tracker === undefined || !isRealmAccounting(accounting)) return;
  tracker.onRefusal((count) => accounting.noteRefusal(count));
  tracker.onAsk(payNoted);
}

/** Charges what a realm still holds back at the end of a run; returns the refusal where it is the run's first. */
export function chargeAtEnd(tracker: MemoryTracker | undefined, accounting: unknown): MemoryLimitError | undefined {
  if (tracker === undefined || !isRealmAccounting(accounting)) return undefined;
  const refusedBefore = tracker.hasExceededLimit();
  tracker.askHandedOver();
  try {
    accounting.chargePending();
  } catch {
    // Recorded by the tracker
  }
  // (A script that catches a refusal of the first total can still return a value)
  const refusal = tracker.getHandedOverRefusal();
  if (refusal !== undefined) return refusal;
  return !refusedBefore && tracker.hasExceededLimit() ? tracker.getRefusal() : undefined;
}

/** The error of a run that a refusal ends, as the host gets it. */
export function memoryLimitFailure({ message, usedBytes, limitBytes }: MemoryLimitError): ExecutionError {
  return { name: 'MemoryLimitError', message, code: 'MEMORY_LIMIT_EXCEEDED', data: { usedBytes, limitBytes } };
}

/**
 * What ended a failed run, and whether that is the memory limit. What the script threw is read first, as its getters are
 * code of the script: a refusal of the second total ends the run also when it was one of them that was refused, or when
 * the script caught it and then threw another error.
 */
export function describeFailure(
  failure: unknown,
  tracker: MemoryTracker | undefined,
  accounting: unknown,
): { error: unknown; thrown: ThrownDescription; isMemoryLimit: boolean } {
  const thrown = describeThrown(failure);
  const saysMemoryLimit = tracker !== undefined && isMemoryLimitPayload(failure);
  chargeAtEnd(tracker, accounting);
  const refusal = tracker?.getHandedOverRefusal();
  if (refusal !== undefined) return { error: refusal, thrown: describeThrown(refusal), isMemoryLimit: true };
  const isMemoryLimit = failure instanceof MemoryLimitError || (saysMemoryLimit && tracker.hasExceededLimit());
  return { error: failure, thrown, isMemoryLimit };
}

/**
 * Charges what a realm holds back after the host read the result (getters run then), and asks for the second total;
 * returns a refusal made during that read.
 */
export function chargeAfterRead(
  tracker: MemoryTracker | undefined,
  accounting: unknown,
  refusalsBeforeRead: number,
): MemoryLimitError | undefined {
  if (tracker === undefined) return undefined;
  if (isRealmAccounting(accounting)) {
    try {
      tracker.askHandedOver();
      accounting.chargePending();
    } catch {
      // Recorded by the tracker
    }
  }
  return tracker.getRefusalCount() > refusalsBeforeRead ? tracker.getLatestRefusal() : undefined;
}
