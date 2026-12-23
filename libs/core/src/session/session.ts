/**
 * Session Implementation
 *
 * Represents an active execution session with streaming events.
 *
 * @packageDocumentation
 */

import type { SessionId, CallId, SessionLimits, SessionStats } from '@enclave-vm/types';
import { generateCallId, generateSessionId, DEFAULT_SESSION_LIMITS } from '@enclave-vm/types';
import type {
  Session as ISession,
  SessionStateValue,
  SessionConfig,
  PendingToolCall,
  ToolResult,
  SessionFinalResult,
  AsyncToolHandler,
} from '../session-types';
import type { ExecutionStats } from '../types';
import { stringifyWithin, utf8Length, JsonTooLargeError, JsonTraversalLimitError } from '../bounded-json';
import { MAX_TIMEOUT_MS } from '../enclave-options';
import { SessionEmitter, createSessionEmitter } from './session-emitter';
import { SessionStateMachine, createSessionStateMachine } from './session-state-machine';

/**
 * Session creation options
 */
export interface SessionOptions {
  /**
   * Session configuration
   */
  config?: SessionConfig;

  /**
   * Async tool handler
   */
  toolHandler?: AsyncToolHandler;

  /**
   * Session ID (generated if not provided)
   */
  sessionId?: SessionId;

  /**
   * TTL in milliseconds: the session ends when it has passed, counted from its creation. With
   * `config.limits.sessionTtlMs` as well, the shorter one holds. A finite number: leave it out for
   * a session that does not end by itself.
   */
  ttlMs?: number;
}

/** The members of `config.limits` the session applies */
const APPLIED_LIMITS = [
  'sessionTtlMs',
  'maxToolCalls',
  'maxStdoutBytes',
  'maxToolResultBytes',
  'heartbeatIntervalMs',
] as const;

type AppliedLimits = Partial<Record<(typeof APPLIED_LIMITS)[number], number>>;

/**
 * @returns undefined when it is not set; `Infinity` is a limit nothing reaches
 * @throws TypeError unless `value` is a number
 */
function readLimit(name: string, value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || Number.isNaN(value)) throw new TypeError(`${name} must be a number`);
  return value;
}

/**
 * How long a session lives. Its first event says when it ends, so the end is a date: `Infinity` is
 * refused here.
 *
 * @throws TypeError unless `createdAt` and `value` milliseconds are a valid date
 */
function readLifetime(name: string, value: unknown, createdAt: number): number | undefined {
  const ttlMs = readLimit(name, value);
  if (ttlMs !== undefined && Number.isNaN(new Date(createdAt + ttlMs).getTime())) {
    throw new TypeError(`${name} must be a finite number of milliseconds after which there is a valid date`);
  }
  return ttlMs;
}

/** @throws TypeError for a limit that is not a number */
function readLimits(limits: Partial<SessionLimits> | null | undefined): AppliedLimits {
  if (limits === undefined || limits === null) return {};
  if (typeof limits !== 'object') throw new TypeError('Session limits must be an object');
  const applied: AppliedLimits = {};
  for (const name of APPLIED_LIMITS) {
    applied[name] = readLimit(`Session limits.${name}`, limits[name]);
  }
  return applied;
}

/** The part of `text` that fits in `bytes` bytes of UTF-8, without a character cut in two */
function withinBytes(text: string, bytes: number): string {
  const start = Buffer.from(text, 'utf8').subarray(0, Math.max(0, bytes));
  // `stream` keeps back a character whose last bytes are missing
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(start, { stream: true });
}

/** Why a session ended whose lifetime has passed */
const LIFETIME_OVER = 'Session lifetime exceeded';

/** An error of the session's own, with the code a caller tells it by */
function limitError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

/**
 * Session class
 *
 * Manages an execution session with streaming events and async tool calls.
 */
export class Session implements ISession {
  readonly sessionId: SessionId;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly events: SessionEmitter;

