/**
 * Double VM Wrapper
 *
 * Wraps a base sandbox adapter with a double VM layer for enhanced security.
 * User code runs in an Inner VM which is isolated inside a Parent VM,
 * providing defense-in-depth against VM escape attacks.
 *
 * @packageDocumentation
 */

import * as vm from 'vm';
import { types as utilTypes } from 'util';
import type { SandboxAdapter, ExecutionContext, ExecutionResult, SecurityLevel } from '../types';
import { sanitizeValue, checkSerializedSize } from '../value-sanitizer';
import { JsonTooLargeError, JsonTraversalLimitError, stringifyWithin, utf8Length } from '../bounded-json';
import { getBlockedPropertiesForLevel, buildBlockedPropertiesFromConfig } from '../secure-proxy';
import { createSafeError, thrownMember } from '../safe-error';
import { ReferenceResolver } from '../sidecar/reference-resolver';
import {
  MemoryTracker,
  MemoryLimitError,
  chargeAfterRead,
  chargeAtEnd,
  connectRealmAccounting,
  describeFailure,
  memoryLimitFailure,
} from '../memory-tracker';
import { createHostToolBridge } from '../tool-bridge';
import { sanitizeStackTrace } from '../stack-trace';
import { createConsoleSink } from '../console-handler';
import { hasHostStackReserve } from '../stack-reserve';
import { assertPolicyListOptions } from '../enclave-options';
import { compileSandboxScript, SandboxScript } from '../sandbox-script';
import { prepareRealmChecks } from '../realm-checked-built-ins';
import { createScriptJobs, type ScriptJobs } from '../script-jobs';
import { chainedByScript, guardSandboxRejections, readByScript } from '../sandbox-rejections';
import { ReadOfResult, THROWN_WITHOUT_MESSAGE } from '../thrown-value';
import {
  createHostGlobalFunctionInvoker,
  hasEngineStack,
  hostFunctionText,
  isBuiltinMethod,
  isFunctionTextMethod,
  growingBuiltinMethod,
  isMutatingBuiltinMethod,
  isRegExpMatchMethod,
  isSourceCompiler,
  resolveMaxGlobalFunctionCalls,
  sizeOfBuiltinResult,
} from '../global-function-gate';
import type { DoubleVmConfig, SerializableParentValidationConfig, SerializableSuspiciousPattern } from './types';
import { generateParentVmBootstrap } from './parent-vm-bootstrap';
import { serializePatterns, DEFAULT_SUSPICIOUS_PATTERNS } from './suspicious-patterns';
import { isCallRefused, refusedCallOf } from '../refused-call';
import { refuseWhenOver } from '../execution-deadline';

/**
 * The errors the direct tool path raises itself for a result it refuses, with the code a script
 * gets for each (`callTool(..., { throwOnError: false })`), as through the string bridge.
 */
const resultRefusals = new WeakMap<object, string>();
function resultRefusal(
  message: string,
  code:
    | 'TOOL_RESULT_NOT_STORED'
    | 'TOOL_BRIDGE_RESPONSE_TOO_LARGE'
    | 'TOOL_RESULT_TOO_LARGE'
    | 'TOOL_RESULT_TOO_COMPLEX',
): Error {
  const error = new Error(message);
  resultRefusals.set(error, code);
  return error;
}

/**
 * Double VM Wrapper
 *
 * Creates a nested VM structure:
 * - Parent VM: Security barrier with enhanced validation
 * - Inner VM: Where user code actually executes
 */
export class DoubleVmWrapper implements SandboxAdapter {
  private parentContext?: vm.Context;

  /**
   * @param config Double VM configuration
   * @param securityLevel Security level of the enclave
   * @param serializedCustomPatterns The custom suspicious patterns of `config`, already
   *   serialized. A worker receives them in this form (a detector is a function, and functions
   *   do not cross a thread boundary); when given, `config.parentValidation.suspiciousPatterns`
   *   is not read.
   */
  constructor(
    private readonly config: DoubleVmConfig,
    private readonly securityLevel: SecurityLevel,
    private readonly serializedCustomPatterns?: readonly SerializableSuspiciousPattern[],
  ) {
    assertPolicyListOptions(config.parentValidation);
  }

