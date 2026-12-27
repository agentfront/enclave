/**
 * Safe Runtime Wrappers
 *
 * These functions are injected into the AgentScript sandbox to provide
 * safe implementations of tool calls, loops, and other operations.
 *
 * @packageDocumentation
 */

import type { CallToolOptions, ExecutionContext, SecureProxyLevelConfig } from './types';
import type { GlobalFunctionCallGate } from './global-function-gate';
import { sanitizeValue } from './value-sanitizer';
import { JsonTooLargeError, JsonTraversalLimitError, stringifyWithin, utf8Length } from './bounded-json';
import { createSafeError, createSafeTypeError, thrownMember } from './safe-error';
import { isCallRefused } from './refused-call';
import { heldByScript } from './sandbox-rejections';
import { ReferenceSidecar } from './sidecar/reference-sidecar';
import { ReferenceResolver, ResolutionLimitError } from './sidecar/reference-resolver';
import { ReferenceConfig, isReferenceId } from './sidecar/reference-config';
import { createSecureProxy, markCopiesArguments, wrapGlobalsWithSecureProxy, SecureProxyOptions } from './secure-proxy';
import { MemoryTracker } from './memory-tracker';
import { createTrackedString, createTrackedArray } from './memory-proxy';
import { refuseWhenOver } from './execution-deadline';

/**
 * Options for safe runtime creation
 */
export interface SafeRuntimeOptions {
  /**
   * Reference sidecar for pass-by-reference support
   * If not provided, reference resolution is disabled
   */
  sidecar?: ReferenceSidecar;

  /**
   * Reference configuration for resolver
   * Required when sidecar is provided
   */
  referenceConfig?: ReferenceConfig;

  /**
   * Secure proxy configuration from security level
   * Controls which properties are blocked by the proxy
   */
  secureProxyConfig?: SecureProxyLevelConfig;

  /**
   * Memory tracker for allocation monitoring
   * If provided, String/Array constructors are wrapped to track allocations
   * and enforce memory limits
   */
  memoryTracker?: MemoryTracker;

  /**
   * Gate for calls into host functions passed in `globals` (see `createGlobalFunctionGate`).
   * When provided, the custom globals are wrapped so every call into one of their functions goes
   * through it.
   */
  globalFunctionGate?: GlobalFunctionCallGate;

  /**
   * Passed to the secure proxies this runtime creates (see `SecureProxyOptions.exposeToSandbox`).
   */
  exposeToSandbox?: (value: unknown) => unknown;
  /** Passed to the secure proxies this runtime creates (see `SecureProxyOptions.ownedBySandbox`). */
  ownedBySandbox?: (value: object) => boolean;
  /** Passed to the secure proxies this runtime creates (see `SecureProxyOptions.heldBySandbox`). */
  heldBySandbox?: (value: object) => boolean;

  /**
   * Whether the result includes the host's standard library (`Math`, `JSON`, `Array`, `Object`,
   * `String`, `Number`, `Date`) behind secure proxies, the custom globals and the loop,
   * concatenation and `parallel` helpers. Default: true.
   *
   * The VM adapter passes `false`: a sandbox realm has intrinsics of its own, and handing it the
   * HOST's makes every one of them reachable from a script (a write through the proxy changed the
   * host's `Math`). With `false` the result holds `__safe_callTool` and the value globals only.
   */
  hostObjects?: boolean;

  /** The deadline check of the script's realm (see `RealmDeadlineChecks.builtIn`), made while a tool call is prepared */
  checkDeadline?: (isLong?: boolean) => void;

  /** Settles a promise that the script waits for, and has the script go on (see `ScriptJobs.settle` in ./script-jobs) */
  settleForScript?: (settle: () => void) => void;
}

/**
 * Read a script's `callTool` options. Only `throwOnError: false` changes behavior.
 */
function readThrowOnError(options: unknown): boolean {
  if (options === undefined || options === null) return true;
  if (typeof options !== 'object') {
    throw createSafeTypeError('callTool options must be an object');
  }
  return (options as CallToolOptions).throwOnError !== false;
}

/** A null-prototype result object for `throwOnError: false` (no prototype chain to walk). */
function plainResult(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.assign(Object.create(null) as Record<string, unknown>, fields);
}

/**
 * Create safe runtime context with all __safe_* functions
 *
 * @param context Execution context
 * @param options Optional runtime options (sidecar, referenceConfig)
 * @returns Object containing all safe runtime functions
 */