  private readonly stateMachine: SessionStateMachine;
  private readonly config: SessionConfig;
  private readonly toolHandler?: AsyncToolHandler;
  private readonly limits: AppliedLimits;
  /** Whether the session ends at `expiresAt`: only a lifetime that was given is applied */
  private readonly hasLifetime: boolean;
  private lifetimeTimer: ReturnType<typeof setTimeout> | null = null;
  private stdoutEnded = false;
  private _pendingToolCall: PendingToolCall | null = null;
  /**
   * How the promise of the pending tool call is settled. Kept beside the pending call and tied
   * to its call id from the moment the call exists, so a result always reaches the call it was
   * submitted for, whenever the tool handler of that call settles.
   */
  private pendingSettlement: {
    callId: CallId;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  } | null = null;
  private readonly stats: ExecutionStats;
  private stdoutBytes: number;
  /** The promise every caller of wait() gets while the session is running, and how it is resolved */
  private waitPromise: Promise<SessionFinalResult> | null = null;
  private resolveWait: ((result: SessionFinalResult) => void) | null = null;
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null;

  constructor(options: SessionOptions = {}) {
    this.sessionId = options.sessionId ?? generateSessionId();
    this.createdAt = Date.now();
    this.config = options.config ?? {};
    this.toolHandler = options.toolHandler;

    this.limits = readLimits(this.config.limits);

    // Calculate expiration
    const lifetimes = [
      readLifetime('Session ttlMs', options.ttlMs, this.createdAt),
      readLifetime('Session limits.sessionTtlMs', this.limits.sessionTtlMs, this.createdAt),
    ].filter((ttl): ttl is number => ttl !== undefined);
    this.hasLifetime = lifetimes.length > 0;
    this.expiresAt = this.createdAt + (this.hasLifetime ? Math.min(...lifetimes) : DEFAULT_SESSION_LIMITS.sessionTtlMs);

    // Initialize stats
    this.stats = {
      duration: 0,
      toolCallCount: 0,
      iterationCount: 0,
      startTime: this.createdAt,
      endTime: 0,
    };

    // Track stdout bytes separately (not in ExecutionStats)
    this.stdoutBytes = 0;

    // Create event emitter
    this.events = createSessionEmitter(this.sessionId, {
      expiresAt: new Date(this.expiresAt),
    });

    // Create state machine
    this.stateMachine = createSessionStateMachine('starting');

    // Set up state transition handling
    this.stateMachine.onTransition((from, to, event) => {
      this.handleStateTransition(from, to, event);
    });
  }

  /**
   * Get current state
   */
  get state(): SessionStateValue {
    return this.stateMachine.getState();
  }

  /**
   * Get current sequence number
   */
  get seq(): number {
    return this.events.getSeq();
  }

  /**
   * Get pending tool call
   */
  get pendingToolCall(): PendingToolCall | null {
    return this._pendingToolCall;
  }

  /**
   * Start the session
   *
   * Emits session_init event and transitions to running.
   */
  start(): void {
    if (this.state !== 'starting') {
      throw new Error(`Cannot start session in state: ${this.state}`);
    }

    // Emit session init event
    this.events.emitSessionInit();

    // Start heartbeat if configured
    const heartbeatMs =
      this.limits.heartbeatIntervalMs ?? this.config.heartbeatIntervalMs ?? DEFAULT_SESSION_LIMITS.heartbeatIntervalMs;
    if (heartbeatMs > 0) {
      this.startHeartbeat(heartbeatMs);
    }

    // Transition to running
    this.stateMachine.transition({ type: 'running' });

    if (this.hasLifetime) {
      this.watchLifetime();
    }
  }

