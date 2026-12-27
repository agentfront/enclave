/**
 * Enclave - Safe AgentScript Execution Environment
 *
 * Provides a sandboxed environment for executing AgentScript code with:
 * - AST validation
 * - Code transformation
 * - Runtime safety wrappers
 * - Resource limits (timeout, memory, iterations)
 * - Pass-by-reference support for large data
 *
 * @packageDocumentation
 */

import {
  JSAstValidator,
  createAgentScriptPreset,
  createStrictPreset,
  createSecurePreset,
  createStandardPreset,
  createPermissivePreset,
  createBabelPreset,
  getBabelConfig,
  getAgentScriptGlobals,
  PreScanner,
  ValidationSeverity,
  type PreScannerPresetLevel,
  type ValidationIssue,
} from '@enclave-vm/ast';
import {
  createRestrictedBabel,
  transformMultiple,
  type MultiFileInput,
  type MultiFileTransformOptions,
  type MultiFileTransformResult,
} from './babel';
import { transformAgentScript, isWrappedInMain, AGENTSCRIPT_DISALLOWED_PROPERTIES } from '@enclave-vm/ast';
import {
  extractLargeStrings,
  transformConcatenation,
  transformLargeResults,
  transformTemplateLiterals,
  guardComputedMemberKeys,
  guardArrayWrites,
  normalizeToolNamespaces,
  type NormalizedToolNamespace,
} from '@enclave-vm/ast';
import * as acorn from 'acorn';
import { generate } from 'astring';
import type {
  EnclaveConfig,
  CreateEnclaveOptions,
  ExecutionResult,
  ExecutionContext,
  ExecutionStats,
  SandboxAdapter,
  HostToolHandler,
  ToolHandler,
  ToolResultOrder,
  SecurityLevel,
  AstPreset,
  ReferenceSidecarOptions,
  SecureProxyLevelConfig,
  DoubleVmConfig,
  PartialDoubleVmConfig,
  ConsoleHandler,
} from './types';
import type { WorkerPoolConfig } from './adapters/worker-pool';
import { SECURITY_LEVEL_CONFIGS, DEFAULT_DOUBLE_VM_CONFIG } from './types';
import { validateGlobals } from './globals-validator';
import { buildBlockedPropertiesFromConfig } from './secure-proxy';
import { ReferenceSidecar } from './sidecar';
import { REFERENCE_CONFIGS, ReferenceConfig } from './sidecar';
import { ScoringGate, ScoringGateResult } from './scoring';
import { resolveMaxGlobalFunctionCalls } from './global-function-gate';
import { sanitizeStackTrace } from './stack-trace';
import { injectDeadlineChecks, PROGRAM_COSTS } from './deadline-guard';
import { measureHandedOver, namesBigInts } from './handed-over.transform';
import { guardSandboxRejections } from './sandbox-rejections';
import { atDeadline, createHostActivity, trackToolCalls } from './execution-deadline';
import { DisposedBeforeStartError, disposedBeforeStart, refuseWhenDisposed } from './disposal';
import { createNativeSandboxAdapter, NATIVE_SANDBOX_UNAVAILABLE } from './native-adapters';
import { assertRunToolHandler, normalizeEnclaveOptions } from './enclave-options';
import { describeThrown, normalizeErrorText } from './thrown-value';
import { refuseDynamicImport } from './dynamic-import';
import { refuseRuntimeName } from './runtime-names';
import { separateAsyncContexts } from './async-context';
import { ARRAY_ELEMENT_BYTES } from './realm-memory';
import { hostClockReaders } from './realm-clock';
import { assertCallableDetectors, serializePatterns } from './double-vm/suspicious-patterns';
import { OperationPolicy, operationPolicyOf, withOperationPolicy, type OperationPolicyRules } from './operation-policy';
import { numberToolCalls } from './tool-call-order';
import { checkReplayResumeAt, copyReplayedCalls, type ReplayedCallOptions } from './replayed-calls';
import type { RefusedCall } from './refused-call';
import { MIN_CALL_ORDER_PAYLOAD_BYTES } from './tool-bridge';
import { boundedStatementHook, type StatementEventOptions } from './statement-events';
import {
  assertKeptReferenceOptions,
  keptOrStored,
  withKeptReferences,
  type KeptReferenceOptions,
} from './kept-references';
import {
  assertReviewContext,
  normalizeReviewOptions,
  REVIEW_HALTED,
  ReviewSession,
  type NormalizedReviewOptions,
} from './review/review-session';
import type { ReviewContext } from './review/types';

/** The options of one `run()` */
export interface EnclaveRunOptions extends StatementEventOptions, KeptReferenceOptions, ReplayedCallOptions {
  /** Called when a successful tool result is refused before it reaches the script */
  onToolBridgeFailure?: () => void;
  /** A limit on the JSON bytes of one sanitized tool result */
  maxToolResultBytes?: number;
  /** Passed to the review hooks of this run */
  reviewContext?: ReviewContext;
}

/**
 * Parse code for one of the transforms that run after validation.
 *
 * With the goal the validator parsed it with and the engine will compile it with: a script. The
 * two goals read the same text differently in one place that changes its meaning without a
 * syntax error (an HTML-like comment is a comment in a script and an expression in a module), so
 * a transform that parsed as a module could print, and the engine then run, code the validator
 * never saw.
 */
function parseValidatedCode(source: string): acorn.Node {
  return acorn.parse(source, {
    ecmaVersion: 'latest',
    sourceType: 'script',
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
  }) as unknown as acorn.Node;
}

/**
 * The longest script `run()` takes, in characters, whatever the pre-scanner is configured with
 * and with validation off as well: checked before the script is parsed for the first time.
 */
const MAX_SCRIPT_LENGTH = 5 * 1024 * 1024;

/** The longest text one validation issue contributes to an error message, and the longest message. */
const MAX_ISSUE_TEXT_LENGTH = 500;
const MAX_VALIDATION_MESSAGE_LENGTH = 32 * 1024;

/**
 * Default security level
 */
const DEFAULT_SECURITY_LEVEL: SecurityLevel = 'STANDARD';

/**
 * Default maximum tool bridge payload size.
 */
const DEFAULT_TOOL_BRIDGE_MAX_PAYLOAD_BYTES = 5 * 1024 * 1024; // 5MB

/** What `validate: false` and `transform: false` turn off, printed once per process each. */
const SWITCHED_OFF_WARNINGS = {
  validate:
    "[SECURITY WARNING] validate: false: scripts are not validated or pre-scanned before they run, and the realm keeps the standard globals the security level does not remove (realmGlobals defaults to 'security-level'). Run code you do not trust with validation on.",
  transform:
    '[SECURITY WARNING] transform: false: loops are not counted against maxIterations, the objects, lists and functions a script writes are not counted toward memoryLimit, and the script has no checks of its own for the timeout, which does not stop it after its first await where it can call your code or an async hook is active (see the README). Run code you do not trust with the transform on.',
} as const;

const warnedSwitches = new Set<keyof typeof SWITCHED_OFF_WARNINGS>();

function warnSwitchedOff(option: keyof typeof SWITCHED_OFF_WARNINGS): void {
  if (warnedSwitches.has(option)) return;
  try {
    console.warn(SWITCHED_OFF_WARNINGS[option]);
    warnedSwitches.add(option);
  } catch {
    // A console that throws does not stop the enclave from being created; the next one warns again
  }
}

/**
 * Get merged configuration from security level and explicit options
 * Explicit options override security level defaults
 */
function getConfigFromSecurityLevel(
  securityLevel: SecurityLevel,
  options: CreateEnclaveOptions,
): {
  timeout: number;
  maxIterations: number;
  maxToolCalls: number;
  sanitizeStackTraces: boolean;
  maxSanitizeDepth: number;
  maxSanitizeProperties: number;
  allowFunctionsInGlobals: boolean;
  maxConsoleOutputBytes: number;
  maxConsoleCalls: number;
  secureProxyConfig: SecureProxyLevelConfig;
} {
  const levelConfig = SECURITY_LEVEL_CONFIGS[securityLevel];

  // Merge secure proxy config: explicit options override level defaults
  const secureProxyConfig: SecureProxyLevelConfig = {
    ...levelConfig.secureProxy,
    ...(options.secureProxyConfig ?? {}),
  };

  return {
    timeout: options.timeout ?? levelConfig.timeout,
    maxIterations: options.maxIterations ?? levelConfig.maxIterations,
    maxToolCalls: options.maxToolCalls ?? levelConfig.maxToolCalls,
    sanitizeStackTraces: options.sanitizeStackTraces ?? levelConfig.sanitizeStackTraces,
    maxSanitizeDepth: options.maxSanitizeDepth ?? levelConfig.maxSanitizeDepth,
    maxSanitizeProperties: options.maxSanitizeProperties ?? levelConfig.maxSanitizeProperties,
    allowFunctionsInGlobals: options.allowFunctionsInGlobals ?? levelConfig.allowFunctionsInGlobals,
    maxConsoleOutputBytes: options.maxConsoleOutputBytes ?? levelConfig.maxConsoleOutputBytes,
    maxConsoleCalls: options.maxConsoleCalls ?? levelConfig.maxConsoleCalls,
    secureProxyConfig,
  };
}

