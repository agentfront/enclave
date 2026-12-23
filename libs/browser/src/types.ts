/**
 * Browser Enclave Types
 *
 * Configuration types for the browser-based sandbox using double iframe isolation.
 *
 * @packageDocumentation
 */

import type {
  NormalizedToolNamespace,
  PartialPreScannerConfig,
  PreScannerPresetLevel,
  ToolNamespaces,
} from '@enclave-vm/ast';

export type { NormalizedToolNamespace, ToolNamespaces };

/**
 * Security levels (mirrored from @enclave-vm/core for browser independence)
 */
export type SecurityLevel = 'STRICT' | 'SECURE' | 'STANDARD' | 'PERMISSIVE';

/**
 * AST validation preset
 */
export type AstPreset = 'agentscript' | 'strict' | 'secure' | 'standard' | 'permissive';

/**
 * Tool call handler function
 *
 * Called for every `callTool(name, args)` and every `toolNamespaces` method call that passes the
 * enclave's checks. The script's `callTool` options are applied inside the sandbox and are not
 * passed to the handler.
 */
export type ToolHandler = (toolName: string, args: Record<string, unknown>) => Promise<unknown>;

/**
 * Options a script may pass as the third argument of `callTool(name, args, options)`, or as the
 * second argument of a `toolNamespaces` method (mirrored from @enclave-vm/core).
 */
export interface CallToolOptions {
  /**
   * When `false`, a failing tool resolves to `{ success: false, error }` instead of throwing, and
   * a successful call to `{ success: true, data }`. Refusals by the enclave itself (tool-call cap,
   * rate limit, operation-name and suspicious-sequence checks, invalid arguments) always throw.
   *
   * @default true
   */
  throwOnError?: boolean;
}

/**
 * Error details a script receives for a failing tool when `throwOnError` is `false`.
 */
export interface ToolCallErrorInfo {
  name: string;
  message: string;
  code?: string;
  toolName: string;
}

/**
 * What `callTool(name, args, { throwOnError: false })` resolves to inside the sandbox.
 */
export type ToolCallResult<T = unknown> = { success: true; data: T } | { success: false; error: ToolCallErrorInfo };

/**
 * Execution result from the browser sandbox
 */
export interface ExecutionResult<T = unknown> {
  success: boolean;
  value?: T;
  error?: ExecutionError;
  stats: ExecutionStats;
}

/**
 * Execution error details
 */
export interface ExecutionError {
  message: string;
  name: string;
  stack?: string;
  code?: string;
  data?: Record<string, unknown>;
}

/**
 * Execution statistics
 */
export interface ExecutionStats {
  duration: number;
  toolCallCount: number;
  iterationCount: number;
  startTime: number;
  endTime: number;
}

/**
 * Secure proxy configuration
 */
export interface SecureProxyLevelConfig {
  blockConstructor: boolean;
  blockPrototype: boolean;
  blockLegacyAccessors: boolean;
  /**
   * Has no effect in the browser: the proxy wraps a value when it is read, at any depth, and
   * refuses the blocked properties at every one of them.
   */
  proxyMaxDepth: number;
  throwOnBlocked: boolean;
}

/**
 * Security level configuration
 */
export interface SecurityLevelConfig {
  timeout: number;
  maxIterations: number;
  maxToolCalls: number;
  maxSanitizeDepth: number;
  maxSanitizeProperties: number;
  sanitizeStackTraces: boolean;
  blockTimingAPIs: boolean;
  allowUnboundedLoops: boolean;
  unicodeSecurityCheck: boolean;
  allowFunctionsInGlobals: boolean;
  maxConsoleOutputBytes: number;
  maxConsoleCalls: number;
  secureProxy: SecureProxyLevelConfig;
}

/**
 * Pre-defined security level configurations (mirrored from core)
 */