export function createSafeRuntime(context: ExecutionContext, options?: SafeRuntimeOptions) {
  const { config, stats } = context;
  const sidecar = options?.sidecar;
  const referenceConfig = options?.referenceConfig;
  const secureProxyConfig = options?.secureProxyConfig;
  const memoryTracker = options?.memoryTracker;
  const resolver = sidecar && referenceConfig ? new ReferenceResolver(sidecar, referenceConfig) : undefined;
  const maxPayloadBytes = config.toolBridge?.maxPayloadBytes ?? 5 * 1024 * 1024;
  const checkDeadline = options?.checkDeadline;
  const settleForScript = options?.settleForScript ?? ((settle: () => void) => settle());

  /** An error of the host with a code, reported to the script as a failure of the tool. */
  const codedError = (message: string, code: string): Error => Object.assign(new Error(message), { code });
  const refuseToolResult = (message: string, code: string): never => {
    context.onToolBridgeFailure?.();
    throw codedError(message, code);
  };

  // Build proxy options from config for consistent usage
  const proxyOptions: SecureProxyOptions = {
    ...(secureProxyConfig ? { levelConfig: secureProxyConfig } : {}),
    ...(options?.exposeToSandbox ? { exposeToSandbox: options.exposeToSandbox } : {}),
    ...(options?.ownedBySandbox ? { ownedBySandbox: options.ownedBySandbox } : {}),
    ...(options?.heldBySandbox ? { heldBySandbox: options.heldBySandbox } : {}),
  };

  /**
   * Safe callTool implementation
   * - Tracks tool call count
   * - Enforces max tool call limit
   * - Resolves reference IDs before calling tool
   * - Lifts large results back to sidecar
   * - Delegates to user-provided tool handler
   *
   * The promise is the script's: a failure that nobody awaits stays with the script.
   */
  function __safe_callTool(
    toolName: string,
    args: Record<string, unknown>,
    options?: CallToolOptions,
  ): Promise<unknown> {
    // (Thrown, not a rejected promise: that would not end the built-in this is called from)
    checkDeadline?.(true);
    const result = callToolForScript(toolName, args, options);
    return heldByScript(
      new Promise((resolve, reject) => {
        result.then(
          (value) => settleForScript(() => resolve(value)),
          (reason: unknown) => settleForScript(() => reject(reason)),
        );
      }),
    );
  }

  async function callToolForScript(
    toolName: string,
    args: Record<string, unknown>,
    options?: CallToolOptions,
  ): Promise<unknown> {
    // Check if aborted
    // SECURITY: Use createSafeError to prevent prototype chain escape attacks
    refuseWhenOver(context);

    // Count the call before anything is done with it: one that is refused below counts as well
    stats.toolCallCount++;

    // Check tool call limit
    if (stats.toolCallCount > config.maxToolCalls) {
      context.onRefusedCall?.({ code: 'MAX_TOOL_CALLS_EXCEEDED' });
      throw createSafeError(
        `Maximum tool call limit exceeded (${config.maxToolCalls}). ` + `This limit prevents runaway script execution.`,
      );
    }

    const throwOnError = readThrowOnError(options);

    // Validate inputs
    if (typeof toolName !== 'string' || !toolName) {
      throw createSafeTypeError('Tool name must be a non-empty string');
    }

    if (typeof args !== 'object' || args === null || Array.isArray(args)) {
      throw createSafeTypeError('Tool arguments must be an object');
    }

    // Check for tool handler
    if (!context.toolHandler) {
      throw createSafeError('No tool handler configured. Cannot execute tool calls.');
    }

    // The request is held to toolBridge.maxPayloadBytes, as through the string bridge: measured
    // as the JSON request it would be, and written within the limit.
    let requestJson: string | undefined;
    try {
      requestJson = stringifyWithin({ v: 1, tool: toolName, args }, maxPayloadBytes, checkDeadline);
    } catch (error: unknown) {
      // (Throws again where the time is over)
      checkDeadline?.();
      if (error instanceof JsonTooLargeError) {
        throw createSafeError(`Tool request exceeds maximum size (${maxPayloadBytes} bytes)`, 'RangeError');
      }
      if (error instanceof JsonTraversalLimitError) {
        throw createSafeError('Tool request exceeds traversal limit', 'RangeError');
      }
      throw createSafeTypeError('Tool arguments must be JSON-serializable');
    }
    if (requestJson !== undefined && utf8Length(requestJson) > maxPayloadBytes) {
      throw createSafeError(`Tool request exceeds maximum size (${maxPayloadBytes} bytes)`, 'RangeError');
    }

    // The handler gets the arguments as the direct bridge of the double VM delivers them: data of the host
    // that is read from that request, within the limits of the request. The objects and functions of the
    // script stay with the script.
    const copy: unknown = requestJson && (JSON.parse(requestJson) as { args?: unknown }).args;
    if (typeof copy !== 'object' || copy === null || Array.isArray(copy)) {
      throw createSafeTypeError('Tool arguments must be an object');
    }

    // Resolve references if sidecar is available
    let resolvedArgs = copy as Record<string, unknown>;
    if (resolver && resolver.containsReferences(resolvedArgs)) {
      // Predictive check - fail fast before allocation
      if (resolver.wouldExceedLimit(resolvedArgs)) {
        throw createSafeError(
          `Tool arguments would exceed maximum resolved size when references are expanded. ` +
            `Reduce the amount of data being passed to the tool.`,
        );
      }

      try {
        resolvedArgs = resolver.resolve(resolvedArgs) as Record<string, unknown>;
      } catch (error: unknown) {
        if (error instanceof ResolutionLimitError) {
          throw createSafeError(`Failed to resolve references in tool arguments: ${error.message}`);
        }
        // SECURITY: Wrap unknown errors in safe error to prevent prototype chain escape
        const err = error as Error;
        throw createSafeError(`Reference resolution failed: ${err.message || 'Unknown error'}`);
      }
    }

    // (Reading the arguments runs getters of the script)
    refuseWhenOver(context);

    // Execute the tool call
    try {
      const result = await context.toolHandler(toolName, resolvedArgs);

      // Sanitize the return value to prevent:
      // - Function injection
      // - Symbol injection
      // - Prototype pollution (__proto__, constructor)
      // - Deeply nested objects (DoS)
      // - Large object graphs (DoS)
      // The configured limits, as through the string bridge.
      let sanitized: unknown;
      try {
        sanitized = sanitizeValue(result, {
          maxDepth: config.maxSanitizeDepth ?? 20,
          maxProperties: config.maxSanitizeProperties ?? 10000,
          allowDates: true,
          allowErrors: true,
        });
      } catch {
        refuseToolResult('Tool returned an unsupported value', 'TOOL_RESULT_NOT_SAFE');
      }

      // Match the string bridge's per-run cap on the sanitized value, before a large string can
      // become a small sidecar reference. The broker uses the failure hook to stop later tools.
      const resultLimit = context.maxToolResultBytes;
      if (resultLimit !== undefined && Number.isFinite(resultLimit) && resultLimit > 0) {
        let tooLarge = false;
        try {
          const resultJson = stringifyWithin(sanitized, resultLimit);
          tooLarge = resultJson !== undefined && utf8Length(resultJson) > resultLimit;
        } catch (error: unknown) {
          if (error instanceof JsonTraversalLimitError) {
            refuseToolResult('Tool result exceeds the traversal limit', 'TOOL_RESULT_TOO_COMPLEX');
          }
          if (!(error instanceof JsonTooLargeError)) throw error;
          tooLarge = true;
        }
        if (tooLarge) {
          refuseToolResult(`Tool result exceeds the limit of ${resultLimit} bytes`, 'TOOL_RESULT_TOO_LARGE');
        }
      }

      // Lift large string results to sidecar if configured. Such a result reaches the script as
      // a reference or not at all (as through the string bridge).
      let value: unknown = sanitized;
      if (sidecar && referenceConfig && typeof sanitized === 'string') {
        const size = Buffer.byteLength(sanitized, 'utf-8');
        if (size >= referenceConfig.extractionThreshold) {
          try {
            value = sidecar.store(sanitized, 'tool-result', { origin: toolName });
          } catch {
            refuseToolResult('Tool result could not be stored in the reference sidecar', 'TOOL_RESULT_NOT_STORED');
          }
        }
      }

      // The response is held to toolBridge.maxPayloadBytes, as through the string bridge, and
      // measured within it: a value referenced many times is not written out in full first
      let responseJson: string | undefined;
      try {
        responseJson = value === undefined ? undefined : stringifyWithin(value, maxPayloadBytes);
      } catch (error: unknown) {
        if (error instanceof JsonTraversalLimitError) {
          refuseToolResult('Tool response exceeds traversal limit', 'TOOL_RESULT_TOO_COMPLEX');
        }
        if (!(error instanceof JsonTooLargeError)) throw error;
        refuseToolResult(
          `Tool response exceeds maximum size (${maxPayloadBytes} bytes)`,
          'TOOL_BRIDGE_RESPONSE_TOO_LARGE',
        );
      }
      if (responseJson !== undefined && utf8Length(responseJson) > maxPayloadBytes) {
        refuseToolResult(
          `Tool response exceeds maximum size (${maxPayloadBytes} bytes)`,
          'TOOL_BRIDGE_RESPONSE_TOO_LARGE',
        );
      }

      return throwOnError ? value : plainResult({ success: true, data: value });
    } catch (error: unknown) {
      if (isCallRefused(error)) throw createSafeError(error.message);
      // SECURITY: Re-throw with safe error to prevent prototype chain escape attacks
      // This is critical - the original error from the tool handler could expose
      // the host Function constructor via error.constructor.constructor
      const message = `Tool call failed: ${toolName} - ${thrownMember(error, 'message') || 'Unknown error'}`;
      const code = thrownMember(error, 'code');
      if (!throwOnError) {
        return plainResult({
          success: false,
          error: plainResult({
            name: 'Error',
            message,
            ...(typeof code === 'string' ? { code } : {}),
            toolName,
          }),
        });
      }
      throw createSafeError(message, 'Error', typeof code === 'string' ? code : undefined);
    }
  }

  /**
   * Safe for-of iterator
   * - Enforces iteration limit per loop
   * - Tracks total iteration count
   */
  function* __safe_forOf<T>(iterable: Iterable<T>): Iterable<T> {
    let iterations = 0;

    for (const item of iterable) {
      // Check if aborted
      // SECURITY: Use createSafeError to prevent prototype chain escape attacks
      refuseWhenOver(context);

      // Increment iteration count
      iterations++;
      stats.iterationCount++;

      // Check iteration limit
      if (iterations > config.maxIterations) {
        throw createSafeError(
          `Maximum iteration limit exceeded (${config.maxIterations}). ` + `This limit prevents infinite loops.`,
        );
      }

      yield item;
    }
  }

  /**
   * Safe for loop wrapper
   * - Enforces iteration limit
   * - Tracks iteration count
   */
  function __safe_for(init: () => void, test: () => boolean, update: () => void, body: () => void): void {
    let iterations = 0;

    // Execute init
    init();

    // Execute loop
    while (test()) {
      // Check if aborted
      // SECURITY: Use createSafeError to prevent prototype chain escape attacks
      refuseWhenOver(context);

      // Increment iteration count
      iterations++;
      stats.iterationCount++;

      // Check iteration limit
      if (iterations > config.maxIterations) {
        throw createSafeError(
          `Maximum iteration limit exceeded (${config.maxIterations}). ` + `This limit prevents infinite loops.`,
        );
      }

      // Execute body
      body();

      // Execute update
      update();
    }
  }

  /**
   * Safe while loop wrapper
   * - Enforces iteration limit
   * - Tracks iteration count
   */
  function __safe_while(test: () => boolean, body: () => void): void {
    let iterations = 0;

    while (test()) {
      // Check if aborted
      // SECURITY: Use createSafeError to prevent prototype chain escape attacks
      refuseWhenOver(context);

      // Increment iteration count
      iterations++;
      stats.iterationCount++;

      // Check iteration limit
      if (iterations > config.maxIterations) {
        throw createSafeError(
          `Maximum iteration limit exceeded (${config.maxIterations}). ` + `This limit prevents infinite loops.`,
        );
      }

      // Execute body
      body();
    }
  }

  /**
   * Safe addition/concatenation operator
   *
   * Replaces the `+` operator to support:
   * 1. Numeric addition when both operands are numbers
   * 2. String concatenation with memory tracking
   * 3. Reference ID handling for sidecar support
   *
   * Follows JavaScript's ToPrimitive algorithm for objects.
   */
  function __safe_concat(left: unknown, right: unknown): unknown {
    // Fast path: both are numbers - do numeric addition
    if (typeof left === 'number' && typeof right === 'number') {
      return left + right;
    }

    // Fast path: both are strings - do string concatenation with memory tracking
    if (typeof left === 'string' && typeof right === 'string') {
      // Store length BEFORE isReferenceId calls (TypeScript type guard causes narrowing issues)
      const rightLen = right.length;

      const leftIsRef = isReferenceId(left);
      const rightIsRef = isReferenceId(right);

      if (!leftIsRef && !rightIsRef) {
        // Both are regular strings - concatenate and track
        if (memoryTracker) {
          const growthBytes = rightLen * 2; // UTF-16
          memoryTracker.track(growthBytes);
        }
        return left + right;
      }

      // References detected
      // SECURITY: Use createSafeError to prevent prototype chain escape attacks
      if (!resolver) {
        throw createSafeError(
          'Cannot concatenate reference IDs: reference system not configured. ' +
            'Pass references directly to callTool arguments instead.',
        );
      }
      return resolver.createComposite([left, right]);
    }

    // For mixed types (one string, one non-string), use native + for ToPrimitive
    // but check for references in string operands first
    if (typeof left === 'string' || typeof right === 'string') {
      // Check if the string operand(s) are references BEFORE coercion
      const leftIsRef = typeof left === 'string' && isReferenceId(left);
      const rightIsRef = typeof right === 'string' && isReferenceId(right);

      if (leftIsRef || rightIsRef) {
        // Reference detected - need special handling
        // SECURITY: Use createSafeError to prevent prototype chain escape attacks
        if (!resolver) {
          throw createSafeError(
            'Cannot concatenate reference IDs: reference system not configured. ' +
              'Pass references directly to callTool arguments instead.',
          );
        }
        // Convert both to strings for composite
        const leftStr = String(left);
        const rightStr = String(right);
        return resolver.createComposite([leftStr, rightStr]);
      }
    }

    // For all other cases (objects, booleans, null, undefined, or strings without refs),
    // use JavaScript's default + behavior which will call ToPrimitive correctly
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = (left as any) + (right as any);

    // Track if result is a string (string concatenation occurred)
    if (typeof result === 'string' && memoryTracker) {
      // Estimate the growth - we track the full result since we don't know original sizes
      memoryTracker.track(result.length * 2); // UTF-16
    }

    return result;
  }

  /**
   * Safe template literal interpolation
   *
   * Handles template literals with expressions like `Hello ${name}!`
   * Detects reference IDs and creates composite handles when allowed.
   *
   * Also tracks memory allocation when memoryTracker is provided.
   *
   * @param quasis - The static string parts
   * @param values - The interpolated values
   */
  function __safe_template(quasis: string[], ...values: unknown[]): unknown {
    // Convert all values to strings
    const stringValues = values.map((v) => String(v));

    // Check if any values are references
    const hasReferences = stringValues.some((v) => isReferenceId(v));

    // If no references, just join normally
    if (!hasReferences) {
      let result = quasis[0];
      for (let i = 0; i < stringValues.length; i++) {
        result += stringValues[i] + quasis[i + 1];
      }

      // Track memory allocation for the resulting string
      if (memoryTracker) {
        const resultBytes = result.length * 2; // UTF-16
        memoryTracker.track(resultBytes);
      }

      return result;
    }

    // References detected - need resolver
    // SECURITY: Use createSafeError to prevent prototype chain escape attacks
    if (!resolver) {
      throw createSafeError(
        'Cannot interpolate reference IDs in template literals: reference system not configured. ' +
          'Pass references directly to callTool arguments instead.',
      );
    }

    // Build parts array for composite
    const parts: string[] = [];
    for (let i = 0; i < quasis.length; i++) {
      if (quasis[i]) {
        parts.push(quasis[i]);
      }
      if (i < stringValues.length) {
        parts.push(stringValues[i]);
      }
    }

    // Use resolver to create composite (will throw if not allowed)
    return resolver.createComposite(parts);
  }

  /**
   * Safe parallel execution wrapper
   *
   * Executes multiple async functions in parallel while:
   * - Respecting the shared tool call limit (all parallel calls share the limit)
   * - Enforcing a maximum concurrency limit to prevent resource exhaustion
   * - Handling timeouts and cancellation properly
   *
   * @param fns - Array of async functions to execute in parallel
   * @param options - Optional configuration { maxConcurrency?: number }
   * @returns Array of results in the same order as inputs
   *
   * The promise is the script's, like that of a tool call.
   */
  function __safe_parallel<T>(fns: Array<() => Promise<T>>, options?: { maxConcurrency?: number }): Promise<T[]> {
    return heldByScript(runParallelForScript(fns, options));
  }

  async function runParallelForScript<T>(
    fns: Array<() => Promise<T>>,
    options?: { maxConcurrency?: number },
  ): Promise<T[]> {
    // Check if aborted
    // SECURITY: Use createSafeError to prevent prototype chain escape attacks
    refuseWhenOver(context);

    // Validate inputs
    if (!Array.isArray(fns)) {
      throw createSafeTypeError('__safe_parallel requires an array of functions');
    }

    if (fns.length === 0) {
      return [];
    }

    // Enforce maximum array size to prevent DoS
    const MAX_PARALLEL_ITEMS = 100;
    if (fns.length > MAX_PARALLEL_ITEMS) {
      throw createSafeError(
        `Cannot execute more than ${MAX_PARALLEL_ITEMS} operations in parallel. ` + `Split into smaller batches.`,
      );
    }

    // Validate all items are functions
    for (let i = 0; i < fns.length; i++) {
      if (typeof fns[i] !== 'function') {
        throw createSafeTypeError(`Item at index ${i} is not a function`);
      }
    }

    // Get concurrency limit (default: 10, max: 20)
    const MAX_CONCURRENCY = 20;
    const concurrency = Math.min(Math.max(1, options?.maxConcurrency ?? 10), MAX_CONCURRENCY);

    // Track results in original order
    const results: T[] = new Array(fns.length);
    const errors: Array<{ index: number; error: Error }> = [];

    // Process in batches with concurrency limit
    let currentIndex = 0;

    async function runNext(): Promise<void> {
      while (currentIndex < fns.length) {
        // Check if aborted before starting new work
        refuseWhenOver(context);

        const index = currentIndex++;
        const fn = fns[index];

        try {
          const result = await fn();
          results[index] = result;
        } catch (error) {
          // SECURITY: Wrap caught errors in safe error to prevent prototype chain escape
          const errMsg =
            error && typeof error === 'object'
              ? typeof (error as { message?: unknown }).message === 'string'
                ? (error as { message: string }).message
                : Object.prototype.toString.call(error)
              : String(error);
          errors.push({
            index,
            error: createSafeError(errMsg) as Error,
          });
        }
      }
    }

    // Start workers up to concurrency limit
    const workers = Array.from({ length: Math.min(concurrency, fns.length) }, () => runNext());

    // Wait for all workers to complete
    await Promise.all(workers);

    // If any errors occurred, throw an aggregate error
    // SECURITY: Use createSafeError to prevent prototype chain escape attacks
    if (errors.length > 0) {
      const errorMessages = errors.map((e) => `[${e.index}]: ${e.error.message}`).join('\n');
      throw createSafeError(`${errors.length} of ${fns.length} parallel operations failed:\n${errorMessages}`);
    }

    return results;
  }

  /**
   * Safe do-while loop wrapper
   * - Enforces iteration limit
   * - Tracks iteration count
   */
  function __safe_doWhile(body: () => void, test: () => boolean): void {
    let iterations = 0;

    do {
      // Check if aborted
      // SECURITY: Use createSafeError to prevent prototype chain escape attacks
      refuseWhenOver(context);

      // Increment iteration count
      iterations++;
      stats.iterationCount++;

      // Check iteration limit
      if (iterations > config.maxIterations) {
        throw createSafeError(
          `Maximum iteration limit exceeded (${config.maxIterations}). ` + `This limit prevents infinite loops.`,
        );
      }

      // Execute body
      body();
    } while (test());
  }

  // Wrap the tool-call function with a secure proxy
  // This prevents attacks like: callTool['const'+'ructor']
  const safeCallToolProxy = createSecureProxy(markCopiesArguments(__safe_callTool), proxyOptions);

  if (options?.hostObjects === false) {
    // (Typed as never so that the declared result stays the full runtime below: callers that ask
    // for this know which members they get.)
    return {
      __safe_callTool: safeCallToolProxy,
      __maxIterations: config.maxIterations,
      NaN: NaN,
      Infinity: Infinity,
      undefined: undefined,
    } as never;
  }

  // Prepare custom globals with __safe_ prefix
  // Wrap all custom globals with secure proxies to block constructor access
  const customGlobalsWithPrefix: Record<string, unknown> = {};
  if (config.globals) {
    const customGlobalProxyOptions: SecureProxyOptions = options?.globalFunctionGate
      ? { ...proxyOptions, callGate: options.globalFunctionGate }
      : proxyOptions;
    const wrappedCustomGlobals = wrapGlobalsWithSecureProxy(config.globals, customGlobalProxyOptions);
    for (const [key, value] of Object.entries(wrappedCustomGlobals)) {
      customGlobalsWithPrefix[`__safe_${key}`] = value;
    }
  }

  // Create secure proxies for standard library objects
  // This blocks access to dangerous properties like 'constructor', '__proto__'
  // even when accessed via computed property names like obj['const'+'ructor']
  //
  // When memory tracking is enabled, use tracked versions of String/Array
  // that monitor allocations and enforce memory limits
  const StringConstructor = memoryTracker ? createTrackedString(memoryTracker) : String;
  const ArrayConstructor = memoryTracker ? createTrackedArray(memoryTracker) : Array;

  const secureStdLib = wrapGlobalsWithSecureProxy(
    {
      Math,
      JSON,
      Array: ArrayConstructor,
      Object,
      String: StringConstructor,
      Number,
      Date,
    },
    proxyOptions,
  );

  // Wrap the other safe runtime functions with secure proxies as well
  const safeForOfProxy = createSecureProxy(__safe_forOf, proxyOptions);
  const safeForProxy = createSecureProxy(__safe_for, proxyOptions);
  const safeWhileProxy = createSecureProxy(__safe_while, proxyOptions);
  const safeDoWhileProxy = createSecureProxy(__safe_doWhile, proxyOptions);
  const safeConcatProxy = createSecureProxy(__safe_concat, proxyOptions);
  const safeTemplateProxy = createSecureProxy(__safe_template, proxyOptions);
  const safeParallelProxy = createSecureProxy(__safe_parallel, proxyOptions);

  // Return safe runtime object with all values protected by secure proxies
  return {
    // Safe runtime functions (proxied to block constructor access)
    __safe_callTool: safeCallToolProxy,
    __safe_forOf: safeForOfProxy,
    __safe_for: safeForProxy,
    __safe_while: safeWhileProxy,
    __safe_doWhile: safeDoWhileProxy,
    __safe_concat: safeConcatProxy,
    __safe_template: safeTemplateProxy,
    __safe_parallel: safeParallelProxy,

    // Iteration limit for loop transformation (used by injected counter checks)
    __maxIterations: config.maxIterations,

    // Whitelisted safe globals (proxied to block constructor access)
    ...secureStdLib,

    // Primitives don't need proxying
    NaN: NaN,
    Infinity: Infinity,
    undefined: undefined,
    isNaN: isNaN,
    isFinite: isFinite,
    parseInt: parseInt,
    parseFloat: parseFloat,

    // Custom globals (with __safe_ prefix, already proxied)
    ...customGlobalsWithPrefix,
  };
}