/**
 * Base configuration values (non-security-level dependent)
 */
const BASE_CONFIG = {
  memoryLimit: 1 * 1024 * 1024, // 1 MB - default memory limit for AgentScript execution
  adapter: 'vm' as const,
  allowBuiltins: false,
  globals: {},
  toolHandler: undefined as ToolHandler | undefined,
};

/**
 * Build reference config from security level and sidecar options
 */
function buildReferenceConfig(
  securityLevel: SecurityLevel,
  sidecarOptions?: ReferenceSidecarOptions,
): ReferenceConfig | undefined {
  if (!sidecarOptions?.enabled) {
    return undefined;
  }

  const baseConfig = REFERENCE_CONFIGS[securityLevel];

  return {
    maxTotalSize: sidecarOptions.maxTotalSize ?? baseConfig.maxTotalSize,
    maxReferenceSize: sidecarOptions.maxReferenceSize ?? baseConfig.maxReferenceSize,
    extractionThreshold: sidecarOptions.extractionThreshold ?? baseConfig.extractionThreshold,
    maxResolvedSize: sidecarOptions.maxResolvedSize ?? baseConfig.maxResolvedSize,
    // Left undefined where the host did not set it: the limit is then twice maxTotalSize
    maxTotalResolvedSize: sidecarOptions.maxTotalResolvedSize ?? baseConfig.maxTotalResolvedSize,
    allowComposites: sidecarOptions.allowComposites ?? baseConfig.allowComposites,
    maxReferenceCount: sidecarOptions.maxReferenceCount ?? baseConfig.maxReferenceCount,
    maxResolutionDepth: baseConfig.maxResolutionDepth,
  };
}

/**
 * Enclave - Safe AgentScript Execution Environment
 *
 * @example
 * ```typescript
 * import { Enclave } from '@enclave-vm/core';
 *
 * // Create enclave with tool handler
 * const enclave = new Enclave({
 *   timeout: 5000,
 *   maxToolCalls: 50,
 *   toolHandler: async (toolName, args) => {
 *     // Handle tool calls
 *     return { result: 'data' };
 *   },
 * });
 *
 * // Execute AgentScript code
 * const code = `
 *   const users = await callTool('users:list', {});
 *   return users.items.length;
 * `;
 *
 * const result = await enclave.run(code);
 * console.log(result.value); // Number of users
 * ```
 */
export class Enclave {
  private readonly config: Omit<Required<EnclaveConfig>, 'toolHandler'> & {
    toolHandler?: ToolHandler;
    sanitizeStackTraces: boolean;
    maxSanitizeDepth: number;
    maxSanitizeProperties: number;
    maxConsoleOutputBytes: number;
    maxConsoleCalls: number;
    workerPoolConfig?: Partial<WorkerPoolConfig>;
    secureProxyConfig: SecureProxyLevelConfig;
    maxGlobalFunctionCalls: number;
  };
  private readonly securityLevel: SecurityLevel;
  private readonly validator: JSAstValidator;
  /** Layer 0: looks at the text of a script before anything parses it (see `preScan`) */
  private readonly preScanner: PreScanner;
  private readonly validateCode: boolean;
  private readonly transformCode: boolean;
  /** Whether the run-time key guard also refuses the property names the AgentScript validator refuses */
  private readonly guardsReflectionKeys: boolean;
  private readonly referenceConfig?: ReferenceConfig;
  private readonly scoringGate?: ScoringGate;
  private readonly review?: NormalizedReviewOptions;
  private readonly toolResultOrder?: ToolResultOrder;
  private readonly hostClock: Pick<CreateEnclaveOptions, 'clock' | 'random'>;
  private readonly doubleVmConfig: DoubleVmConfig;
  private readonly customGlobalNames: string[];
  private readonly toolNamespaces: readonly NormalizedToolNamespace[];
  private readonly sandboxAdapter?: SandboxAdapter;
  private readonly consoleHandler?: ConsoleHandler;
  /** How long after the deadline a host call still in flight may take to deliver (see ./execution-deadline) */
  private readonly toolCallGraceMs: number;
  /** Global names the script's realm may hold (`realmGlobals: 'allowlist'`); absent otherwise. */
  private readonly realmGlobalAllowlist?: readonly string[];
  /** Whether the single VM freezes the built-in prototypes (no AgentScript validator checks the script) */
  private readonly freezeBuiltinPrototypes: boolean;
  /** See `ExecutionContext.setsArrayConstructor` */
  private readonly setsArrayConstructor: boolean;
  /** Whether every script may call the application synchronously, whatever it names (see {@link mayCallHost}) */
  private readonly alwaysCallsHost: boolean;
  private adapter?: SandboxAdapter;
  /** The adapter while it is being created: executions that start at once share it */
  private adapterCreation?: Promise<SandboxAdapter>;
  /**
   * How often `dispose()` was called. A run compares it with the count it began with (see
   * ./disposal): an enclave can be used again after `dispose()`, so there is no permanent mark.
   */
  private disposals = 0;
  /** The tool policy, where the double VM does not apply it (see ./operation-policy) */
  private readonly hostPolicy?: OperationPolicyRules;