  /**
   * Execute code in the double VM structure
   */
  async execute<T = unknown>(code: string, executionContext: ExecutionContext): Promise<ExecutionResult<T>> {
    const { stats, config } = executionContext;
    const startTime = Date.now();
    const isStrictOrSecure = this.securityLevel === 'STRICT' || this.securityLevel === 'SECURE';
    const policyViolation: { type?: string } = {};
    // The inner realm's accounting: charged once the script is over (see chargeAtEnd)
    let realmAccounting: unknown;
    const jobs = createScriptJobs(config.timeout, executionContext);

    // A promise rejection the script leaves unhandled must not end the host process
    guardSandboxRejections();

    // Create memory tracker if memory limit is configured
    const memoryTracker =
      config.memoryLimit && config.memoryLimit > 0
        ? new MemoryTracker({
            memoryLimit: config.memoryLimit,
            trackStrings: true,
            trackArrays: true,
            trackObjects: false,
          })
        : undefined;

    // Start tracking before execution
    memoryTracker?.start();
    if (memoryTracker) executionContext.askMemory = () => memoryTracker.askHandedOver();

    try {
      // Create parent VM context with memory tracker
      const parentContext = this.createParentContext(
        executionContext,
        memoryTracker,
        (type: string) => {
          if (!policyViolation.type) policyViolation.type = String(type);
        },
        (accounting: unknown, payNoted: () => void) => {
          realmAccounting = accounting;
          connectRealmAccounting(memoryTracker, accounting, payNoted);
        },
        jobs,
      );
      this.parentContext = parentContext;

      // Generate the parent VM bootstrap script
      const parentScript = this.buildParentScript(code, executionContext);

      // Compile and execute in parent VM. (Compiled so that no compiled code is shared with an
      // earlier execution on engines where that can crash the process: see ../sandbox-script.)
      const script = compileSandboxScript(parentScript, {
        filename: 'parent-vm.js',
      });

      const start = (): Promise<{ readonly value: unknown }> => {
        // Parent VM timeout = inner VM timeout + buffer
        const innerTimeout = jobs.startTimeout();
        return script.runInContext(parentContext, {
          timeout: innerTimeout === undefined ? undefined : innerTimeout + this.config.parentTimeoutBuffer,
          breakOnSigint: true,
        }) as Promise<{ readonly value: unknown }>;
      };

      // Wait for result. (A refusal of the second total ends the run where it happens: nothing of the host starts after it)
      const { value } = await (memoryTracker
        ? memoryTracker.untilHandedOver(start, () => {
            executionContext.aborted = true;
          })
        : start());
      const endRefusal = chargeAtEnd(memoryTracker, realmAccounting);
      // Reading the result runs the script's getters: a refusal during that read fails the run
      const refusalsBeforeRead = memoryTracker?.getRefusalCount() ?? 0;
      const read = new ReadOfResult((config.memoryLimit ?? 0) > 0);

      // Update stats
      stats.duration = Date.now() - startTime;
      stats.endTime = Date.now();

      // Report memory usage if tracking was enabled
      if (memoryTracker) {
        const memSnapshot = memoryTracker.getSnapshot();
        stats.memoryUsage = memSnapshot.peakTrackedBytes;
      }

      // A refusal by the end-of-run charge reaches no script: the run fails as with an uncaught one
      if (endRefusal !== undefined) {
        return {
          success: false,
          error: memoryLimitFailure(endRefusal),
          stats,
        };
      }

      // STRICT/SECURE: Fail closed on recorded policy violations even if user code caught them.
      if (isStrictOrSecure && policyViolation.type) {
        return {
          success: false,
          error: {
            name: 'SecurityViolationError',
            message: 'Blocked operation: security policy violation',
            code: 'SECURITY_VIOLATION',
            data: { type: policyViolation.type },
          },
          stats,
        };
      }

      // SECURITY FIX (Vector 340): Check serialized size of return value BEFORE returning.
      // Attacks can create structures with many references to the same large string that
      // appear small in memory (strings are shared by reference) but explode during
      // JSON serialization when each reference becomes a full copy.
      // Example: 500 refs × 5 copies × 10KB = 25MB serialized from ~20KB in-memory
      if (config.memoryLimit && config.memoryLimit > 0 && value !== undefined) {
        // Use memory limit as serialization limit (or a reasonable cap)
        // This prevents the serialization size from exceeding what we'd allow in memory
        const maxSerializedBytes = Math.min(config.memoryLimit, 50 * 1024 * 1024); // Cap at 50MB
        const sizeCheck = jobs.read(value, () =>
          checkSerializedSize(value, maxSerializedBytes, { mapsAsEntries: true, read: read.member }),
        );

        if (!sizeCheck.ok) {
          // Measuring reads the result too: a getter that was refused then is what the run fails with
          const refusal = chargeAfterRead(memoryTracker, realmAccounting, refusalsBeforeRead);
          if (!refusal) read.throwRefusal();
          return {
            success: false,
            error: refusal
              ? memoryLimitFailure(refusal)
              : {
                  name: 'MemoryLimitError',
                  message: `Return value serialization would exceed memory limit: ${sizeCheck.error}`,
                  code: 'SERIALIZATION_LIMIT_EXCEEDED',
                },
            stats,
          };
        }
      }

      // Sanitize the return value to convert Error objects to { name, message } format
      // This prevents Error objects from serializing to {} and provides useful error info
      const sanitizedValue = jobs.read(value, () =>
        sanitizeValue(value, {
          maxDepth: config.maxSanitizeDepth,
          maxProperties: config.maxSanitizeProperties,
          allowDates: true,
          allowErrors: true,
          mapsAsEntries: true,
          read: read.member,
        }),
      );

      const readRefusal = chargeAfterRead(memoryTracker, realmAccounting, refusalsBeforeRead);
      if (memoryTracker) stats.memoryUsage = memoryTracker.getSnapshot().peakTrackedBytes;
      if (readRefusal !== undefined) {
        return {
          success: false,
          error: memoryLimitFailure(readRefusal),
          stats,
        };
      }
      read.throwRefusal();

      return {
        success: true,
        value: sanitizedValue as T,
        stats,
      };
    } catch (failure: unknown) {
      // What the script threw, as text (see ../thrown-value): nothing below reads the thrown
      // value itself, which may be any object of the sandbox.
      const { error, thrown, isMemoryLimit } = jobs.readFailure(failure, (reason) =>
        describeFailure(reason, memoryTracker, realmAccounting),
      );

      // Update stats
      stats.duration = Date.now() - startTime;
      stats.endTime = Date.now();

      // Report memory usage if tracking was enabled
      let memSnapshot: ReturnType<MemoryTracker['getSnapshot']> | undefined;
      if (memoryTracker) {
        memSnapshot = memoryTracker.getSnapshot();
        stats.memoryUsage = memSnapshot.peakTrackedBytes;
      }

      // The run was ended by the host: see `ScriptJobs.refusal`
      if (error !== undefined && error === jobs.refusal) {
        const { name, message } = jobs.refusal;
        return { success: false, error: { name, message, code: 'EXECUTION_ABORTED' }, stats };
      }

      // The memory limit: the host's own error, or the payload that stands for it inside the
      // sandbox. A payload only counts where the tracker did refuse an allocation: a script can
      // throw an object that says the same about itself. The figures are the tracker's.
      if (isMemoryLimit) {
        return {
          success: false,
          error: {
            name: 'MemoryLimitError',
            message: thrown.message ?? 'Memory limit exceeded',
            code: 'MEMORY_LIMIT_EXCEEDED',
            data: {
              usedBytes: error instanceof MemoryLimitError ? error.usedBytes : (memSnapshot?.trackedBytes ?? 0),
              limitBytes: error instanceof MemoryLimitError ? error.limitBytes : (config.memoryLimit ?? 0),
            },
          },
          stats,
        };
      }

      // Determine whether to sanitize stack traces
      const shouldSanitize = config.sanitizeStackTraces ?? true;

      // Handle thrown strings (e.g., iteration limit exceeded throws a string literal)
      if (typeof error === 'string') {
        return {
          success: false,
          error: {
            name: 'DoubleVMExecutionError',
            message: thrown.message ?? '',
            code: 'DOUBLE_VM_EXECUTION_ERROR',
          },
          stats,
        };
      }

      return {
        success: false,
        error: {
          name: thrown.name || 'DoubleVMExecutionError',
          message: thrown.message || THROWN_WITHOUT_MESSAGE,
          stack: sanitizeStackTrace(thrown.stack, shouldSanitize),
          code: 'DOUBLE_VM_EXECUTION_ERROR',
        },
        stats,
      };
    } finally {
      jobs.close();
    }
  }