  /**
   * Emit stdout output
   *
   * With `limits.maxStdoutBytes`, the output ends where the limit is reached: the chunk that goes
   * over it is cut there, and later ones are dropped.
   */
  emitStdout(chunk: string): void {
    if (this.stateMachine.isTerminal() || this.stdoutEnded) {
      return; // Ignore after session ends
    }
    const maxBytes = this.limits.maxStdoutBytes;
    let text = chunk;
    let bytes = Buffer.byteLength(chunk, 'utf8');
    if (maxBytes !== undefined && this.stdoutBytes + bytes > maxBytes) {
      this.stdoutEnded = true;
      text = withinBytes(chunk, maxBytes - this.stdoutBytes);
      bytes = Buffer.byteLength(text, 'utf8');
    }
    this.stdoutBytes += bytes;
    if (!this.stdoutEnded || text !== '') this.events.emitStdout(text);
    if (this.stdoutEnded) {
      this.events.emitLog('warn', `The output reached the limit of ${maxBytes} bytes: the rest is dropped`);
    }
  }

  /**
   * Emit log message
   */
  emitLog(level: 'debug' | 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>): void {
    if (this.stateMachine.isTerminal()) {
      return;
    }
    this.events.emitLog(level, message, data);
  }

  /**
   * Request a tool call
   *
   * Transitions to waiting_for_tool state and emits tool_call event. A call over
   * `limits.maxToolCalls`, or after the lifetime of the session, is refused and reaches nobody.
   *
   * @returns Promise that resolves when tool result is submitted
   */
  async requestToolCall(toolName: string, args: Record<string, unknown>): Promise<unknown> {
    if (this.state !== 'running') {
      throw new Error(`Cannot request tool call in state: ${this.state}`);
    }
    // The timer of the lifetime fires between jobs only: a caller that kept the thread gets here first
    if (this.hasLifetime && Date.now() > this.expiresAt) {
      await this.cancel(LIFETIME_OVER);
      throw limitError(LIFETIME_OVER, 'SESSION_CANCELLED');
    }
    const maxToolCalls = this.limits.maxToolCalls;
    if (maxToolCalls !== undefined && this.stats.toolCallCount >= maxToolCalls) {
      throw limitError(`Maximum tool call limit exceeded (${maxToolCalls})`, 'MAX_TOOL_CALLS_EXCEEDED');
    }

    const callId = generateCallId();
    const timestamp = Date.now();

    // Store pending tool call
    this._pendingToolCall = {
      callId,
      toolName,
      args,
      timestamp,
    };

    // The promise that submitToolResult settles. It exists before the tool handler is told
    // about the call: a handler may submit the result before it returns.
    const settled = new Promise<unknown>((resolve, reject) => {
      this.pendingSettlement = { callId, resolve, reject };
    });
    // The caller gets `settled` below. If the handler throws first, nobody does: a rejection
    // that arrives later (cancel) then has no listener of its own.
    settled.catch(() => undefined);

    // Emit tool call event
    this.events.emitToolCall(callId, toolName, args);

    // Transition to waiting_for_tool
    this.stateMachine.transition({
      type: 'tool_call',
      callId,
      toolName,
    });

    // Increment tool call count
    this.stats.toolCallCount++;

    // Notify tool handler if provided
    if (this.toolHandler) {
      await this.toolHandler(callId, toolName, args);
    }

    // Settled when submitToolResult is called for this call (or the session is cancelled)
    return settled;
  }

  /**
   * Submit a tool result
   */
  async submitToolResult(result: ToolResult): Promise<void> {
    if (this.state !== 'waiting_for_tool') {
      throw new Error(`Cannot submit tool result in state: ${this.state}`);
    }

    if (!this._pendingToolCall) {
      throw new Error('No pending tool call');
    }

    if (this._pendingToolCall.callId !== result.callId) {
      throw new Error(`Tool result callId mismatch: expected ${this._pendingToolCall.callId}, got ${result.callId}`);
    }

    // How this call is settled (the settlement of the pending call, by its call id)
    const settlement = this.pendingSettlement?.callId === result.callId ? this.pendingSettlement : null;

    // Clear pending call before resolving
    this._pendingToolCall = null;
    this.pendingSettlement = null;

    // Emit tool result applied event
    this.events.emitToolResultApplied(result.callId);

    // Transition back to running
    this.stateMachine.transition({
      type: 'tool_result',
      callId: result.callId,
    });

    // Resolve or reject the tool call promise
    if (result.success) {
      const refusal = this.checkResultSize(result.value);
      if (refusal) settlement?.reject(refusal);
      else settlement?.resolve(result.value);
    } else {
      const error = new Error(result.error?.message ?? 'Tool call failed');
      (error as Error & { code?: string }).code = result.error?.code;
      settlement?.reject(error);
    }
  }