  constructor(rawOptions: CreateEnclaveOptions = {}) {
    // Every scalar option has its documented type and range, or the constructor refuses it; and
    // an option that is `undefined` is an option that was not set (see ./enclave-options).
    const options = normalizeEnclaveOptions(rawOptions);

    // Determine security level (default: STANDARD)
    this.securityLevel = options.securityLevel ?? DEFAULT_SECURITY_LEVEL;

    // Get configuration from security level, with explicit options overriding
    const securityConfig = getConfigFromSecurityLevel(this.securityLevel, options);

    // Validate custom globals before use
    // Security: Prevents function injection, getters/setters, and dangerous patterns
    if (options.globals) {
      validateGlobals(options.globals, {
        maxDepth: 10,
        allowFunctions: securityConfig.allowFunctionsInGlobals,
        allowGettersSetters: false,
        // Where the membrane lets a script read `constructor`, the class of an instance is a
        // function in globals
        classConstructorsReachable: !securityConfig.secureProxyConfig.blockConstructor,
      });
      // The sandbox installs its own `Object`, without the methods that redefine properties. A
      // custom global of that name would either replace it or make every run fail at setup.
      if (Object.hasOwn(options.globals, 'Object')) {
        throw new TypeError('A custom global cannot be named "Object": the sandbox provides its own Object');
      }
      // A program with a memory limit has a counter of its own under this name (see ./deadline-guard): a script that
      // names such a global would get that, and not the value of the host.
      if (Object.hasOwn(options.globals, PROGRAM_COSTS)) {
        throw new TypeError(`A custom global cannot be named "${PROGRAM_COSTS}": it is a name of the runtime`);
      }
    }

    if (options.consoleHandler !== undefined) {
      if (typeof options.consoleHandler !== 'function') {
        throw new TypeError('consoleHandler must be a function');
      }
      if (options.globals && Object.hasOwn(options.globals, 'console')) {
        throw new TypeError('consoleHandler cannot be combined with a custom `console` global');
      }
    }
    this.consoleHandler = options.consoleHandler;

    // Normalize tool bridge configuration (defaults + validation)
    const normalizedToolBridge = {
      mode: options.toolBridge?.mode ?? 'string',
      maxPayloadBytes: options.toolBridge?.maxPayloadBytes ?? DEFAULT_TOOL_BRIDGE_MAX_PAYLOAD_BYTES,
      acknowledgeInsecureDirect: options.toolBridge?.acknowledgeInsecureDirect ?? false,
    };

    if (normalizedToolBridge.mode !== 'string' && normalizedToolBridge.mode !== 'direct') {
      throw new TypeError(`Invalid toolBridge.mode: ${String(normalizedToolBridge.mode)}`);
    }

    if (!Number.isFinite(normalizedToolBridge.maxPayloadBytes) || normalizedToolBridge.maxPayloadBytes <= 0) {
      throw new TypeError('toolBridge.maxPayloadBytes must be a positive, finite number');
    }

    if (normalizedToolBridge.mode === 'direct' && normalizedToolBridge.acknowledgeInsecureDirect !== true) {
      throw new Error(
        `toolBridge.mode='direct' is insecure; set toolBridge.acknowledgeInsecureDirect=true to enable it explicitly.`,
      );
    }

    // Build initial globals from base config and user options
    const initialGlobals: Record<string, unknown> = {
      ...BASE_CONFIG.globals,
      ...options.globals,
    };

    // Add Babel global when preset is 'babel'
    // Creates a restricted Babel.transform() and Babel.transformMultiple() API
    // with security-level-aware limits
    const presetName: AstPreset = options.preset ?? 'agentscript';
    if (presetName === 'babel') {
      const babelConfig = getBabelConfig(this.securityLevel);
      const restrictedBabel = createRestrictedBabel({
        maxInputSize: babelConfig.maxInputSize,
        maxOutputSize: babelConfig.maxOutputSize,
        allowedPresets: babelConfig.allowedPresets,
        transformTimeout: babelConfig.transformTimeout,
      });

      // Multi-file limits from security level
      const multiFileLimits = {
        maxFiles: babelConfig.maxFiles,
        maxTotalInputSize: babelConfig.maxTotalInputSize,
        maxTotalOutputSize: babelConfig.maxTotalOutputSize,
        transformTimeout: babelConfig.transformTimeout,
      };

      // Create combined Babel global with both transform and transformMultiple
      initialGlobals['Babel'] = {
        // Single file transform
        transform: restrictedBabel.transform,

        // Multi-file transform
        transformMultiple: (
          files: MultiFileInput,
          transformOptions?: MultiFileTransformOptions,
        ): MultiFileTransformResult => {
          return transformMultiple(files, transformOptions ?? {}, multiFileLimits, restrictedBabel.transform);
        },
      };
    }

    // Tool namespaces: validated once here so an unsafe name fails at construction. A namespace
    // may not collide with a custom global (including the Babel global of the babel preset).
    this.toolNamespaces = normalizeToolNamespaces(options.toolNamespaces, {
      reservedNames: Object.keys(initialGlobals),
    });

    if (
      options.maxGlobalFunctionCalls !== undefined &&
      !(Number.isInteger(options.maxGlobalFunctionCalls) && options.maxGlobalFunctionCalls >= 0)
    ) {
      throw new TypeError('maxGlobalFunctionCalls must be a non-negative integer');
    }

    if (
      options.toolCallGraceMs !== undefined &&
      !(typeof options.toolCallGraceMs === 'number' && options.toolCallGraceMs >= 0)
    ) {
      throw new TypeError('toolCallGraceMs must be a non-negative number (Infinity to wait without limit)');
    }
    // As long again as the timeout unless the host says otherwise: run() takes at most twice `timeout`
    this.toolCallGraceMs = options.toolCallGraceMs ?? securityConfig.timeout;

    // Merge with defaults, applying security level configuration
    // Note: We explicitly set secureProxyConfig AFTER spreading options to ensure
    // the merged config from securityConfig takes precedence over partial options
    this.config = {
      ...BASE_CONFIG,
      timeout: securityConfig.timeout,
      maxIterations: securityConfig.maxIterations,
      maxToolCalls: securityConfig.maxToolCalls,
      sanitizeStackTraces: securityConfig.sanitizeStackTraces,
      maxSanitizeDepth: securityConfig.maxSanitizeDepth,
      maxSanitizeProperties: securityConfig.maxSanitizeProperties,
      maxConsoleOutputBytes: securityConfig.maxConsoleOutputBytes,
      maxConsoleCalls: securityConfig.maxConsoleCalls,
      ...options,
      toolBridge: normalizedToolBridge,
      // secureProxyConfig must come AFTER options spread to use the merged config
      secureProxyConfig: securityConfig.secureProxyConfig,
      globals: initialGlobals,
      maxGlobalFunctionCalls: resolveMaxGlobalFunctionCalls({
        maxToolCalls: securityConfig.maxToolCalls,
        maxGlobalFunctionCalls: options.maxGlobalFunctionCalls,
      }),
    };

    // Create validator with custom globals
    // Extract custom global names from the final globals (includes Babel if preset='babel')
    // plus the tool namespace names. Store for use in transformation (so these globals aren't
    // transformed to __safe_ prefix)
    this.customGlobalNames = [...Object.keys(initialGlobals), ...this.toolNamespaces.map((ns) => ns.name)];

    // For each custom global, we need to whitelist both:
    // 1. The original name (customValue)
    // 2. The transformed name (__safe_customValue)
    const customAllowedGlobals = this.customGlobalNames.flatMap((name) => [name, `__safe_${name}`]);

    // The globals that are objects of the host: the tool namespaces, and every custom global
    // that is not a string. A method named `search` or `match` on one of those is the host's; on
    // a string global it would be the string method that compiles its argument into a pattern.
    const hostObjectGlobals = [
      ...Object.keys(initialGlobals).filter(
        (name) => typeof initialGlobals[name] !== 'string' && !(initialGlobals[name] instanceof String),
      ),
      ...this.toolNamespaces.map((ns) => ns.name),
    ];

    // Create validator based on selected preset
    // Note: presetName is defined earlier (before config) for Babel global injection
    this.validator = this.createValidator(presetName, customAllowedGlobals, hostObjectGlobals);

    // Layer 0 runs with the pre-scanner preset named like the AST preset. The Babel preset has
    // no namesake: its scripts carry source text in string literals, which `standard` has room
    // for. `preScan` picks another preset, or changes single limits of the one in force.
    const preScanPreset: PreScannerPresetLevel =
      options.preScan?.preset ?? (presetName === 'babel' ? 'standard' : presetName);
    this.preScanner = new PreScanner({ preset: preScanPreset, config: options.preScan?.config });

    // Configuration flags
    this.validateCode = options.validate !== false; // Default: true
    this.transformCode = options.transform !== false; // Default: true
    this.guardsReflectionKeys = presetName === 'agentscript' || presetName === 'babel';
    this.freezeBuiltinPrototypes = !(this.guardsReflectionKeys && this.validateCode);
    const configured = !this.validateCode || presetName === 'standard' || presetName === 'permissive';
    this.setsArrayConstructor = configured && this.config.memoryLimit > 0;
    if (!this.validateCode) warnSwitchedOff('validate');
    if (!this.transformCode) warnSwitchedOff('transform');

    // Realm globals: by default the script's realm holds exactly the names its validator accepts.
    // That only holds when this validator is the one checking the script (an allowlist preset,
    // validation on); otherwise a script may legitimately name other standard globals.
    const realmGlobals =
      options.realmGlobals ??
      ((presetName === 'agentscript' || presetName === 'babel') && this.validateCode ? 'allowlist' : 'security-level');
    if (realmGlobals !== 'allowlist' && realmGlobals !== 'security-level') {
      throw new TypeError(`Invalid realmGlobals: ${String(realmGlobals)}`);
    }
    this.realmGlobalAllowlist =
      realmGlobals === 'allowlist' ? this.buildAllowedGlobals(customAllowedGlobals) : undefined;

    // Build reference config if sidecar is enabled
    this.referenceConfig = buildReferenceConfig(this.securityLevel, options.sidecar);
    // The sidecar names what it stores with crypto.randomUUID. Without it (a browser page that is
    // not a secure context) a large tool result could not be stored after the tool had already run.
    if (this.referenceConfig && typeof globalThis.crypto?.randomUUID !== 'function') {
      throw new Error(
        'The reference sidecar needs crypto.randomUUID, which a browser provides only in a secure context (HTTPS or localhost)',
      );
    }

    // Initialize scoring gate if configured (`scoring` takes precedence over `scorer`)
    if (options.scoringGate && (options.scoringGate.scoring || options.scoringGate.scorer !== 'disabled')) {
      // The gate reads a call through a tool namespace as the tool call it is: it gets the
      // namespaces of this enclave unless the host configured the gate's own.
      this.scoringGate = new ScoringGate({
        ...options.scoringGate,
        toolNamespaces: options.scoringGate.toolNamespaces ?? this.toolNamespaces,
      });
    }

    this.review = normalizeReviewOptions(options.review);
    this.toolResultOrder = options.toolResultOrder;
    if (this.toolResultOrder === 'call' && normalizedToolBridge.mode === 'direct') {
      throw new TypeError("toolResultOrder: 'call' needs the string tool bridge");
    }
    if (this.toolResultOrder === 'call' && normalizedToolBridge.maxPayloadBytes < MIN_CALL_ORDER_PAYLOAD_BYTES) {
      throw new TypeError(
        `toolResultOrder: 'call' needs toolBridge.maxPayloadBytes of at least ${MIN_CALL_ORDER_PAYLOAD_BYTES}`,
      );
    }
    this.hostClock = { clock: options.clock, random: options.random };
    const inWorker = options.sandboxAdapter
      ? options.sandboxAdapter.supportsHostClock === false
      : options.adapter === 'worker_threads';
    if ((options.clock || options.random) && inWorker) {
      throw new TypeError('clock and random cannot reach a worker thread: use the vm adapter or a sandboxAdapter');
    }

    // Build double VM config (default enabled for all adapters)
    this.doubleVmConfig = this.buildDoubleVmConfig(options.doubleVm, options.sandboxAdapter !== undefined);

    if (options.sandboxAdapter !== undefined && !isSandboxAdapter(options.sandboxAdapter)) {
      throw new TypeError('sandboxAdapter must have execute(code, context) and dispose() methods');
    }
    this.sandboxAdapter = options.sandboxAdapter;

    // The double VM applies the tool policy in its parent VM. Where it does not run the scripts
    // (another adapter does, or it is off), the enclave applies what the host set of it.
    if (this.sandboxAdapter || !this.doubleVmConfig.enabled) {
      this.hostPolicy = operationPolicyOf(options.doubleVm?.parentValidation);
    }

    // Built-ins read a clock, without validation nothing says what a script reaches, and the direct bridge
    // hands objects of the application to the script, and functions of the script to the application.
    this.alwaysCallsHost =
      options.clock !== undefined ||
      options.random !== undefined ||
      !this.validateCode ||
      normalizedToolBridge.mode === 'direct';

    // Adapter will be lazy-loaded based on config.adapter
  }