  /**
   * Create the parent VM context
   *
   * The parent VM gets controlled access to:
   * - The vm module (to create inner VM)
   * - A tool call proxy to the host
   * - Stats and config references
   * - Memory tracking callback (when memoryLimit is set)
   */
  private createParentContext(
    executionContext: ExecutionContext,
    memoryTracker: MemoryTracker | undefined,
    reportViolation: (type: string) => void,
    receiveRealmAccounting: (accounting: unknown, payNoted: () => void) => void,
    jobs: ScriptJobs,
  ): vm.Context {
    const { stats, config } = executionContext;

    // Create isolated context for parent VM
    // codeGeneration.strings=false disables new Function() and eval() from strings
    // This prevents sandbox escape via constructor chain in both parent and inner VMs
    const parentContext = vm.createContext(
      {},
      {
        codeGeneration: { strings: false, wasm: false },
      },
    );

    // Inject controlled vm module access
    // CRITICAL: Only expose createContext and Script, nothing else
    // NOTE: configurable: true allows parent-vm-bootstrap.ts to delete this
    // reference after use, preventing access if child VM escapes to parent context
    // (The Script class is the one from ../sandbox-script: every script the parent VM compiles
    // for the inner realm is compiled without sharing compiled code with an earlier execution.)
    const safeVm = {
      createContext: vm.createContext.bind(vm),
      Script: SandboxScript,
    };

    Object.defineProperty(parentContext, '__host_vm_module__', {
      value: safeVm,
      writable: false,
      configurable: true, // Allow deletion after use for defense-in-depth
    });

    // Inject tool call proxy to host
    const toolBridgeMode = config.toolBridge?.mode ?? 'string';
    const hostCallTool =
      toolBridgeMode === 'string'
        ? createHostToolBridge(executionContext, { updateStats: false })
        : this.createHostCallToolProxy(executionContext);
    Object.defineProperty(parentContext, '__host_callTool__', {
      value: hostCallTool,
      writable: false,
      configurable: true, // Allow deletion after capture for defense-in-depth
    });

    // Inject the host side of the global-function gate. The parent VM routes every call into a
    // host function from `globals` through its own checks and then through this invoker, which
    // sanitizes the result like a tool result and returns it as a JSON envelope.
    Object.defineProperty(parentContext, '__host_invokeGlobal__', {
      value: createHostGlobalFunctionInvoker(executionContext),
      writable: false,
      configurable: true, // Allow deletion after capture for defense-in-depth
    });

    // Built-in prototype methods (Array.prototype.map, iterators, ...) of host data are the only
    // host functions the parent VM lets through ungated; this tells it which ones they are, and
    // names the ones that can make far more than they are called on (see growingBuiltinMethod).
    Object.defineProperty(parentContext, '__host_isBuiltinMethod__', {
      value: (fn: unknown, receiver: unknown) => growingBuiltinMethod(fn, receiver)?.name ?? isBuiltinMethod(fn),
      writable: false,
      configurable: true, // Allow deletion after capture for defense-in-depth
    });

    // What runs the promise jobs of the script (see ../script-jobs)
    Object.defineProperty(parentContext, '__host_scriptJobs__', {
      value: jobs,
      writable: false,
      configurable: true, // Allow deletion after capture for defense-in-depth
    });

    // What puts the deadline check into the built-ins of the inner realm
    Object.defineProperty(parentContext, '__host_prepareRealmChecks__', {
      value: (realm: vm.Context) => prepareRealmChecks(realm, jobs.hasAllChecks),
      writable: false,
      configurable: true,
    });

    // What such a method made, on its way to the script
    Object.defineProperty(parentContext, '__host_chainedByScript__', {
      value: chainedByScript,
      writable: false,
      configurable: true, // Allow deletion after capture for defense-in-depth
    });

    // What a script read from an object of the host, on its way to the script
    Object.defineProperty(parentContext, '__host_readByScript__', {
      value: readByScript,
      writable: false,
      configurable: true, // Allow deletion after capture for defense-in-depth
    });

    // The host's functions that compile source text: the parent VM hands out a refusal in their place.
    Object.defineProperty(parentContext, '__host_compilesSource__', {
      value: (fn: unknown) => isSourceCompiler(fn),
      writable: false,
      configurable: true, // Allow deletion after capture for defense-in-depth
    });

    // Built-in methods that change their receiver (push, sort, Map.prototype.set, ...): the parent
    // VM refuses them on host data, which is read-only inside the sandbox. The methods that run a
    // regular expression are reported as 'match': those it refuses at every security level.
    Object.defineProperty(parentContext, '__host_isMutatingBuiltin__', {
      value: (fn: unknown) => (isRegExpMatchMethod(fn) ? 'match' : isMutatingBuiltinMethod(fn)),
      writable: false,
      configurable: true, // Allow deletion after capture for defense-in-depth
    });

    // The stack the engine keeps for an error of the host: a script reads it as undefined.
    Object.defineProperty(parentContext, '__host_hasEngineStack__', {
      value: (value: object) => hasEngineStack(value),
      writable: false,
      configurable: true, // Allow deletion after capture for defense-in-depth
    });

    // The source text of a host function stays in the host. For a method that would answer with
    // it (toString, and toLocaleString, which calls it) the parent VM gets the fixed form here
    // and hands that to the script; for every other method it gets undefined. `method` is null
    // when the parent VM has recognised the method itself (its own realm's, on a forwarder).
    Object.defineProperty(parentContext, '__host_functionText__', {
      value: (method: unknown, fn: unknown) =>
        method === null || isFunctionTextMethod(method) ? hostFunctionText(fn) : undefined,
      writable: false,
      configurable: true, // Allow deletion after capture for defense-in-depth
    });

    // What a built-in method made of a list, a text or a collection (see ../handed-over)
    Object.defineProperty(parentContext, '__host_sizeOfBuiltinResult__', {
      value: sizeOfBuiltinResult,
      writable: false,
      configurable: true, // Allow deletion after capture for defense-in-depth
    });

    // Inject mutable stats reference so parent can update counts
    Object.defineProperty(parentContext, '__host_stats__', {
      value: stats,
      writable: false,
      configurable: true, // Allow deletion after capture for defense-in-depth
    });

    // Inject abort check function
    Object.defineProperty(parentContext, '__host_abort_check__', {
      value: () => executionContext.aborted,
      writable: false,
      configurable: true, // Allow deletion after capture for defense-in-depth
    });

    // Inject policy-violation reporter (used for STRICT/SECURE fail-closed behavior)
    Object.defineProperty(parentContext, '__host_reportViolation__', {
      value: reportViolation,
      writable: false,
      configurable: true, // Allow deletion after capture for defense-in-depth
    });

    // Inject config (for globals, console limits, and memory limit)
    Object.defineProperty(parentContext, '__host_config__', {
      value: {
        globals: config.globals,
        maxConsoleOutputBytes: config.maxConsoleOutputBytes,
        maxConsoleCalls: config.maxConsoleCalls,
        memoryLimit: config.memoryLimit, // Required for pre-allocation checks in inner VM
        noItems: [], // An array of the host, for the methods it has
        noEntries: [new Map(), new Set(), new Uint8Array()], // And others with items
      },
      writable: false,
      configurable: true, // Allow deletion after capture for defense-in-depth
    });

    const { onRefusedCall } = executionContext;
    if (onRefusedCall) {
      Object.defineProperty(parentContext, '__host_refusedCall__', {
        value: (code: unknown, toolName: unknown, pattern: unknown) => {
          const refusal = refusedCallOf(code, toolName, pattern);
          if (refusal) onRefusedCall(refusal);
        },
        writable: false,
        configurable: true,
      });
    }

    // Takes the inner realm's accounting, which the host charges once the script is over
    Object.defineProperty(parentContext, '__host_receiveRealmAccounting__', {
      value: receiveRealmAccounting,
      writable: false,
      configurable: true,
    });

    // Whether a value is a Number, String, Boolean, BigInt or Symbol object, from its internal slot alone
    Object.defineProperty(parentContext, '__host_isBoxedPrimitive__', {
      value: (value: unknown): boolean => utilTypes.isBoxedPrimitive(value),
      writable: false,
      configurable: true,
    });

    for (const [name, read] of [
      ['__host_clock__', executionContext.clock],
      ['__host_random__', executionContext.random],
    ] as const) {
      if (read) Object.defineProperty(parentContext, name, { value: read, writable: false, configurable: true });
    }

    if (executionContext.consoleHandler) {
      Object.defineProperty(parentContext, '__host_consoleSink__', {
        value: createConsoleSink(executionContext.consoleHandler, config),
        writable: false,
        configurable: true, // Allow deletion after capture for defense-in-depth
      });
    }

    // Inject memory tracking callback (when memoryLimit is set)
    // This is called by innerConcat to track string allocation memory
    if (memoryTracker) {
      Object.defineProperty(parentContext, '__host_memory_track__', {
        // (`handedOver`: the second total is over its limit, see ../handed-over)
        value: (bytes: number, handedOver?: boolean) => {
          try {
            if (handedOver === true) memoryTracker.refuseHandedOver();
            memoryTracker.track(bytes);
          } catch (err: unknown) {
            // SECURITY: Never throw host Error instances into the sandbox realm.
            // Always convert errors into a null-prototype payload that cannot be
            // used for prototype chain escape attacks (and never includes host stack).
            if (err instanceof MemoryLimitError) {
              const safeError = Object.freeze(
                Object.assign(Object.create(null), {
                  name: 'MemoryLimitError',
                  message: err.message,
                  code: err.code,
                  usedBytes: err.usedBytes,
                  limitBytes: err.limitBytes,
                }),
              );
              throw safeError;
            }

            const code =
              err && typeof err === 'object' && typeof (err as { code?: unknown }).code !== 'undefined'
                ? (err as { code?: unknown }).code
                : undefined;

            const safeError = Object.freeze(
              Object.assign(Object.create(null), {
                name: err instanceof Error ? err.name : 'Error',
                message: err instanceof Error ? err.message : typeof err === 'string' ? err : 'Memory tracking failed',
                ...(typeof code === 'string' || typeof code === 'number' ? { code } : {}),
              }),
            );
            throw safeError;
          }
        },
        writable: false,
        configurable: true,
      });
    } else {
      // No-op when memory tracking is disabled
      Object.defineProperty(parentContext, '__host_memory_track__', {
        // eslint-disable-next-line @typescript-eslint/no-empty-function
        value: () => {},
        writable: false,
        configurable: true,
      });
    }

    // The parent VM writes the script's console output (without a consoleHandler) through this
    // function. It gets a function that takes a level and a line, NOT the host `console` object:
    // that object used to stay on the parent realm's global for the whole execution, where any
    // code reaching the parent realm could walk from it to the host's Function constructor.
    // Like the other bridges, the parent captures this one and removes it from its global.
    //
    // It answers false, and writes nothing, when the script calls it with the stack nearly full
    // (see ../stack-reserve): a write to the host's stream that is cut off halfway leaves the
    // stream unusable. The parent VM turns that answer into a RangeError for the script.
    Object.defineProperty(parentContext, '__host_console_write__', {
      value: (level: unknown, line: unknown): boolean | void => {
        if (typeof line !== 'string') return;
        try {
          if (!hasHostStackReserve()) return false;
        } catch {
          return false;
        }
        // Looked up at call time, so a console method replaced after this point (a test spy, a
        // logger that patches console) still receives the output.
        const method =
          level === 'error'
            ? console.error
            : level === 'warn'
              ? console.warn
              : level === 'info'
                ? console.info
                : console.log;
        method.call(console, line);
      },
      writable: false,
      configurable: true, // Allow deletion after capture for defense-in-depth
    });

    return parentContext;
  }