  /** The error of a tool result over `limits.maxToolResultBytes`, counted in the bytes of its JSON */
  private checkResultSize(value: unknown): Error | undefined {
    const maxBytes = this.limits.maxToolResultBytes;
    if (maxBytes === undefined || maxBytes === Infinity) return undefined;
    try {
      const json = stringifyWithin(value, maxBytes);
      if (json === undefined || utf8Length(json) <= maxBytes) return undefined;
    } catch (error: unknown) {
      if (!(error instanceof JsonTooLargeError) && !(error instanceof JsonTraversalLimitError)) {
        return limitError('Tool result must be JSON-serializable', 'TOOL_RESULT_NOT_JSON');
      }
    }
    return limitError(`Tool result exceeds the limit of ${maxBytes} bytes`, 'TOOL_RESULT_TOO_LARGE');
  }

  /**
   * Complete the session successfully
   */
  complete(value?: unknown): void {
    if (this.stateMachine.isTerminal()) {
      return;
    }

    this.stopTimers();
    this.stats.endTime = Date.now();
    this.stats.duration = this.stats.endTime - this.stats.startTime;

    // Emit final event
    this.events.emitFinalSuccess(value, this.toSessionStats());

    // Transition to completed
    this.stateMachine.transition({ type: 'complete', value });

    // Resolve wait promise
    this.resolveWaitPromise({
      success: true,
      value,
      stats: { ...this.stats },
      finalState: 'completed',
    });
  }

  /**
   * Fail the session with an error
   */
  fail(error: Error): void {
    if (this.stateMachine.isTerminal()) {
      return;
    }

    this.stopTimers();
    this.stats.endTime = Date.now();
    this.stats.duration = this.stats.endTime - this.stats.startTime;

    const errorInfo = {
      code: (error as Error & { code?: string }).code ?? 'EXECUTION_ERROR',
      message: error.message,
    };

    // Emit final event
    this.events.emitFinalError(errorInfo, this.toSessionStats());

    // Transition to failed
    this.stateMachine.transition({ type: 'error', error });

    // Resolve wait promise
    this.resolveWaitPromise({
      success: false,
      error: {
        message: error.message,
        name: error.name,
        code: errorInfo.code,
      },
      stats: { ...this.stats },
      finalState: 'failed',
    });
  }

  /**
   * Cancel the session
   */
  async cancel(reason?: string): Promise<void> {
    if (this.stateMachine.isTerminal()) {
      return;
    }

    this.stopTimers();
    this.stats.endTime = Date.now();
    this.stats.duration = this.stats.endTime - this.stats.startTime;

    // Emit error event for cancellation
    this.events.emitError('SESSION_CANCELLED', reason ?? 'Session was cancelled', false);

    // Emit final event
    this.events.emitFinalError(
      {
        code: 'SESSION_CANCELLED',
        message: reason ?? 'Session was cancelled',
      },
      this.toSessionStats(),
    );

    // Reject pending tool call if any
    if (this._pendingToolCall) {
      this.pendingSettlement?.reject(new Error('Session cancelled'));
      this._pendingToolCall = null;
      this.pendingSettlement = null;
    }

    // Transition to cancelled
    this.stateMachine.transition({ type: 'cancel', reason });

    // Resolve wait promise
    this.resolveWaitPromise({
      success: false,
      error: {
        message: reason ?? 'Session was cancelled',
        name: 'CancellationError',
        code: 'SESSION_CANCELLED',
      },
      stats: { ...this.stats },
      finalState: 'cancelled',
    });
  }