  /**
   * Build double VM configuration from user options
   *
   * Merges user options with defaults, handling nested validation config.
   */
  private buildDoubleVmConfig(options: PartialDoubleVmConfig | undefined, hasAdapter: boolean): DoubleVmConfig {
    if (!options) {
      return { ...DEFAULT_DOUBLE_VM_CONFIG };
    }

    const enabled = options.enabled ?? DEFAULT_DOUBLE_VM_CONFIG.enabled;
    // A detector that cannot be used is refused here, not at the first run
    const detectors = [...(options.parentValidation?.suspiciousPatterns ?? [])];
    if (enabled && !hasAdapter) serializePatterns(detectors);
    else assertCallableDetectors(detectors);

    return {
      enabled,
      parentTimeoutBuffer: options.parentTimeoutBuffer ?? DEFAULT_DOUBLE_VM_CONFIG.parentTimeoutBuffer,
      parentValidation: {
        ...DEFAULT_DOUBLE_VM_CONFIG.parentValidation,
        ...options.parentValidation,
        // User-provided custom patterns (default patterns from DEFAULT_SUSPICIOUS_PATTERNS
        // are automatically added by DoubleVmWrapper during bootstrap)
        suspiciousPatterns: detectors,
      },
    };
  }

  /**
   * Initialize async components (scoring gate, etc.)
   *
   * Call this before run() if using scorers that require initialization
   * (e.g., local-llm needs to download the model)
   */
  async initialize(): Promise<void> {
    await this.scoringGate?.initialize();
  }

  /**
   * Execute AgentScript code
   *
   * Every error returned obeys `sanitizeStackTraces`, whichever stage raised it.
   *
   * @param code AgentScript code to execute
   * @param toolHandler Optional tool handler (overrides constructor config)
   * @param options See {@link EnclaveRunOptions}
   * @returns Execution result
   */
  async run<T = unknown>(
    code: string,
    toolHandler?: ToolHandler,
    options: EnclaveRunOptions = {},
  ): Promise<ExecutionResult<T>> {
    const disposalsBefore = this.disposals;
    const isDisposed = (): boolean => this.disposals !== disposalsBefore;
    assertRunToolHandler(toolHandler);
    if (
      options.maxToolResultBytes !== undefined &&
      (typeof options.maxToolResultBytes !== 'number' ||
        !Number.isFinite(options.maxToolResultBytes) ||
        options.maxToolResultBytes <= 0)
    ) {
      throw new TypeError('maxToolResultBytes must be a positive finite number');
    }
    assertReviewContext(options.reviewContext);
    const replayedCalls = copyReplayedCalls(options.replayedCalls, this.config.maxToolCalls);
    const replayedCallsResumeAtMs = checkReplayResumeAt(options.replayedCallsResumeAtMs, replayedCalls);
    const onStatement = boundedStatementHook(options, this.sandboxAdapter?.reportsStatements);
    if (onStatement && !this.transformCode) {
      throw new TypeError("onStatement needs the transform: its markers carry each statement's place in the script");
    }
    assertKeptReferenceOptions(options, this.referenceConfig !== undefined);
    const sidecar = this.referenceConfig ? new ReferenceSidecar(this.referenceConfig) : undefined;
    const refusal: { call?: RefusedCall } = {};
    const result = await withKeptReferences(sidecar, options, () =>
      this.execute<T>(
        code,
        toolHandler,
        { ...options, onStatement, replayedCalls, replayedCallsResumeAtMs },
        sidecar,
        (call) => (refusal.call ??= call),
        isDisposed,
      ),
    );
    return this.applyStackTracePolicy(refusal.call ? { ...result, refusedCall: refusal.call } : result);
  }

  /**
   * Single exit for returned errors: with `sanitizeStackTraces` on, strip host paths, file
   * locations and frames from the stack, whichever stage (validation, transform, compile,
   * execution, tool call) and adapter produced the error.
   */
  private applyStackTracePolicy<T>(result: ExecutionResult<T>): ExecutionResult<T> {
    if (result.success || !result.error) {
      return result;
    }
    // `name`, `message`, `stack` and `code` are text of bounded length, whichever adapter built
    // the error and whatever the script threw (see ./thrown-value).
    const error = normalizeErrorText(result.error);
    if (error.stack !== undefined && this.config.sanitizeStackTraces) {
      return { ...result, error: { ...error, stack: sanitizeStackTrace(error.stack, true) } };
    }
    return { ...result, error };
  }