  /**
   * Create the tool call proxy function that runs in the HOST
   *
   * This is called BY the parent VM's innerCallTool function
   * when it wants to forward a validated call to the actual host.
   *
   * The proxy handles:
   * - Sidecar reference resolution (args with __REF_...__ are resolved)
   * - Large result lifting (strings > threshold are stored in sidecar)
   * - Value sanitization
   */
  private createHostCallToolProxy(executionContext: ExecutionContext) {
    const { config, toolHandler, sidecar, referenceConfig } = executionContext;

    // Create resolver for sidecar references if available
    const resolver = sidecar && referenceConfig ? new ReferenceResolver(sidecar, referenceConfig) : undefined;

    return async (toolName: string, args: Record<string, unknown>): Promise<unknown> => {
      // Double check abort status
      // SECURITY: Use createSafeError to prevent prototype chain escape attacks
      refuseWhenOver(executionContext);

      // Check for tool handler
      if (!toolHandler) {
        throw createSafeError('No tool handler configured. Cannot execute tool calls.');
      }

      // Resolve sidecar references if present
      let resolvedArgs = args;
      if (resolver && resolver.containsReferences(args)) {
        // Predictive check - fail fast before allocation
        if (resolver.wouldExceedLimit(args)) {
          throw createSafeError(
            `Arguments would exceed maximum resolved size when references are expanded. ` +
              `Pass large data directly to tool arguments instead of constructing them.`,
          );
        }
        // Resolve all references to actual data
        resolvedArgs = resolver.resolve(args) as Record<string, unknown>;
      }

      // Execute the tool call
      let handlerCompleted = false;
      try {
        const result = await toolHandler(toolName, resolvedArgs);
        handlerCompleted = true;

        // Sanitize the return value using configured limits from security level
        const sanitized = sanitizeValue(result, {
          maxDepth: config.maxSanitizeDepth,
          maxProperties: config.maxSanitizeProperties,
          allowDates: true,
          allowErrors: true,
        });

        const resultLimit = executionContext.maxToolResultBytes;
        if (resultLimit !== undefined && Number.isFinite(resultLimit) && resultLimit > 0) {
          try {
            const resultJson = stringifyWithin(sanitized, resultLimit);
            if (resultJson !== undefined && utf8Length(resultJson) > resultLimit) {
              throw resultRefusal(`Tool result exceeds the limit of ${resultLimit} bytes`, 'TOOL_RESULT_TOO_LARGE');
            }
          } catch (error: unknown) {
            if (error instanceof JsonTraversalLimitError) {
              throw resultRefusal('Tool result exceeds the traversal limit', 'TOOL_RESULT_TOO_COMPLEX');
            }
            if (error instanceof JsonTooLargeError) {
              throw resultRefusal(`Tool result exceeds the limit of ${resultLimit} bytes`, 'TOOL_RESULT_TOO_LARGE');
            }
            throw error;
          }
        }

        // Lift large string results to sidecar if configured. Such a result reaches the script
        // as a reference or not at all (as through the string bridge).
        let outgoing: unknown = sanitized;
        if (sidecar && referenceConfig && typeof sanitized === 'string') {
          const size = Buffer.byteLength(sanitized, 'utf-8');
          if (size >= referenceConfig.extractionThreshold) {
            try {
              outgoing = sidecar.store(sanitized, 'tool-result', { origin: toolName });
            } catch {
              throw resultRefusal('Tool result could not be stored in the reference sidecar', 'TOOL_RESULT_NOT_STORED');
            }
          }
        }

        // What crosses (the value, or the reference in its place) is held to
        // toolBridge.maxPayloadBytes, as through the string bridge, and measured within it: a
        // value referenced many times is not written out in full before it is refused.
        const maxPayloadBytes = config.toolBridge?.maxPayloadBytes ?? 5 * 1024 * 1024;
        let responseJson: string | undefined;
        try {
          responseJson = outgoing === undefined ? undefined : stringifyWithin(outgoing, maxPayloadBytes);
        } catch (error: unknown) {
          if (error instanceof JsonTraversalLimitError) {
            throw resultRefusal('Tool response exceeds traversal limit', 'TOOL_RESULT_TOO_COMPLEX');
          }
          if (!(error instanceof JsonTooLargeError)) throw error;
          throw resultRefusal(
            `Tool response exceeds maximum size (${maxPayloadBytes} bytes)`,
            'TOOL_BRIDGE_RESPONSE_TOO_LARGE',
          );
        }
        if (responseJson !== undefined && utf8Length(responseJson) > maxPayloadBytes) {
          throw resultRefusal(
            `Tool response exceeds maximum size (${maxPayloadBytes} bytes)`,
            'TOOL_BRIDGE_RESPONSE_TOO_LARGE',
          );
        }

        return outgoing;
      } catch (error: unknown) {
        if (handlerCompleted) executionContext.onToolBridgeFailure?.();
        if (isCallRefused(error)) throw createSafeError(error.message);
        // SECURITY: Use createSafeError to prevent prototype chain escape attacks
        // This is critical - the original error from the tool handler could expose
        // the host Function constructor via error.constructor.constructor
        // A result refused here keeps its own code and text, as through the string bridge.
        const refused = resultRefusals.get(error as object);
        if (refused) {
          throw createSafeError((error as Error).message, 'Error', refused);
        }
        // The code marks a failure of the tool itself (not a refusal by the enclave), which a
        // script's `callTool(..., { throwOnError: false })` receives as a result object.
        throw createSafeError(
          `Tool call failed: ${toolName} - ${thrownMember(error, 'message') || 'Unknown error'}`,
          'Error',
          'TOOL_CALL_FAILED',
        );
      }
    };
  }