export const SECURITY_LEVEL_CONFIGS: Record<SecurityLevel, SecurityLevelConfig> = {
  STRICT: {
    timeout: 5000,
    maxIterations: 1000,
    maxToolCalls: 10,
    maxSanitizeDepth: 5,
    maxSanitizeProperties: 50,
    sanitizeStackTraces: true,
    blockTimingAPIs: true,
    allowUnboundedLoops: false,
    unicodeSecurityCheck: true,
    allowFunctionsInGlobals: false,
    maxConsoleOutputBytes: 64 * 1024,
    maxConsoleCalls: 100,
    secureProxy: {
      blockConstructor: true,
      blockPrototype: true,
      blockLegacyAccessors: true,
      proxyMaxDepth: 5,
      throwOnBlocked: true,
    },
  },
  SECURE: {
    timeout: 15000,
    maxIterations: 5000,
    maxToolCalls: 50,
    maxSanitizeDepth: 10,
    maxSanitizeProperties: 100,
    sanitizeStackTraces: true,
    blockTimingAPIs: false,
    allowUnboundedLoops: false,
    unicodeSecurityCheck: true,
    allowFunctionsInGlobals: false,
    maxConsoleOutputBytes: 256 * 1024,
    maxConsoleCalls: 500,
    secureProxy: {
      blockConstructor: true,
      blockPrototype: true,
      blockLegacyAccessors: true,
      proxyMaxDepth: 10,
      throwOnBlocked: true,
    },
  },
  STANDARD: {
    timeout: 30000,
    maxIterations: 10000,
    maxToolCalls: 100,
    maxSanitizeDepth: 20,
    maxSanitizeProperties: 500,
    sanitizeStackTraces: false,
    blockTimingAPIs: false,
    allowUnboundedLoops: true,
    unicodeSecurityCheck: false,
    allowFunctionsInGlobals: false,
    maxConsoleOutputBytes: 1024 * 1024,
    maxConsoleCalls: 1000,
    secureProxy: {
      blockConstructor: true,
      blockPrototype: true,
      blockLegacyAccessors: true,
      proxyMaxDepth: 15,
      throwOnBlocked: true,
    },
  },
  PERMISSIVE: {
    timeout: 60000,
    maxIterations: 100000,
    maxToolCalls: 1000,
    maxSanitizeDepth: 50,
    maxSanitizeProperties: 1000,
    sanitizeStackTraces: false,
    blockTimingAPIs: false,
    allowUnboundedLoops: true,
    unicodeSecurityCheck: false,
    allowFunctionsInGlobals: true,
    maxConsoleOutputBytes: 10 * 1024 * 1024,
    maxConsoleCalls: 10000,
    secureProxy: {
      blockConstructor: false,
      blockPrototype: true,
      blockLegacyAccessors: true,
      proxyMaxDepth: 20,
      throwOnBlocked: false,
    },
  },
};

/**
 * Suspicious pattern detector, as a function (`doubleIframe.parentValidation.suspiciousPatterns`).
 *
 * A function cannot be sent into a frame, so the host page calls `detect` itself: for every tool
 * call that passed its other checks, with the tool name, the copy of the arguments the handler
 * would receive, and the earlier calls of the execution that reached a handler. A call it
 * detects is refused (the script's `callTool` rejects), and so is a call for which it throws.
 */
export interface SuspiciousPattern {
  id: string;
  description: string;
  detect: (operationName: string, args: unknown, history: OperationHistory[]) => boolean;
}

/**
 * Serializable suspicious pattern for passing to iframe
 */
export interface SerializableSuspiciousPattern {
  id: string;
  description: string;
  detectBody: string;
}

/**
 * Operation history entry for pattern detection
 */
export interface OperationHistory {
  operationName: string;
  timestamp: number;
  argKeys: string[];
}

/**
 * Parent validation configuration
 */
export interface ParentValidationConfig {
  validateOperationNames: boolean;
  allowedOperationPattern?: RegExp;
  blockedOperationPatterns?: RegExp[];
  maxOperationsPerSecond: number;
  blockSuspiciousSequences: boolean;
  rapidEnumerationThreshold: number;
  rapidEnumerationOverrides: Record<string, number>;
  suspiciousPatterns: SuspiciousPattern[];
}

/**
 * Double iframe configuration
 */
export interface DoubleIframeConfig {
  /** Has no effect: the two frames are how the package runs a script, and are always used. */
  enabled: boolean;
  /** Milliseconds the host page adds to `timeout` for its own hard stop. A finite number, 0 or more. */
  parentTimeoutBuffer: number;
  parentValidation: ParentValidationConfig;
}