  /**
   * Transform, validate and execute. `run` applies the stack-trace policy to what this returns.
   */
  private async execute<T>(
    code: string,
    toolHandler: ToolHandler | undefined,
    options: EnclaveRunOptions,
    sidecar: ReferenceSidecar | undefined,
    onRefusedCall: (refusal: RefusedCall) => void,
    isDisposed: () => boolean,
  ): Promise<ExecutionResult<T>> {
    const startTime = Date.now();

    // Initialize stats
    const stats: ExecutionStats = {
      duration: 0,
      toolCallCount: 0,
      iterationCount: 0,
      startTime,
      endTime: 0,
    };

    // Set once the execution context exists: ends what the script can still do through the host
    let endExecution: (() => void) | undefined;

    // What a run returns when `dispose()` came before its script started. `dispose()` can come
    // during every wait below, so each of them is followed by a check (see ./disposal).
    const notStarted = (): ExecutionResult<T> => ({
      success: false,
      error: disposedBeforeStart(),
      stats: { ...stats, duration: Date.now() - startTime, endTime: Date.now() },
    });

    try {
      // Without a sandbox to run in, the script goes nowhere: not to a scorer, not to a reviewer.
      if (NATIVE_SANDBOX_UNAVAILABLE !== undefined && !this.sandboxAdapter) {
        return {
          success: false,
          error: { name: 'Error', message: NATIVE_SANDBOX_UNAVAILABLE, code: 'EXECUTION_ERROR' },
          stats: { ...stats, duration: Date.now() - startTime, endTime: Date.now() },
        };
      }

      // Step 0: the size of the script, before anything parses it.
      if (typeof code !== 'string' || code.length > MAX_SCRIPT_LENGTH) {
        return {
          success: false,
          error: {
            name: 'ValidationError',
            message:
              typeof code !== 'string'
                ? 'The script must be a string'
                : `The script is too large: ${code.length} characters, the maximum is ${MAX_SCRIPT_LENGTH}`,
            code: 'VALIDATION_ERROR',
          },
          stats: {
            ...stats,
            duration: Date.now() - startTime,
            endTime: Date.now(),
          },
        };
      }

      // Step 0.5: the pre-scanner (layer 0), on the script as it was written. It is here and
      // not inside the validator because the validator sees the transformed code: by then the
      // script has been parsed and rewritten in full, and what its limits measured would be the
      // transform's output.
      // (An empty script has nothing to scan: it runs, and returns nothing, as before.)
      if (this.validateCode && code.length > 0) {
        const preScan = this.preScanner.scan(code);
        if (!preScan.success) {
          const issues: ValidationIssue[] = preScan.issues.map((issue) => ({
            code: issue.code,
            severity:
              issue.severity === 'error'
                ? ValidationSeverity.ERROR
                : issue.severity === 'warning'
                  ? ValidationSeverity.WARNING
                  : ValidationSeverity.INFO,
            message: issue.message,
            location: issue.line !== undefined ? { line: issue.line, column: issue.column ?? 0 } : undefined,
            data: issue.data,
          }));
          return {
            success: false,
            error: {
              name: 'ValidationError',
              message: `AgentScript validation failed:\n${this.formatValidationErrors(issues)}`,
              code: 'VALIDATION_ERROR',
              data: { issues },
            },
            stats: {
              ...stats,
              duration: Date.now() - startTime,
              endTime: Date.now(),
            },
          };
        }
      }

      // Step 1: Transform (if enabled) - MUST happen before validation
      // because AgentScript allows top-level return, await, etc. which are only
      // valid after wrapping in async function __ag_main()
      let transformedCode = code;
      const transformScript = (statementMarkers: boolean): string =>
        transformAgentScript(code, {
          // Check if already wrapped
          wrapInMain: !isWrappedInMain(code),
          statementMarkers,
          transformCallTool: true,
          transformLoops: true,
          // The limit is written into each loop's check as a number: nothing a script declares
          // can stand in for it
          maxIterations: this.config.maxIterations,
          // Pass custom global names so they aren't transformed to __safe_ prefix
          additionalIdentifiers: this.customGlobalNames,
        });
      if (this.transformCode) {
        transformedCode = transformScript(options.onStatement !== undefined);
      }

      // Step 1.5: Validate (if enabled) - validate BEFORE memory transforms
      // This catches malicious patterns like constructor obfuscation BEFORE
      // they get transformed to __safe_concat calls (which would bypass detection)
      if (this.validateCode) {
        // The pre-scanner has seen the script itself (step 0.5); what is validated here is the
        // transform's output of it
        const validationResult = await this.validator.validate(transformedCode, { preScan: { enabled: false } });
        if (!validationResult.valid) {
          // Format errors with location info and deduplicate
          const errorMessages = this.formatValidationErrors(validationResult.issues);

          return {
            success: false,
            error: {
              name: 'ValidationError',
              message: `AgentScript validation failed:\n${errorMessages}`,
              code: 'VALIDATION_ERROR',
              data: { issues: validationResult.issues },
            },
            stats: {
              ...stats,
              duration: Date.now() - startTime,
              endTime: Date.now(),
            },
          };
        }
        if (isDisposed()) return notStarted();
      }

      // What the scoring gate scores (Step 2.5): the script before the sidecar replaces its large
      // literals with references, so the gate sees the text the tools will receive.
      const codeForScoring = options.onStatement && this.scoringGate ? transformScript(false) : transformedCode;

      // Step 2: Apply sidecar transforms if enabled
      // These transforms extract large strings and convert concatenation to safe calls
      if (sidecar && this.referenceConfig) {
        transformedCode = this.applySidecarTransforms(transformedCode, sidecar);
      } else if (this.config.memoryLimit && this.config.memoryLimit > 0) {
        // Step 2.1: Apply memory tracking transforms when memoryLimit is set
        // This transforms concatenation to use __safe_concat for memory tracking
        transformedCode = this.applyMemoryTrackingTransforms(transformedCode);
      }

      // Step 2.15: Cooperative deadline checks. The script itself checks the clock at every function entry
      // and loop iteration, so synchronous work is stopped at the deadline whatever it awaited before, and
      // not in the middle of a callback of the application, as vm's timeout does (see ./script-jobs).
      // Runs AFTER validation (the injected helper uses the reserved `__ag_` prefix) and before the
      // computed-key guard, so that guard's own helper is not instrumented.
      if (this.transformCode) {
        transformedCode = this.applyDeadlineGuard(transformedCode);
      }

      // Step 2.2: Runtime computed-key guard (defense-in-depth for weakness 1).
      // Runs AFTER validation so it neither masks the static rules nor trips them on its injected
      // helper. Wraps dynamic computed member keys so `obj[expr]` checks the RESOLVED key at
      // runtime, catching dangerous names built via `String.fromCharCode(...)`, concatenation,
      // etc. that static analysis cannot resolve.
      if (this.transformCode) {
        transformedCode = this.applyComputedKeyGuard(transformedCode);
      }

      // Step 2.25: a write that can change the size of an array goes through the runtime that
      // accounts for arrays, which keeps an array within what the memory limit holds (see
      // ./realm-memory). After the computed-key guard: that guard looks for computed members,
      // and a write rewritten here is a call.
      if (this.config.memoryLimit && this.config.memoryLimit > 0 && this.accountsForArrays()) {
        transformedCode = this.applyArrayWriteGuard(transformedCode);
      }

      // Step 2.3: no dynamic import reaches an adapter. Every preset refuses it; this holds with
      // validation off as well (see ./dynamic-import).
      // Nor does a script that declares a name the transforms gave a function of the runtime.
      const refusal = refuseDynamicImport(transformedCode) ?? refuseRuntimeName(code, transformedCode);
      if (refusal) {
        return {
          success: false,
          error: {
            name: 'SecurityError',
            message: refusal,
            code: 'SECURITY_VIOLATION',
          },
          stats: {
            ...stats,
            duration: Date.now() - startTime,
            endTime: Date.now(),
          },
        };
      }

      // Step 2.5: AI Scoring Gate (if configured)
      // This runs AFTER AST validation but BEFORE code execution
      let scoringResult: ScoringGateResult | undefined;
      if (this.scoringGate) {
        try {
          scoringResult = await this.scoringGate.evaluate(codeForScoring);
        } catch (error) {
          // A gate that was disposed while its scorer was being set up has no scorer
          if (isDisposed()) return notStarted();
          throw error;
        }
        if (isDisposed()) return { ...notStarted(), scoringResult };

        if (!scoringResult.allowed) {
          // A refusal without a score is one where the scorer could not answer (failOpen: false):
          // the reason says so, there are no signals to list.
          const hasScore = typeof scoringResult.totalScore === 'number';
          const signalSummary =
            scoringResult.signals && scoringResult.signals.length > 0
              ? scoringResult.signals.map((s) => `${s.id}: ${s.description}`).join('; ')
              : (scoringResult.reason ?? 'Unknown risk');

          return {
            success: false,
            error: {
              name: 'ScoringGateError',
              message: hasScore
                ? `Script blocked by AI scoring (score: ${scoringResult.totalScore}): ${signalSummary}`
                : `Script blocked by AI scoring: ${signalSummary}`,
              code: 'SCORING_BLOCKED',
              data: {
                totalScore: scoringResult.totalScore,
                riskLevel: scoringResult.riskLevel,
                signals: scoringResult.signals,
              },
            },
            stats: {
              ...stats,
              duration: Date.now() - startTime,
              endTime: Date.now(),
            },
            scoringResult,
          };
        }
      }

      // Step 2.6: the review hooks see the script as written, after validation and scoring
      const review = this.review ? new ReviewSession(this.review, options.reviewContext) : undefined;
      if (review) {
        const refusal = await review.reviewScript(code, {
          toolNamespaces: this.toolNamespaces,
          callBudget: this.config.maxToolCalls,
        });
        if (refusal) {
          const refused = await review.finish<T>(REVIEW_HALTED, stats);
          return scoringResult ? { ...refused, scoringResult } : refused;
        }
        if (isDisposed()) {
          const ended = await review.finish(notStarted(), stats);
          return scoringResult ? { ...ended, scoringResult } : ended;
        }
      }

      // Step 3: Create execution context
      //
      // `aborted` is what every abort check reads (tool calls, guarded loops, calls into host
      // functions). The timer below sets it, but a timer only fires between jobs: a script doing
      // synchronous work after an `await` never lets it fire, so the flag alone would stay false
      // for as long as the script kept the thread. Reading the clock makes the checks hold from
      // the deadline on, timer or not.
      //
      // The clock starts when the sandbox is ready (see below), not here: creating the adapter is
      // the host's work, done once, and with the worker pool it starts the worker threads.
      let deadline = Number.POSITIVE_INFINITY;
      let abortRequested = false;
      // What the host has in flight for the script (tool calls, async host functions). A script
      // that is still waiting at the deadline, with nothing of the host's in flight, can only be
      // waiting for something of its own that will never happen; one that is waiting for the host
      // gets `toolCallGraceMs` more: see ./execution-deadline.
      const hostActivity = createHostActivity(this.toolCallGraceMs);
      // The script runs in an async context of its own, which carries no AsyncLocalStorage store
      // of the host; the host's callbacks run in the context run() was called in (see
      // ./async-context).
      const asyncContexts = separateAsyncContexts();
      hostActivity.inHostContext = asyncContexts.inHostContext;
      const hostToolHandler = toolHandler || this.config.toolHandler;
      // Once run() has returned, the script's execution is over for the host as well. A script
      // can leave work behind (a tool call it did not await, a `then` on one): when that wakes up
      // it finds every tool call and host function refused, and its console lines are dropped.
      let returned = false;
      const policy =
        this.hostPolicy &&
        new OperationPolicy(this.hostPolicy, onRefusedCall, options.replayedCalls, options.replayedCallsResumeAtMs);
      // What a tool call passes on its way to the handler; a call the policy refuses has no number
      const policed = (handler: ToolHandler): HostToolHandler => {
        const numbered = numberToolCalls(
          trackToolCalls(
            review?.wrapToolHandler(refuseWhenDisposed(handler, isDisposed), () => context.aborted) ?? handler,
            hostActivity,
          ),
        );
        return policy ? withOperationPolicy(numbered, policy) : numbered;
      };
      const hostConsoleHandler = this.consoleHandler;
      const runsAlone = options.onStatement === undefined && !this.mayCallHost(transformedCode);
      const context: ExecutionContext = {
        config: this.config,
        stats,
        abortController: new AbortController(),
        get aborted(): boolean {
          if (!abortRequested) context.askMemory?.();
          return abortRequested || Date.now() >= deadline;
        },
        set aborted(value: boolean) {
          abortRequested = value;
        },
        get deadline(): number {
          return deadline;
        },
        isDisposed,
        toolHandler: hostToolHandler ? refuseWhenDisposed(policed(hostToolHandler), isDisposed) : undefined,
        beforeGlobalCall:
          policy && this.hostPolicy?.maxOperationsPerSecond !== undefined
            ? () => {
                policy.globalCall();
                return true;
              }
            : undefined,
        toolResultOrder: this.toolResultOrder,
        ...hostClockReaders(this.hostClock, {
          inHostContext: asyncContexts.inHostContext,
          isOver: () => context.aborted,
        }),
        onStatement:
          options.onStatement && ((event) => asyncContexts.inHostContext(() => options.onStatement?.(event))),
        replayedCalls: options.replayedCalls,
        replayedCallsResumeAtMs: options.replayedCallsResumeAtMs,
        onRefusedCall,
        maxToolResultBytes: options.maxToolResultBytes,
        onToolBridgeFailure: options.onToolBridgeFailure
          ? () => {
              try {
                options.onToolBridgeFailure?.();
              } catch {
                // An observer cannot change the bridge result.
              }
            }
          : undefined,
        hostActivity,
        consoleHandler: hostConsoleHandler
          ? (level, message) =>
              returned ? undefined : asyncContexts.inHostContext(() => hostConsoleHandler(level, message))
          : undefined,
        sidecar,
        referenceConfig: this.referenceConfig,
        secureProxyConfig: this.config.secureProxyConfig,
        toolNamespaces: this.toolNamespaces,
        realmGlobalAllowlist: this.realmGlobalAllowlist,
        freezeBuiltinPrototypes: this.freezeBuiltinPrototypes,
        setsArrayConstructor: this.setsArrayConstructor,
        withoutVmTimeout: !runsAlone && this.transformCode,
        runsAlone,
        checksItself: this.transformCode,
      };

      endExecution = () => {
        returned = true;
        abortRequested = true;
        context.abortController.abort();
      };

      let endsAt = Number.POSITIVE_INFINITY;
      let stopTimer: (() => void) | undefined;
      const ONLY_WAITING = Symbol('only waiting');
      // Whether an adapter has been given the script
      let handedOver = false;
      const endedBeforeStart = async (): Promise<ExecutionResult<T>> => {
        const ended = review ? await review.finish(notStarted(), stats) : notStarted();
        return scoringResult ? { ...ended, scoringResult } : ended;
      };

      try {
        // Step 4: Execute in sandbox
        const adapter = await this.getAdapter();
        // The last check, and the only one of a run that neither the scoring gate nor a review
        // hook held up: nothing below waits before the adapter has the script.
        if (isDisposed()) return await endedBeforeStart();
        handedOver = true;
        // Set up timeout. From here on the time is the script's: with a pool that was still
        // starting its workers, a short timeout would otherwise be over before the script began,
        // and a script is never started once its deadline has passed.
        const startClock = (): void => {
          deadline = Date.now() + this.config.timeout;
          endsAt = performance.now() + this.config.timeout;
        };
        startClock();
        stopTimer = atDeadline(
          () => ({ deadline, endsAt }),
          () => {
            context.aborted = true;
            context.abortController.abort();
            hostActivity.deadlinePassed();
          },
        );
        // Once more when the script itself starts. (That can be in a call of `vm`, which the engine may end: only the
        // numbers change there, and the timer looks at them when it comes)
        context.scriptStarts = startClock;
        // A promise rejection the script leaves unhandled must not end the host process (the
        // built-in adapters do this themselves; a host-supplied adapter may not)
        guardSandboxRejections();
        // Not with the worker pool: from this thread a script that waits in a worker looks the
        // same as one that keeps its worker busy, and the pool ends both itself, five seconds
        // after the deadline, by terminating the worker.
        const execution = asyncContexts.inScriptContext(() => adapter.execute<T>(transformedCode, context));
        const waits: Array<Promise<unknown>> = [execution];
        if (this.config.adapter !== 'worker_threads') waits.push(hostActivity.over.then(() => ONLY_WAITING));
        if (review) waits.push(review.halted);
        const outcome = await Promise.race(waits);

        // Clear timeout
        stopTimer?.();
        // Tool calls and host functions that had not settled when the execution was ended
        const pendingHostCalls = hostActivity.inFlight;
        hostActivity.close();
        // Nothing the script left behind runs while `post` reviews what it returned
        if (review) endExecution?.();

        if (outcome === ONLY_WAITING) {
          // Past the deadline, and the script is waiting: for something that is not the host's to
          // deliver, or for the host longer than `toolCallGraceMs`. The adapter's own promise
          // stays pending and is left behind; the script can do nothing more through this context
          // (every abort check refuses from the deadline on). When host calls were abandoned the
          // error says how many: they are still running, and the host may want to know before it
          // lets anybody repeat them.
          const timedOut: ExecutionResult<T> = {
            success: false,
            error: {
              ...(adapter.timeoutError ?? { name: 'VMExecutionError', code: 'VM_EXECUTION_ERROR' }),
              message: `Script execution timed out after ${this.config.timeout}ms`,
              ...(pendingHostCalls > 0 ? { data: { pendingHostCalls } } : {}),
            },
            stats: {
              ...stats,
              duration: Date.now() - startTime,
              endTime: Date.now(),
            },
            ...(scoringResult ? { scoringResult } : {}),
          };
          return review ? await review.finish(timedOut, stats) : timedOut;
        }
        let ended = outcome as ExecutionResult<T> | typeof REVIEW_HALTED;
        // The memory limit too can end a run that waits for the host, and so can the script's own checks: the error says how
        // many calls are still running
        if (ended !== REVIEW_HALTED && ended.error && pendingHostCalls > 0) {
          const { error } = ended;
          const timedOut = error.message === `Script execution timed out after ${this.config.timeout}ms`;
          if (timedOut || error.code === 'MEMORY_LIMIT_EXCEEDED') {
            ended = { ...ended, error: { ...error, data: { ...error.data, pendingHostCalls } } };
          }
        }
        const result = review ? await review.finish(ended, stats) : (ended as ExecutionResult<T>);

        // Include scoring result in successful execution
        if (scoringResult) {
          return { ...result, scoringResult };
        }

        return result;
      } catch (error: unknown) {
        // Clear timeout
        stopTimer?.();
        hostActivity.close();
        if (review) endExecution?.();
        // Disposed while the adapter was being created, or while the script waited for a worker
        if (error instanceof DisposedBeforeStartError || (!handedOver && isDisposed())) {
          return await endedBeforeStart();
        }

        const thrown = describeThrown(error);
        const failed: ExecutionResult<T> = {
          success: false,
          error: {
            name: thrown.name || 'ExecutionError',
            message: thrown.message || 'Unknown execution error',
            stack: thrown.stack,
            code: 'EXECUTION_ERROR',
          },
          stats: {
            ...stats,
            duration: Date.now() - startTime,
            endTime: Date.now(),
          },
        };
        return review ? await review.finish(failed, stats) : failed;
      }
    } catch (error: unknown) {
      const thrown = describeThrown(error);
      return {
        success: false,
        error: {
          name: thrown.name || 'EnclaveError',
          message: thrown.message || 'Unknown enclave error',
          stack: thrown.stack,
          code: 'ENCLAVE_ERROR',
        },
        stats: {
          ...stats,
          duration: Date.now() - startTime,
          endTime: Date.now(),
        },
      };
    } finally {
      // Whatever the script left behind can no longer reach the host (see `returned` above)
      endExecution?.();
    }
  }

