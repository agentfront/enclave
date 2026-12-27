/**
 * Worker Pool Message Protocol
 *
 * Type definitions for messages exchanged between main thread and worker threads.
 * All messages are JSON-serialized to prevent structured clone attacks.
 *
 * @packageDocumentation
 */

import { z } from 'zod';
import { TOOL_NAMESPACE_TOOL_NAME_PATTERN, type NormalizedToolNamespace } from '@enclave-vm/ast';
import type { ResourceUsage } from './config';
import type { SpecialResultValue } from './result-encoding';
import type { ConsoleLevel } from '../../console-handler';
import type { SerializableSuspiciousPattern } from '../../double-vm/types';
import type { SecureProxyLevelConfig } from '../../types';
import type { ReferenceConfig } from '../../sidecar/reference-config';
import type { ReplayedCall } from '../../replayed-calls';
import type { RefusedCall } from '../../refused-call';

/**
 * Serialized error format for cross-thread communication
 * Errors are serialized to prevent prototype pollution
 */
export interface SerializedError {
  /** Error name/type */
  name: string;
  /** Error message */
  message: string;
  /** Error code if available */
  code?: string;
  /** Sanitized stack trace (only if sanitizeStackTraces is false) */
  stack?: string;
  /** Structured details of the error (JSON data), as `ExecutionError.data` */
  data?: Record<string, unknown>;
}

/** A regular expression as it crosses the thread boundary. */
export interface SerializedPattern {
  source: string;
  flags: string;
}

/**
 * The double VM configuration as it crosses the thread boundary: regular expressions as source
 * and flags, custom suspicious patterns as serialized detectors.
 */
export interface SerializedDoubleVmConfig {
  /** false runs the script in a single VM inside the worker (not recommended) */
  enabled: boolean;
  parentTimeoutBuffer: number;
  parentValidation: {
    validateOperationNames: boolean;
    allowedOperationPattern?: SerializedPattern;
    blockedOperationPatterns?: SerializedPattern[];
    maxOperationsPerSecond: number;
    blockSuspiciousSequences: boolean;
    rapidEnumerationThreshold: number;
    rapidEnumerationOverrides: Record<string, number>;
    /** The host's custom suspicious patterns (the default ones are added inside the worker) */
    suspiciousPatterns: SerializableSuspiciousPattern[];
  };
}

/**
 * Execution statistics from the worker
 */
export interface WorkerExecutionStats {
  /** Total execution duration in milliseconds */
  duration: number;
  /** Number of tool calls made */
  toolCallCount: number;
  /** Number of loop iterations */
  iterationCount: number;
  /** Start timestamp */
  startTime: number;
  /** End timestamp */
  endTime: number;
}

/**
 * Serializable configuration sent to worker
 * Excludes non-serializable fields like functions
 */
export interface SerializedConfig {
  /** Execution timeout in milliseconds */
  timeout: number;
  /** Maximum loop iterations */
  maxIterations: number;
  /** Maximum tool calls */
  maxToolCalls: number;
  /** Maximum console output in bytes */
  maxConsoleOutputBytes: number;
  /** Maximum console calls */
  maxConsoleCalls: number;
  /** Whether to sanitize stack traces */
  sanitizeStackTraces: boolean;
  /** Maximum sanitization depth */
  maxSanitizeDepth: number;
  /** Maximum properties per object in sanitized values */
  maxSanitizeProperties: number;
  /** Custom globals (serializable values only) */
  globals?: Record<string, unknown>;
  /**
   * Security level - determines which globals are available in sandbox
   * Used for defense-in-depth with AST guard
   */
  securityLevel: 'STRICT' | 'SECURE' | 'STANDARD' | 'PERMISSIVE';
  /**
   * Validated tool namespaces to bind in the sandbox (`mail.list(args)` calls the tool
   * `mail.list` through the worker's callTool)
   */
  toolNamespaces?: NormalizedToolNamespace[];
  /**
   * Whether the host has a consoleHandler: the sandbox then gets the handler console at every
   * security level, and each console message carries one formatted line as its only argument
   */
  hasConsoleHandler?: boolean;
  /** Memory limit for the in-sandbox allocation tracking, in bytes (0 = no tracking) */
  memoryLimit?: number;
  /** Maximum size of a tool request or response, in bytes */
  toolBridgeMaxPayloadBytes?: number;
  /** Secure proxy (membrane) configuration of the enclave */
  secureProxyConfig?: SecureProxyLevelConfig;
  /** Cap on calls into host functions passed in `globals` */
  maxGlobalFunctionCalls?: number;
  /** Global names the script's realm may hold (`realmGlobals: 'allowlist'`); absent otherwise */
  realmGlobalAllowlist?: string[];
  /** Whether the single VM freezes the built-in prototypes */
  freezeBuiltinPrototypes?: boolean;
  /** See `ExecutionContext.setsArrayConstructor` */
  setsArrayConstructor?: boolean;
  /** The run's checked `replayedCalls` */
  replayedCalls?: ReplayedCall[];
  /** The run's checked `replayedCallsResumeAtMs` */
  replayedCallsResumeAtMs?: number;
  /** Reference (sidecar) configuration: the worker needs it to treat reference ids correctly */
  referenceConfig?: ReferenceConfig;
  /**
   * How the script is isolated inside the worker. Absent means the double VM with its defaults.
   */
  doubleVm?: SerializedDoubleVmConfig;
}