/**
 * Options for creating a BrowserEnclave instance
 */
export interface BrowserEnclaveOptions {
  /**
   * Security level preset
   * @default 'STANDARD'
   */
  securityLevel?: SecurityLevel;

  /**
   * AST validation preset
   * @default 'agentscript'
   */
  preset?: AstPreset;

  /**
   * The pre-scanner (layer 0): what is checked in the text of a script before anything parses
   * it (its size, its lines, how deep it nests, its regular-expression and string literals,
   * Unicode that hides code). It runs with the pre-scanner preset named like `preset`, so by
   * default with `agentscript`: scripts of up to 100 KB in at most 1,000 lines of at most 2,000
   * characters, string literals of up to 10 KB, no regular-expression literal, no bidirectional
   * or invisible control character. `preset` picks another pre-scanner preset and `config`
   * changes single limits (see `PreScannerConfig` of `@enclave-vm/ast`). With `validate: false`
   * the pre-scanner does not run.
   */
  preScan?: {
    preset?: PreScannerPresetLevel;
    config?: PartialPreScannerConfig;
  };

  /**
   * Maximum execution time in milliseconds, with the same rules as @enclave-vm/core: time spent
   * waiting for `toolHandler` does not count toward the hard stop, so a tool call in progress is
   * not cut off at the deadline; once `timeout` has passed since the start, the script's next
   * tool call fails with "Execution aborted". How long a call in progress may still take is
   * `toolCallGraceMs`.
   *
   * A finite number of milliseconds, at most 2,147,483,647 (the longest delay a timer takes).
   * This and every other numeric limit must be a number: the constructor throws a `TypeError`
   * for text, `NaN`, `Infinity` or a negative value.
   *
   * The timeout is kept by timers, and a timer cannot fire while a script holds the thread it
   * is on. A script that never yields is ended at the timeout only in a browser that runs the
   * sandbox frames in another process than the page; elsewhere it ends when it finishes.
   */
  timeout?: number;

  /**
   * How long a tool call that is still in progress when `timeout` has passed may take to deliver,
   * in milliseconds, with the same meaning as in @enclave-vm/core. When that time is over as
   * well, `run()` returns the timeout error; the handler's promise is left to settle and what it
   * returns is dropped. `0` ends the run at the deadline; `Infinity` waits for the handler
   * however long it takes, so a handler that never settles keeps `run()` waiting.
   * @default the value of `timeout`. `run()` then returns within about three times `timeout`
   *   plus `doubleIframe.parentTimeoutBuffer`: tool calls may be in progress for `timeout`, the
   *   buffer and the grace, and the script's own running time is bounded by `timeout` on top.
   */
  toolCallGraceMs?: number;

  /**
   * Maximum number of tool calls allowed
   */
  maxToolCalls?: number;

  /**
   * Maximum number of loop iterations (per loop)
   */
  maxIterations?: number;

  /**
   * Limit in bytes on what the tracked operations allocate over a run: `String.prototype.repeat`,
   * `padStart`, `padEnd`, `Array.prototype.join` and `fill`. Other allocations (concatenation,
   * spreads, literals) are not counted: it stops the one-call memory bombs, it is not a memory
   * budget. `0` turns the tracking off.
   */
  memoryLimit?: number;

  /**
   * Custom globals to inject into the sandbox, copied in as JSON data: plain objects and class
   * instances (own enumerable properties), arrays, strings, numbers, booleans, null, and Dates (as
   * ISO strings).
   *
   * The constructor throws, naming the global and the path, for anything else: a function or
   * symbol at any depth (also one hidden behind `toJSON()`), a BigInt, a circular structure, a
   * value JSON would turn into `{}` (Map, Set, RegExp, ...), or an `undefined` global. Expose host
   * capabilities as tools.
   */
  globals?: Record<string, unknown>;

  /**
   * Tool call handler
   */
  toolHandler?: ToolHandler;

  /**
   * Whether to validate code before execution
   * @default true
   */
  validate?: boolean;

  /**
   * Whether to transform code before execution
   * @default true
   */
  transform?: boolean;