  /**
   * Guard the member accesses whose key is only known at run time (see guardComputedMemberKeys):
   * the key is checked against the names this security level refuses before the access happens.
   *
   * @param code The validated, transformed code
   * @returns The code with every computed member key guarded
   */
  private applyComputedKeyGuard(code: string): string {
    // Mirror the runtime membrane's policy for this security level: refuse the same keys, and
    // yield undefined instead of throwing when the level does not throw on blocked access.
    const proxyConfig = this.config.secureProxyConfig;
    const blockedKeys = [...buildBlockedPropertiesFromConfig(proxyConfig)];
    if (blockedKeys.length === 0) {
      return code;
    }
    // Where the validator refuses a property by name (the reflection statics and the legacy
    // accessors of AgentScript), the guard refuses the same names under a key that is only
    // known at run time: one list for both. Not for a preset that allows those names when
    // they are written out.
    if (this.guardsReflectionKeys) {
      for (const name of AGENTSCRIPT_DISALLOWED_PROPERTIES) {
        if (!blockedKeys.includes(name)) blockedKeys.push(name);
      }
    }
    const throwOnBlocked = proxyConfig.throwOnBlocked ?? true;

    const parseModule = parseValidatedCode;

    const ast = parseModule(code);
    const { guardedCount } = guardComputedMemberKeys(ast, parseModule, { blockedKeys, throwOnBlocked });
    if (guardedCount === 0) {
      return code;
    }
    return generate(ast);
  }