  /**
   * Wait for the session to complete
   */
  wait(): Promise<SessionFinalResult> {
    // If already terminal, return immediately
    if (this.stateMachine.isTerminal()) {
      const state = this.state as 'completed' | 'cancelled' | 'failed';
      if (state === 'completed') {
        return Promise.resolve({
          success: true,
          value: this.stateMachine.getCompletionValue(),
          stats: { ...this.stats },
          finalState: state,
        });
      } else if (state === 'failed') {
        const error = this.stateMachine.getError();
        return Promise.resolve({
          success: false,
          error: error
            ? {
                message: error.message,
                name: error.name,
              }
            : undefined,
          stats: { ...this.stats },
          finalState: state,
        });
      } else {
        return Promise.resolve({
          success: false,
          error: {
            message: this.stateMachine.getCancelReason() ?? 'Session cancelled',
            name: 'CancellationError',
            code: 'SESSION_CANCELLED',
          },
          stats: { ...this.stats },
          finalState: state,
        });
      }
    }

    // Return existing promise if already waiting: every waiter is settled when the session ends
    if (!this.waitPromise) {
      this.waitPromise = new Promise((resolve) => {
        this.resolveWait = resolve;
      });
    }
    return this.waitPromise;
  }

  /**
   * Get current execution statistics
   */
  getStats(): ExecutionStats {
    const now = Date.now();
    return {
      ...this.stats,
      duration: this.stateMachine.isTerminal() ? this.stats.duration : now - this.stats.startTime,
      endTime: this.stateMachine.isTerminal() ? this.stats.endTime : now,
    };
  }

  /**
   * Convert to SessionStats for protocol
   */
  private toSessionStats(): SessionStats {
    return {
      durationMs: this.stats.duration || Date.now() - this.stats.startTime,
      toolCallCount: this.stats.toolCallCount,
      stdoutBytes: this.stdoutBytes,
    };
  }

  /**
   * Handle state transitions
   */
  private handleStateTransition(from: SessionStateValue, to: SessionStateValue, _event: unknown): void {
    // Log state transitions if in debug mode
    if (process.env['NODE_ENV'] === 'development') {
      console.debug(`Session ${this.sessionId}: ${from} -> ${to}`);
    }
  }

  /**
   * Start heartbeat timer
   */
  private startHeartbeat(intervalMs: number): void {
    this.heartbeatInterval = setInterval(
      () => {
        if (!this.stateMachine.isTerminal()) {
          this.events.emitHeartbeat();
        }
      },
      // A longer delay than a timer holds would fire at once
      Math.min(intervalMs, MAX_TIMEOUT_MS),
    );
  }

  /**
   * End the session once its lifetime has passed. A lifetime longer than a timer holds is waited
   * for in parts. In Node.js, the wait alone does not keep the process alive.
   */
  private watchLifetime(): void {
    const left = this.expiresAt - Date.now();
    if (left <= 0) {
      void this.cancel(LIFETIME_OVER);
      return;
    }
    this.lifetimeTimer = setTimeout(() => this.watchLifetime(), Math.min(left, MAX_TIMEOUT_MS));
    this.lifetimeTimer.unref?.();
  }

  /**
   * Stop the timers of the heartbeat and of the lifetime
   */
  private stopTimers(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    if (this.lifetimeTimer) {
      clearTimeout(this.lifetimeTimer);
      this.lifetimeTimer = null;
    }
  }

  /**
   * Resolve the wait promise
   */
  private resolveWaitPromise(result: SessionFinalResult): void {
    if (this.resolveWait) {
      this.resolveWait(result);
      this.resolveWait = null;
      this.waitPromise = null;
    }
  }
}

/**
 * Create a new session
 */
export function createSession(options?: SessionOptions): Session {
  return new Session(options);
}