// ============================================================================
// Main Thread → Worker Messages
// ============================================================================

/**
 * Execute code in the worker
 */
export interface ExecuteMessage {
  type: 'execute';
  /** Unique request identifier */
  requestId: string;
  /** Code to execute (already transformed) */
  code: string;
  /** Serialized execution config */
  config: SerializedConfig;
  /** When the time of the script is over, on the clock of `Date.now()`: waiting for a free worker counts */
  deadline?: number;
}

/**
 * Response to a tool call from the worker
 */
export interface ToolResponseMessage {
  type: 'tool-response';
  /** Original request identifier */
  requestId: string;
  /** Tool call identifier */
  callId: string;
  /**
   * The host's answer in the string tool-bridge format (see ../../tool-bridge): the sanitized
   * result, or an error that says whether the tool itself failed or the host refused the call.
   * It is produced by the same bridge as for an in-process execution.
   */
  response: string;
}

/**
 * Request memory usage report from worker
 */
export interface MemoryReportRequestMessage {
  type: 'memory-report';
}

/**
 * Abort a running execution
 */
export interface AbortMessage {
  type: 'abort';
  /** Request to abort */
  requestId: string;
}

/**
 * Terminate the worker
 */
export interface TerminateMessage {
  type: 'terminate';
  /** Whether to wait for current execution to finish */
  graceful: boolean;
}

/**
 * Union of all messages from main thread to worker
 */
export type MainToWorkerMessage =
  | ExecuteMessage
  | ToolResponseMessage
  | MemoryReportRequestMessage
  | AbortMessage
  | TerminateMessage;

// ============================================================================
// Worker → Main Thread Messages
// ============================================================================

/**
 * Worker is ready to receive executions
 */
export interface WorkerReadyMessage {
  type: 'ready';
}

/**
 * Tool call request from worker
 */
export interface ToolCallMessage {
  type: 'tool-call';
  /** Execution request identifier */
  requestId: string;
  /** Unique identifier for this tool call */
  callId: string;
  /** Name of the tool to call */
  toolName: string;
  /** Arguments for the tool (must be object to match Zod schema) */
  args: Record<string, unknown>;
}

/**
 * Execution result from worker
 */
export interface ExecutionResultMessage {
  type: 'result';
  /** Request identifier */
  requestId: string;
  /** Whether execution succeeded */
  success: boolean;
  /** Return value (if successful), as JSON data */
  value?: unknown;
  /** Values in `value` JSON cannot carry (Date, NaN, Infinity, undefined), restored by the pool */
  specialValues?: SpecialResultValue[];
  /** Error (if failed) */
  error?: SerializedError;
  /** Execution statistics */
  stats: WorkerExecutionStats;
  /** The first tool call the sandbox refused itself */
  refusedCall?: RefusedCall;
}

/**
 * Memory usage report from worker
 */
export interface MemoryReportResultMessage {
  type: 'memory-report-result';
  /** Memory usage statistics */
  usage: ResourceUsage;
}

/**
 * Console output from worker
 */
export interface ConsoleMessage {
  type: 'console';
  /** Execution request identifier */
  requestId: string;
  /** Console level */
  level: ConsoleLevel;
  /** Console arguments */
  args: unknown[];
}

/**
 * The worker has nothing left to run for an execution.
 *
 * Sent after the result, from a new turn of the worker's event loop: a turn the worker only
 * reaches when the script, and everything the script scheduled, has stopped running. The pool
 * waits for it before the worker is given to another execution.
 */
export interface WorkerIdleMessage {
  type: 'idle';
  /** The execution that has ended */
  requestId: string;
  /** What the worker still holds, in bytes, garbage the engine has not collected yet included */
  held: HeldMemory;
}

/** Memory of a worker, as the check of its limit counts it */
export interface HeldMemory {
  heapUsed: number;
  /** Outside of the heap, array buffers included */
  external: number;
}

/**
 * Union of all messages from worker to main thread
 */
export type WorkerToMainMessage =
  | WorkerReadyMessage
  | ToolCallMessage
  | ExecutionResultMessage
  | MemoryReportResultMessage
  | ConsoleMessage
  | WorkerIdleMessage;

// ============================================================================
// Message Validation Schemas
// ============================================================================

/**
 * Tool name regex pattern, shared with the iframe protocol and the tool-namespace normalizer:
 * letters, numbers, colons, dots (tool namespaces: `mail.list`), underscores, hyphens; must start
 * with a letter.
 */