  /**
   * Has no effect in the browser: functions cannot cross the iframe boundary, so a function in
   * `globals` makes the constructor throw whatever this says. Expose host capabilities as tools
   * (`toolHandler` with `callTool()` or `toolNamespaces`), which go through the outer iframe's checks.
   */
  allowFunctionsInGlobals?: boolean;

  /**
   * Tool namespaces: expose tools to the script as namespaced functions.
   *
   * With `{ mail: ['list', 'send'] }`, `await mail.list(args, options)` inside the sandbox is exactly
   * `await callTool('mail.list', args, options)`: counted toward `maxToolCalls`, rate-limited and
   * pattern-checked by the outer iframe, and routed to the `toolHandler`. A method can name its
   * tool explicitly: `{ users: { list: 'users:list' } }`. `args` defaults to `{}`.
   *
   * Each namespace is a frozen, null-prototype object created inside the sandbox. The constructor
   * throws a `TypeError` for unsafe or unusable names (same rules as @enclave-vm/core). Requires
   * the 'agentscript' preset.
   */
  toolNamespaces?: ToolNamespaces;

  /**
   * Whether to sanitize stack traces in the errors `run()` returns (paths, URLs and file
   * locations are redacted and stack frames become `at [REDACTED]`).
   *
   * @default Determined by securityLevel (true for STRICT/SECURE)
   */
  sanitizeStackTraces?: boolean;

  /**
   * Maximum nesting depth of the value a script returns; a deeper value fails the run.
   *
   * @default Determined by securityLevel
   */
  maxSanitizeDepth?: number;

  /**
   * Maximum number of properties (object keys, array elements, Map and Set entries, counted over
   * the whole value) a script may return; a larger value fails the run.
   *
   * @default Determined by securityLevel
   */
  maxSanitizeProperties?: number;

  /**
   * Secure proxy configuration override. A member that is undefined keeps the value of the level.
   */
  secureProxyConfig?: Partial<SecureProxyLevelConfig>;

  /**
   * Double iframe configuration. A member that is undefined keeps its default; a member of
   * `parentValidation` that cannot be applied (a pattern given as text, a threshold below 1) is refused
   * by the constructor.
   */
  doubleIframe?: Partial<DoubleIframeConfig>;

  /**
   * Custom serializable suspicious patterns for the outer iframe validation layer.
   * These are string-based (SerializableSuspiciousPattern[]) and are injected directly
   * into the outer iframe script, where they run next to the built-in ones. For function-based
   * patterns (SuspiciousPattern[]), use doubleIframe.parentValidation.suspiciousPatterns: the
   * host page evaluates those. The constructor refuses an entry without a `detectBody`.
   */
  customSerializablePatterns?: SerializableSuspiciousPattern[];

  /**
   * Maximum console output bytes, counted in UTF-8
   */
  maxConsoleOutputBytes?: number;

  /**
   * Maximum console calls
   */
  maxConsoleCalls?: number;
}

/**
 * Serialized config sent to iframes (no functions)
 */
export interface SerializedIframeConfig {
  timeout: number;
  maxIterations: number;
  maxToolCalls: number;
  maxConsoleOutputBytes: number;
  maxConsoleCalls: number;
  sanitizeStackTraces: boolean;
  maxSanitizeDepth: number;
  maxSanitizeProperties: number;
  securityLevel: SecurityLevel;
  memoryLimit: number;
  blockedProperties: string[];
  throwOnBlocked: boolean;
  allowComposites: boolean;
  globals?: Record<string, unknown>;
  /** Validated tool namespaces to bind in the inner iframe */
  toolNamespaces?: NormalizedToolNamespace[];
  /**
   * Make regular expressions unusable in the realm the script runs in. Set when the script was
   * validated as AgentScript, which has none.
   */
  blockRegExp?: boolean;
}

/**
 * Default double iframe configuration
 */
export const DEFAULT_DOUBLE_IFRAME_CONFIG: DoubleIframeConfig = {
  enabled: true,
  parentTimeoutBuffer: 1000,
  parentValidation: {
    validateOperationNames: true,
    maxOperationsPerSecond: 100,
    blockSuspiciousSequences: true,
    rapidEnumerationThreshold: 30,
    rapidEnumerationOverrides: {},
    suspiciousPatterns: [],
  },
};