  /**
   * Build the parent VM script with embedded user code
   */
  private buildParentScript(code: string, executionContext: ExecutionContext): string {
    const { config, secureProxyConfig, referenceConfig } = executionContext;

    // Serialize validation config for passing to parent VM
    const serializableConfig = this.serializeValidationConfig();

    // Get all suspicious patterns (defaults + custom)
    const serializedPatterns = [
      ...serializePatterns(DEFAULT_SUSPICIOUS_PATTERNS),
      ...(this.serializedCustomPatterns ?? serializePatterns(this.config.parentValidation.suspiciousPatterns || [])),
    ];

    // Get blocked properties for secure proxy
    // Use explicit secureProxyConfig override if available, otherwise use security level defaults
    let blockedPropertiesSet: Set<string>;
    let throwOnBlocked: boolean;
    if (secureProxyConfig) {
      blockedPropertiesSet = buildBlockedPropertiesFromConfig(secureProxyConfig);
      throwOnBlocked = secureProxyConfig.throwOnBlocked ?? true;
    } else {
      blockedPropertiesSet = getBlockedPropertiesForLevel(this.securityLevel);
      // Get throwOnBlocked from security level config
      // Import the security level configs to get the throwOnBlocked setting
      const SECURITY_LEVEL_CONFIGS: Record<string, { throwOnBlocked: boolean }> = {
        STRICT: { throwOnBlocked: true },
        SECURE: { throwOnBlocked: true },
        STANDARD: { throwOnBlocked: true },
        PERMISSIVE: { throwOnBlocked: false },
      };
      throwOnBlocked = SECURITY_LEVEL_CONFIGS[this.securityLevel]?.throwOnBlocked ?? true;
    }
    const blockedProperties = Array.from(blockedPropertiesSet);

    // Whether composite reference handles are allowed
    const allowComposites = referenceConfig?.allowComposites ?? false;

    const toolBridgeMode = config.toolBridge?.mode ?? 'string';
    const toolBridgeMaxPayloadBytes = config.toolBridge?.maxPayloadBytes ?? 5 * 1024 * 1024;

    return generateParentVmBootstrap({
      userCode: code,
      innerTimeout: config.timeout,
      maxIterations: config.maxIterations,
      maxToolCalls: config.maxToolCalls,
      sanitizeStackTraces: config.sanitizeStackTraces ?? true,
      securityLevel: this.securityLevel,
      validationConfig: serializableConfig,
      suspiciousPatterns: serializedPatterns,
      blockedProperties,
      allowComposites,
      memoryLimit: config.memoryLimit,
      setsArrayConstructor: executionContext.setsArrayConstructor === true,
      throwOnBlocked,
      toolBridgeMode,
      toolBridgeMaxPayloadBytes,
      maxGlobalFunctionCalls: resolveMaxGlobalFunctionCalls(config),
      toolNamespaces: executionContext.toolNamespaces ?? [],
      realmGlobalAllowlist: executionContext.realmGlobalAllowlist,
      replayedCalls: executionContext.replayedCalls,
      replayedCallsResumeAtMs: executionContext.replayedCallsResumeAtMs,
    });
  }

  /**
   * Serialize validation config for passing to parent VM
   *
   * RegExp objects cannot be passed across VM boundaries,
   * so we extract their source and flags.
   */
  private serializeValidationConfig(): SerializableParentValidationConfig {
    const pv = this.config.parentValidation;

    return {
      validateOperationNames: pv.validateOperationNames,
      allowedOperationPatternSource: pv.allowedOperationPattern?.source,
      allowedOperationPatternFlags: pv.allowedOperationPattern?.flags,
      blockedOperationPatternSources: pv.blockedOperationPatterns?.map((p) => p.source),
      blockedOperationPatternFlags: pv.blockedOperationPatterns?.map((p) => p.flags),
      maxOperationsPerSecond: pv.maxOperationsPerSecond,
      blockSuspiciousSequences: pv.blockSuspiciousSequences,
      rapidEnumerationThreshold: pv.rapidEnumerationThreshold,
      rapidEnumerationOverrides: pv.rapidEnumerationOverrides,
      suspiciousPatterns: [], // Will be populated separately
    };
  }

  /**
   * Dispose resources
   */
  dispose(): void {
    this.parentContext = undefined;
  }
}