const TOOL_NAME_PATTERN = TOOL_NAMESPACE_TOOL_NAME_PATTERN;

/**
 * UUID-like pattern for request/call IDs
 */
const ID_PATTERN = /^[a-zA-Z0-9-]+$/;

/**
 * Zod schema for tool call messages
 */
export const toolCallMessageSchema = z
  .object({
    type: z.literal('tool-call'),
    requestId: z.string().min(1).max(100).regex(ID_PATTERN),
    callId: z.string().min(1).max(100).regex(ID_PATTERN),
    toolName: z.string().min(1).max(256).regex(TOOL_NAME_PATTERN),
    args: z.record(z.string(), z.unknown()),
  })
  .strict();

/**
 * Zod schema for execution result messages
 */
export const executionResultMessageSchema = z
  .object({
    type: z.literal('result'),
    requestId: z.string().min(1).max(100).regex(ID_PATTERN),
    success: z.boolean(),
    value: z.unknown().optional(),
    specialValues: z
      .array(
        z
          .object({
            path: z.array(z.union([z.string(), z.number().int().nonnegative()])).max(64),
            kind: z.enum(['date', 'nan', 'infinity', '-infinity', 'undefined']),
            time: z.number().nullable().optional(),
          })
          .strict(),
      )
      .optional(),
    error: z
      .object({
        name: z.string().max(100),
        message: z.string().max(10000),
        code: z.string().max(100).optional(),
        stack: z.string().max(10000).optional(),
        data: z.record(z.string(), z.unknown()).optional(),
      })
      .optional(),
    stats: z.object({
      duration: z.number().nonnegative(),
      toolCallCount: z.number().nonnegative().int(),
      iterationCount: z.number().nonnegative().int(),
      startTime: z.number().nonnegative(),
      endTime: z.number().nonnegative(),
    }),
    refusedCall: z
      .object({
        code: z.enum([
          'MAX_TOOL_CALLS_EXCEEDED',
          'RATE_LIMIT_EXCEEDED',
          'OPERATION_NOT_ALLOWED',
          'OPERATION_BLOCKED',
          'SUSPICIOUS_SEQUENCE',
        ]),
        toolName: z.string().max(256).optional(),
        pattern: z.string().max(256).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/**
 * Zod schema for memory report result messages
 */
export const memoryReportResultMessageSchema = z
  .object({
    type: z.literal('memory-report-result'),
    usage: z.object({
      rss: z.number().nonnegative(),
      heapTotal: z.number().nonnegative(),
      heapUsed: z.number().nonnegative(),
      external: z.number().nonnegative(),
      arrayBuffers: z.number().nonnegative(),
    }),
  })
  .strict();

/**
 * Zod schema for console messages
 */
export const consoleMessageSchema = z
  .object({
    type: z.literal('console'),
    requestId: z.string().min(1).max(100).regex(ID_PATTERN),
    level: z.enum(['log', 'warn', 'error', 'info', 'debug']),
    args: z.array(z.unknown()).max(100),
  })
  .strict();

/**
 * Zod schema for worker ready messages
 */
export const workerReadyMessageSchema = z
  .object({
    type: z.literal('ready'),
  })
  .strict();

/**
 * Zod schema for worker idle messages
 */
export const workerIdleMessageSchema = z
  .object({
    type: z.literal('idle'),
    requestId: z.string().min(1).max(100).regex(ID_PATTERN),
    held: z.object({ heapUsed: z.number().nonnegative(), external: z.number().nonnegative() }).strict(),
  })
  .strict();

/**
 * Union schema for all worker-to-main messages
 */
export const workerToMainMessageSchema = z.discriminatedUnion('type', [
  workerReadyMessageSchema,
  toolCallMessageSchema,
  executionResultMessageSchema,
  memoryReportResultMessageSchema,
  consoleMessageSchema,
  workerIdleMessageSchema,
]);

/**
 * Type guard for tool call messages
 */
export function isToolCallMessage(msg: WorkerToMainMessage): msg is ToolCallMessage {
  return msg.type === 'tool-call';
}

/**
 * Type guard for execution result messages
 */
export function isExecutionResultMessage(msg: WorkerToMainMessage): msg is ExecutionResultMessage {
  return msg.type === 'result';
}

/**
 * Type guard for memory report result messages
 */
export function isMemoryReportResultMessage(msg: WorkerToMainMessage): msg is MemoryReportResultMessage {
  return msg.type === 'memory-report-result';
}

/**
 * Type guard for console messages
 */
export function isConsoleMessage(msg: WorkerToMainMessage): msg is ConsoleMessage {
  return msg.type === 'console';
}

/**
 * Type guard for worker ready messages
 */
export function isWorkerReadyMessage(msg: WorkerToMainMessage): msg is WorkerReadyMessage {
  return msg.type === 'ready';
}

/**
 * Type guard for worker idle messages
 */
export function isWorkerIdleMessage(msg: WorkerToMainMessage): msg is WorkerIdleMessage {
  return msg.type === 'idle';
}