  /**
   * Hand the writes that can change the size of an array to the runtime (see guardArrayWrites).
   *
   * @param code The validated, transformed code
   * @returns The code with those writes rewritten
   */
  private applyArrayWriteGuard(code: string): string {
    const ast = parseValidatedCode(code);
    // A write to a small literal index is left as it is where it cannot take an array past the
    // limit: below the number of slots the limit holds (the transform leaves at most 64)
    const slots = Math.floor((this.config.memoryLimit ?? 0) / ARRAY_ELEMENT_BYTES);
    const { guardedCount } = guardArrayWrites(ast, { unguardedBelow: slots });
    return guardedCount === 0 ? code : generate(ast);
  }

  /**
   * Whether the script may call the application synchronously (a console, a function or a getter from `globals`), now
   * or after an `await`. For that it has to name the console, an object or a function in `globals`, or the global object.
   */
  private mayCallHost(code: string): boolean {
    // (The transform writes `__safe_console`. An escape can stand for any name.)
    if (this.alwaysCallsHost || /console|globalThis|\bthis\b|\\u/.test(code)) return true;
    return Object.entries(this.config.globals ?? {}).some(
      ([name, value]) => (typeof value === 'object' || typeof value === 'function') && code.includes(name),
    );
  }

  /**
   * Insert cooperative deadline checks (see ./deadline-guard).
   *
   * @param code The validated, transformed code
   * @returns The code with a deadline check at the start of every function and loop body
   */
  private applyDeadlineGuard(code: string): string {
    const parseModule = parseValidatedCode;

    const ast = parseModule(code);
    const { guardedCount } = injectDeadlineChecks(
      ast,
      parseModule,
      this.accountsForArrays() && !!this.config.memoryLimit,
      // (An adapter of the host has a clock of its own, and the interpreter counts each step)
      this.sandboxAdapter === undefined,
    );
    if (guardedCount === 0) {
      return code;
    }
    return generate(ast);
  }

  /**
   * Whether the runtime the script will run in defines the array accounting helpers (see
   * ./realm-memory): the built-in VM adapters do, in process and in a worker. A host-supplied
   * adapter gets the code without the calls to them.
   */
  private accountsForArrays(): boolean {
    return this.sandboxAdapter === undefined;
  }

  /**
   * Apply memory tracking transforms to code
   *
   * Transforms concatenation operations to use __safe_concat for memory tracking.
   * This is used when memoryLimit is set but no sidecar is configured.
   *
   * @param code The code to transform
   * @returns The transformed code
   */
  private applyMemoryTrackingTransforms(code: string): string {
    // Parse the code into an AST
    const ast = parseValidatedCode(code);

    // Transform concatenation operations (a + b -> __safe_concat(a, b))
    // This allows the runtime to track memory allocations for string concatenation
    transformConcatenation(ast, { arraySpread: this.accountsForArrays() });

    // Transform template literals (`Hello ${name}` -> __safe_template(['Hello ', ''], name))
    // This also enables memory tracking for template string creation
    transformTemplateLiterals(ast);

    // f(...items), [a, ...rest] = items and x ** y go through the runtime too, which measures what they
    // would make (see ./realm-memory)
    if (this.accountsForArrays()) {
      transformLargeResults(ast);
      this.measureCopies(ast);
    }

    // Generate code from the transformed AST
    return generate(ast);
  }

  /** What the syntax of a script copies goes into the second memory total (see ./handed-over.transform). */
  private measureCopies(ast: acorn.Node): void {
    // A BigInt is written in the script, or comes from the host: a custom global, a tool result that is no JSON. Without
    // the validation or the names of the transforms a script has more ways to one (`BigInt64Array`, `globalThis[name]`)
    const fromHost = Object.keys(this.config.globals ?? {}).length > 0 || this.config.toolBridge?.mode === 'direct';
    const named = fromHost || namesBigInts(ast);
    const byOtherNames = !this.validateCode || !this.transformCode;
    measureHandedOver(ast, {
      bigInts: named || byOtherNames,
      named,
      patterns: byOtherNames,
      calls: this.transformCode,
    });
  }

  /**
   * Apply sidecar transforms to code
   *
   * Extracts large strings and transforms concatenation to use safe functions.
   *
   * @param code The code to transform
   * @param sidecar The sidecar to store extracted strings
   * @returns The transformed code
   */
  private applySidecarTransforms(code: string, sidecar: ReferenceSidecar): string {
    // Parse the code into an AST
    const ast = parseValidatedCode(code);

    // Extract large strings (if extraction threshold is set)
    if (this.referenceConfig?.extractionThreshold) {
      extractLargeStrings(ast, {
        threshold: this.referenceConfig.extractionThreshold,
        onExtract: (value) => keptOrStored(sidecar, value),
      });
    }

    // Transform concatenation operations (a + b -> __safe_concat(a, b))
    transformConcatenation(ast, { arraySpread: this.accountsForArrays() });

    // Transform template literals (`Hello ${name}` -> __safe_template(['Hello ', ''], name))
    transformTemplateLiterals(ast);

    if (this.config.memoryLimit && this.accountsForArrays()) {
      transformLargeResults(ast);
      this.measureCopies(ast);
    }

    // Generate code from the transformed AST
    return generate(ast);
  }

  /**
   * Get or create the sandbox adapter
   *
   * A host-supplied `sandboxAdapter` is used as is. Otherwise, when double VM is enabled
   * (default), the base adapter is wrapped
   * with a double VM layer that provides:
   * - Nested VM isolation (Parent VM + Inner VM)
   * - Enhanced tool call validation
   * - Suspicious pattern detection
   * - Defense-in-depth against VM escape attacks
   */
  private getAdapter(): Promise<SandboxAdapter> {
    if (this.sandboxAdapter) {
      return Promise.resolve(this.sandboxAdapter);
    }
    if (this.adapter) {
      return Promise.resolve(this.adapter);
    }

    // Executions that start before the adapter exists share one creation. Each of them used to
    // create its own: with worker threads that was one pool per execution, each with its warm
    // workers, and dispose() knew only the last one.
    if (!this.adapterCreation) {
      const creation: Promise<SandboxAdapter> = this.createAdapter().then(
        (adapter) => {
          if (this.adapterCreation === creation) {
            this.adapterCreation = undefined;
            this.adapter = adapter;
          } else {
            // dispose() was called while the adapter was being created
            adapter.dispose();
          }
          return adapter;
        },
        (error: unknown) => {
          if (this.adapterCreation === creation) {
            this.adapterCreation = undefined;
          }
          throw error;
        },
      );
      this.adapterCreation = creation;
    }
    return this.adapterCreation;
  }