/**
 * Serialize safe runtime code as a string for injection
 * This is used by sandbox adapters that need to inject the runtime as code
 *
 * The adapter provides `__internal_callTool(toolName, args, options)`; `options` is the script's
 * third `callTool` argument, so the adapter implements `{ throwOnError: false }` (a failure of the
 * tool resolves to `{ success: false, error }`, a success to `{ success: true, data }`).
 *
 * @returns JavaScript code string containing the safe runtime
 */
export function serializeSafeRuntime(): string {
  return `
    // Safe callTool implementation. The options ({ throwOnError: false }) are passed on:
    // only the adapter's __internal_callTool can tell a failure of the tool from a refusal.
    async function __safe_callTool(toolName, args, options) {
      if (typeof toolName !== 'string' || !toolName) {
        throw new TypeError('Tool name must be a non-empty string');
      }
      if (typeof args !== 'object' || args === null || Array.isArray(args)) {
        throw new TypeError('Tool arguments must be an object');
      }
      if (options !== undefined && options !== null && typeof options !== 'object') {
        throw new TypeError('callTool options must be an object');
      }

      // This will be replaced by the sandbox adapter with actual implementation
      if (typeof __internal_callTool === 'function') {
        return await __internal_callTool(toolName, args, options);
      }
      throw new Error('Tool handler not available');
    }

    // Safe for-of iterator
    function* __safe_forOf(iterable) {
      let iterations = 0;
      const maxIterations = __internal_maxIterations || 10000;

      for (const item of iterable) {
        iterations++;
        if (iterations > maxIterations) {
          throw new Error('Maximum iteration limit exceeded (' + maxIterations + ')');
        }
        yield item;
      }
    }

    // Safe for loop
    function __safe_for(init, test, update, body) {
      let iterations = 0;
      const maxIterations = __internal_maxIterations || 10000;

      init();
      while (test()) {
        iterations++;
        if (iterations > maxIterations) {
          throw new Error('Maximum iteration limit exceeded (' + maxIterations + ')');
        }
        body();
        update();
      }
    }

    // Safe while loop
    function __safe_while(test, body) {
      let iterations = 0;
      const maxIterations = __internal_maxIterations || 10000;

      while (test()) {
        iterations++;
        if (iterations > maxIterations) {
          throw new Error('Maximum iteration limit exceeded (' + maxIterations + ')');
        }
        body();
      }
    }

    // Safe string concatenation
    // Detects reference IDs and throws or creates composite handles
    function __safe_concat(left, right) {
      const leftStr = String(left);
      const rightStr = String(right);

      // Reference detection pattern: __REF_[uuid]__
      const refPattern = /^__REF_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}__$/i;
      const leftIsRef = refPattern.test(leftStr);
      const rightIsRef = refPattern.test(rightStr);

      if (!leftIsRef && !rightIsRef) {
        return leftStr + rightStr;
      }

      // References detected - use internal handler if available
      if (typeof __internal_handleConcat === 'function') {
        return __internal_handleConcat(leftStr, rightStr);
      }

      throw new Error('Cannot concatenate reference IDs: reference system not configured.');
    }

    // Safe template literal interpolation
    function __safe_template(quasis, ...values) {
      const stringValues = values.map(v => String(v));
      const refPattern = /^__REF_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}__$/i;
      const hasReferences = stringValues.some(v => refPattern.test(v));

      if (!hasReferences) {
        let result = quasis[0];
        for (let i = 0; i < stringValues.length; i++) {
          result += stringValues[i] + quasis[i + 1];
        }
        return result;
      }

      // References detected - use internal handler if available
      if (typeof __internal_handleTemplate === 'function') {
        return __internal_handleTemplate(quasis, stringValues);
      }

      throw new Error('Cannot interpolate reference IDs in template literals: reference system not configured.');
    }

    // Safe parallel execution
    async function __safe_parallel(fns, options) {
      if (!Array.isArray(fns)) {
        throw new TypeError('__safe_parallel requires an array of functions');
      }

      if (fns.length === 0) {
        return [];
      }

      const MAX_PARALLEL_ITEMS = 100;
      if (fns.length > MAX_PARALLEL_ITEMS) {
        throw new Error('Cannot execute more than ' + MAX_PARALLEL_ITEMS + ' operations in parallel.');
      }

      for (let i = 0; i < fns.length; i++) {
        if (typeof fns[i] !== 'function') {
          throw new TypeError('Item at index ' + i + ' is not a function');
        }
      }

      const MAX_CONCURRENCY = 20;
      const concurrency = Math.min(Math.max(1, (options && options.maxConcurrency) || 10), MAX_CONCURRENCY);

      const results = new Array(fns.length);
      const errors = [];
      let currentIndex = 0;

      async function runNext() {
        while (currentIndex < fns.length) {
          const index = currentIndex++;
          try {
            results[index] = await fns[index]();
          } catch (error) {
            errors.push({ index: index, error: error });
          }
        }
      }

      const workers = [];
      for (let i = 0; i < Math.min(concurrency, fns.length); i++) {
        workers.push(runNext());
      }

      await Promise.all(workers);

      if (errors.length > 0) {
        const msgs = errors.map(function(e) { return '[' + e.index + ']: ' + (e.error && e.error.message || e.error); }).join('\\n');
        throw new Error(errors.length + ' of ' + fns.length + ' parallel operations failed:\\n' + msgs);
      }

      return results;
    }

    // Whitelisted globals (already available)
    // Math, JSON, Array, Object, String, Number, Date, etc.
  `.trim();
}