  /**
   * Create the sandbox adapter this enclave is configured for (see {@link getAdapter}, which
   * keeps it)
   */
  private createAdapter(): Promise<SandboxAdapter> {
    const disposals = this.disposals;
    return createNativeSandboxAdapter({
      adapter: this.config.adapter,
      workerPoolConfig: this.config.workerPoolConfig,
      securityLevel: this.securityLevel,
      doubleVmConfig: this.doubleVmConfig,
      isDisposed: () => this.disposals !== disposals,
    });
  }

  /**
   * Get the current security level
   *
   * @returns The security level this enclave was configured with
   */
  getSecurityLevel(): SecurityLevel {
    return this.securityLevel;
  }

  /**
   * Get the effective configuration
   *
   * Useful for debugging and understanding what settings are active
   *
   * @returns A copy of the current configuration
   */
  getEffectiveConfig(): {
    securityLevel: SecurityLevel;
    timeout: number;
    maxIterations: number;
    maxToolCalls: number;
    sanitizeStackTraces: boolean;
    maxSanitizeDepth: number;
    maxSanitizeProperties: number;
    memoryLimit: number;
    realmGlobals: 'allowlist' | 'security-level';
  } {
    return {
      realmGlobals: this.realmGlobalAllowlist ? 'allowlist' : 'security-level',
      securityLevel: this.securityLevel,
      timeout: this.config.timeout,
      maxIterations: this.config.maxIterations,
      maxToolCalls: this.config.maxToolCalls,
      sanitizeStackTraces: this.config.sanitizeStackTraces,
      maxSanitizeDepth: this.config.maxSanitizeDepth,
      maxSanitizeProperties: this.config.maxSanitizeProperties,
      memoryLimit: this.config.memoryLimit,
    };
  }

  /**
   * The global names a script of this enclave may use: the AgentScript globals of the security
   * level, the enclave's runtime helpers, `console` when it is available, and the custom globals
   * and tool namespaces (each under its own name and its `__safe_` name).
   *
   * One list serves two purposes: the validator refuses every other free identifier, and with
   * `realmGlobals: 'allowlist'` the sandbox removes every other global from the script's realm.
   *
   * @param customAllowedGlobals Names of custom globals and tool namespaces, with their `__safe_` forms
   */
  private buildAllowedGlobals(customAllowedGlobals: string[]): string[] {
    // Get base globals from ast-guard based on security level
    // This ensures AST validation matches worker sandbox restrictions
    const securityLevelGlobals = getAgentScriptGlobals(this.securityLevel);

    // Additional enclave-specific globals (for memory transforms and parallel execution)
    const enclaveSpecificGlobals = [
      'parallel', // Parallel execution API
      '__safe_parallel', // Transformed parallel
      '__safe_concat', // Memory-safe string concatenation
      '__safe_template', // Memory-safe template literals
    ];

    // With a consoleHandler, console is allowed at every security level
    const consoleGlobals = this.consoleHandler ? ['console', '__safe_console'] : [];

    // Combine: security-level globals + enclave-specific + custom
    return [...securityLevelGlobals, ...enclaveSpecificGlobals, ...consoleGlobals, ...customAllowedGlobals];
  }

  /**
   * Create a validator based on the selected preset
   *
   * @param presetName The preset to use
   * @param customAllowedGlobals Custom globals to whitelist
   * @returns A configured JSAstValidator
   */
  private createValidator(
    presetName: AstPreset,
    customAllowedGlobals: string[],
    hostObjectGlobals: string[],
  ): JSAstValidator {
    const allAllowedGlobals = this.buildAllowedGlobals(customAllowedGlobals);

    switch (presetName) {
      case 'agentscript':
        // AgentScript preset with security-level-aware globals
        // Enable allowDynamicArrayFill when memoryLimit is configured
        // because runtime Array.prototype.fill patching provides protection
        return new JSAstValidator(
          createAgentScriptPreset({
            securityLevel: this.securityLevel,
            allowedGlobals: allAllowedGlobals,
            hostObjectGlobals,
            allowDynamicArrayFill: this.config.memoryLimit > 0,
          }),
        );

      case 'strict':
        // Other presets don't have allowedGlobals option - they use their own rules
        // Note: custom globals are still available at runtime, just not validated at AST level
        return new JSAstValidator(createStrictPreset());

      case 'secure':
        return new JSAstValidator(createSecurePreset());

      case 'standard':
        return new JSAstValidator(createStandardPreset());

      case 'permissive':
        return new JSAstValidator(createPermissivePreset());

      case 'babel':
        // Babel preset uses security level for all limits
        // Extends AgentScript preset with Babel.transform() support
        return new JSAstValidator(
          createBabelPreset({
            securityLevel: this.securityLevel,
            allowedGlobals: allAllowedGlobals,
            allowDynamicArrayFill: this.config.memoryLimit > 0,
          }),
        );

      default: {
        // TypeScript exhaustiveness check
        const _exhaustiveCheck: never = presetName;
        throw new Error(`Unknown preset: ${_exhaustiveCheck}`);
      }
    }
  }

  /**
   * Dispose the enclave and cleanup resources
   *
   * A run whose script has not started ends with the code `EXECUTION_ABORTED` and starts nothing.
   * The script of a run in progress has its further tool calls refused; a call the handler already
   * has may finish. The script itself is not interrupted, except in the enclave's own worker
   * threads, which end. A `sandboxAdapter` is the caller's and stays as it is.
   */
  dispose(): void {
    this.disposals++;
    // An adapter that is still being created is disposed as soon as it exists (see getAdapter)
    this.adapterCreation = undefined;
    if (this.adapter) {
      this.adapter.dispose();
      this.adapter = undefined;
    }
    this.scoringGate?.dispose();
  }

  /**
   * Get scoring gate statistics (if configured)
   */
  getScoringStats(): ReturnType<ScoringGate['getCacheStats']> | null {
    return this.scoringGate?.getCacheStats() ?? null;
  }

  /**
   * Format validation errors with line numbers and deduplication
   *
   * @param issues Array of validation issues
   * @returns Formatted error message string
   */
  private formatValidationErrors(issues: ValidationIssue[]): string {
    // Create unique key for each error to deduplicate
    const seen = new Set<string>();
    const uniqueErrors: string[] = [];

    for (const issue of issues) {
      // Build location string if available
      const locationStr = issue.location ? `:${issue.location.line}:${issue.location.column}` : '';

      // Create unique key for deduplication (code + message + location)
      const key = `${issue.code}|${issue.message}|${locationStr}`;

      if (!seen.has(key)) {
        seen.add(key);

        // Format: "CODE (line:col): message" or "CODE: message" if no location
        const formattedLocation = issue.location ? ` (line ${issue.location.line})` : '';
        // A message quotes the script (an identifier, a property name): cut what one issue
        // contributes, so that the text of a refusal is not in proportion to the script
        const text = String(issue.message);
        uniqueErrors.push(
          `${issue.code}${formattedLocation}: ${
            text.length > MAX_ISSUE_TEXT_LENGTH ? `${text.slice(0, MAX_ISSUE_TEXT_LENGTH)}...` : text
          }`,
        );
      }
    }

    const joined = uniqueErrors.join('\n');
    return joined.length > MAX_VALIDATION_MESSAGE_LENGTH
      ? `${joined.slice(0, MAX_VALIDATION_MESSAGE_LENGTH)}\n... (${uniqueErrors.length} issues in all)`
      : joined;
  }
}

function isSandboxAdapter(value: unknown): value is SandboxAdapter {
  const candidate = value as Partial<SandboxAdapter> | null;
  return (
    typeof candidate === 'object' &&
    candidate !== null &&
    typeof candidate.execute === 'function' &&
    typeof candidate.dispose === 'function'
  );
}

/**
 * Convenience function to create an enclave and run code in one step
 *
 * @param code AgentScript code to execute
 * @param options Enclave configuration options
 * @returns Execution result
 */
export async function runAgentScript<T = unknown>(
  code: string,
  options: CreateEnclaveOptions = {},
): Promise<ExecutionResult<T>> {
  const enclave = new Enclave(options);
  try {
    return await enclave.run<T>(code);
  } finally {
    enclave.dispose();
  }
}
