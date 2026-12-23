/**
 * AI Scoring Gate Types and Interfaces
 *
 * Core types for the semantic security scoring system that detects
 * attack patterns beyond what static AST validation can catch.
 *
 * @packageDocumentation
 */

import { normalizeToolNamespaces, type NormalizedToolNamespace, type ToolNamespaces } from '@enclave-vm/ast';

/**
 * Scorer implementation types
 *
 * - `disabled`: No scoring, pass-through mode (0ms latency)
 * - `rule-based`: Pure TypeScript rules, zero dependencies (~1ms latency)
 * - `local-llm`: The host's `customAnalyzer`, or a built-in keyword heuristic over the extracted
 *   features. A Hugging Face model is loaded at initialization when the optional dependency is
 *   installed (downloaded on first use), but no score is computed from it.
 * - `external-api`: External API-based scoring (~100ms latency, best detection)
 * - `progressive`: Fast rule-based check, escalate to a detailed scorer if suspicious
 */
export type ScorerType = 'disabled' | 'rule-based' | 'local-llm' | 'external-api' | 'progressive';

/**
 * Scoring strategy types
 *
 * - `single`: Use a single scorer (legacy behavior)
 * - `progressive`: Fast check first, escalate to detailed if suspicious
 */
export type ScoringStrategy = 'single' | 'progressive';

/**
 * Risk level classification
 */
export type RiskLevel = 'none' | 'low' | 'medium' | 'high' | 'critical';

/**
 * Categories of sensitive data that may be accessed
 */
export type SensitiveCategory =
  | 'authentication' // password, token, secret, apiKey
  | 'pii' // email, ssn, phone, creditCard
  | 'financial' // bankAccount, routing
  | 'internal'; // __internal, _private

/**
 * Rule IDs for detection rules
 */
export type RuleId =
  | 'SENSITIVE_FIELD' // Queries password/token/secret fields
  | 'EXCESSIVE_LIMIT' // limit > 10,000
  | 'WILDCARD_QUERY' // query="*" or filter={}
  | 'LOOP_TOOL_CALL' // callTool inside for/for-of
  | 'EXFIL_PATTERN' // list→send or query→export sequence
  | 'EXTREME_VALUE' // numeric arg > 1,000,000
  | 'DYNAMIC_TOOL' // Variable tool name (not static)
  | 'BULK_OPERATION'; // Tool name contains bulk/batch/all

/**
 * Individual tool call extracted from the code
 */
export interface ExtractedToolCall {
  /**
   * The tool name (e.g., 'users:list', 'billing:getInvoices')
   */
  toolName: string;

  /**
   * Whether the tool name is a static string literal
   * Dynamic tool names are more suspicious
   */
  isStaticName: boolean;

  /**
   * Keys of arguments passed to the tool
   */
  argumentKeys: string[];

  /**
   * String literals found in arguments
   */
  stringLiterals: string[];

  /**
   * Numeric literals found in arguments
   */
  numericLiterals: number[];

  /**
   * Whether this call is inside a loop
   */
  insideLoop: boolean;

  /**
   * How deeply nested in loops (0 = not in loop)
   */
  loopDepth: number;

  /**
   * Source location for debugging
   */
  location: { line: number; column: number };
}

/**
 * Pattern signals extracted from the code
 */
export interface PatternSignals {
  /**
   * Total number of tool calls in the code
   */
  totalToolCalls: number;

  /**
   * Number of unique tools called
   */
  uniqueToolsCount: number;

  /**
   * Tool names that are called inside loops (fan-out risk)
   */
  toolsInLoops: string[];

  /**
   * Maximum loop nesting depth
   */
  maxLoopNesting: number;

  /**
   * Sequence of tool calls in order (for exfiltration detection)
   * Only includes static tool names
   */
  toolSequence: string[];

  /**
   * Whether the code iterates over tool results
   */
  iteratesOverToolResults: boolean;
}

/**
 * Numeric signals extracted from the code
 */
export interface NumericSignals {
  /**
   * Maximum limit/pageSize value found
   */
  maxLimit: number;

  /**
   * Maximum string length in arguments
   */
  maxStringLength: number;

  /**
   * Tool call density (calls per line)
   */
  toolCallDensity: number;

  /**
   * Computed fan-out risk score (0-100)
   */
  fanOutRisk: number;
}

/**
 * Sensitive field access detected in the code
 */
export interface SensitiveAccess {
  /**
   * Field names that may contain sensitive data
   */
  fieldsAccessed: string[];

  /**
   * Categories of sensitive data that may be accessed
   */
  categories: SensitiveCategory[];
}

/**
 * Metadata about the feature extraction
 */
export interface ExtractionMeta {
  /**
   * Time taken to extract features in milliseconds
   */
  extractionTimeMs: number;

  /**
   * SHA-256 hash of the code (for caching)
   */
  codeHash: string;

  /**
   * Number of lines in the code
   */
  lineCount: number;
}

/**
 * Complete features extracted from code for scoring
 */
export interface ExtractedFeatures {
  /**
   * Individual tool calls extracted
   */
  toolCalls: ExtractedToolCall[];

  /**
   * Pattern-based signals
   */
  patterns: PatternSignals;

  /**
   * Numeric signals
   */
  signals: NumericSignals;

  /**
   * Sensitive data access detection
   */
  sensitive: SensitiveAccess;

  /**
   * Extraction metadata
   */
  meta: ExtractionMeta;
}

/**
 * Individual risk signal from a scorer
 */
export interface RiskSignal {
  /**
   * Rule identifier
   */
  id: RuleId | string;

  /**
   * Risk score contribution (0-100)
   */
  score: number;

  /**
   * Human-readable description
   */
  description: string;

  /**
   * Risk level
   */
  level: RiskLevel;

  /**
   * Additional context data
   */
  context?: Record<string, unknown>;
}

/**
 * Result from a scorer
 */
export interface ScoringResult {
  /**
   * Total risk score (0-100)
   */
  totalScore: number;

  /**
   * Overall risk level
   */
  riskLevel: RiskLevel;

  /**
   * Individual risk signals
   */
  signals: RiskSignal[];

  /**
   * Time taken to score in milliseconds
   */
  scoringTimeMs: number;

  /**
   * Scorer that produced this result
   */
  scorerType: ScorerType;
}

/**
 * Result from the scoring gate evaluation
 */
export interface ScoringGateResult {
  /**
   * Whether execution is allowed
   */
  allowed: boolean;

  /**
   * Whether a warning was triggered (score >= warnThreshold but < blockThreshold)
   */
  warned?: boolean;

  /**
   * Total risk score (0-100)
   */
  totalScore?: number;

  /**
   * Overall risk level
   */
  riskLevel?: RiskLevel;

  /**
   * Individual risk signals
   */
  signals?: RiskSignal[];

  /**
   * Human-readable reason for the decision
   */
  reason?: string;

  /**
   * Total evaluation time in milliseconds
   */
  latencyMs: number;

  /**
   * Whether the result was served from cache
   */
  cached: boolean;

  /**
   * Feature extraction time (if not cached)
   */
  extractionTimeMs?: number;

  /**
   * Scoring time (if not cached)
   */
  scoringTimeMs?: number;
}

/**
 * Configuration for VectoriaDB-based similarity scoring
 *
 * Requires the `vectoriadb` package to be installed:
 * ```bash
 * npm install vectoriadb
 * ```
 * See: https://github.com/agentfront/vectoriadb
 *
 * @breaking v2.x removed the `indexPath` option. VectoriaDB v2.x handles persistence
 * via storage adapters (MemoryStorageAdapter, FileStorageAdapter, RedisStorageAdapter)
 * instead of loadIndex(). If you need to persist patterns, use VectoriaDB's
 * saveToStorage() API directly.
 *
 * @example
 * ```typescript
 * const config: VectoriaConfigForScoring = {
 *   threshold: 0.85,    // Match threshold
 *   topK: 5,            // Return top 5 matches
 *   modelName: 'Xenova/all-MiniLM-L6-v2',
 * };
 * ```
 */
export interface VectoriaConfigForScoring {
  /**
   * Similarity threshold (0-1) for considering a match
   * @default 0.85
   */
  threshold?: number;

  /**
   * Top K results to consider
   * @default 5
   */
  topK?: number;

  /**
   * Model for embeddings
   * @default Uses the modelId from LocalLlmConfig or 'Xenova/all-MiniLM-L6-v2'
   */
  modelName?: string;
}

/**
 * Custom analyzer interface for extending LocalLlmScorer
 *
 * Developers can implement this interface to provide custom scoring logic
 * using external LLMs, static analyzers, or other tools.
 *
 * @example
 * ```typescript
 * const myAnalyzer: CustomAnalyzer = {
 *   async analyze(prompt, features) {
 *     const response = await fetch('https://my-llm-api.com/analyze', {
 *       method: 'POST',
 *       body: JSON.stringify({ prompt, features }),
 *     });
 *     const result = await response.json();
 *     return { score: result.riskScore, signals: result.signals };
 *   }
 * };
 * ```
 */
export interface CustomAnalyzer {
  /**
   * Analyze the prompt and features to produce risk signals
   *
   * @param prompt - Text representation of the code features
   * @param features - Extracted features from the code
   * @returns Score (0-100) and risk signals
   */
  analyze(
    prompt: string,
    features: ExtractedFeatures,
  ): Promise<{
    score: number;
    signals: RiskSignal[];
  }>;

  /**
   * Optional initialization (e.g., connect to external service)
   */
  initialize?(): Promise<void>;

  /**
   * Optional cleanup
   */
  dispose?(): void;
}

/**
 * Configuration for local LLM scorer
 */
export interface LocalLlmConfig {
  /**
   * Model name of the VectoriaDB index in similarity mode (unless `vectoriaConfig.modelName` is set)
   * @example 'Xenova/all-MiniLM-L6-v2'
   */
  modelId: 'Xenova/codebert-base' | 'Xenova/all-MiniLM-L6-v2' | string;

  /**
   * Scoring mode
   * - classification: the score is the `customAnalyzer`'s; without one, the rule-based scorer
   *   (`fallbackToRules`, the default) or the keyword heuristic (`fallbackToRules: false`).
   * - similarity: additionally searches a VectoriaDB index, which is created empty, so the score
   *   is the `customAnalyzer`'s or, without one, always the keyword heuristic's. Without an
   *   analyzer the two modes can therefore score the same script differently.
   * @default 'classification'
   */
  mode?: 'classification' | 'similarity';

  /** @deprecated No effect: the scorer loads no model */
  cacheDir?: string;

  /**
   * Configuration for similarity mode (VectoriaDB)
   * Required when mode='similarity'
   *
   * Requires the `vectoriadb` package to be installed:
   * ```bash
   * npm install vectoriadb
   * ```
   */
  vectoriaConfig?: VectoriaConfigForScoring;

  /**
   * Without a custom analyzer: in classification mode only, score with the rule-based scorer
   * instead of the keyword heuristic (similarity mode keeps the heuristic). With one: the answer
   * when it fails.
   * @default true
   */
  fallbackToRules?: boolean;

  /** @deprecated No effect: the scorer loads no model */
  modelDir?: string;

  /**
   * @deprecated Not used in new implementation
   */
  quantization?: 'int4' | 'int8' | 'fp16';

  /**
   * @deprecated Not used in new implementation
   */
  maxTokens?: number;

  /**
   * Custom analyzer for external LLM or static code analysis
   *
   * If provided, this analyzer will be used instead of the built-in
   * heuristic-based analysis.
   *
   * @example
   * ```typescript
   * const scorer = new LocalLlmScorer({
   *   modelId: 'Xenova/all-MiniLM-L6-v2',
   *   customAnalyzer: {
   *     async analyze(prompt, features) {
   *       const response = await myExternalLLM.score(prompt);
   *       return { score: response.score, signals: response.signals };
   *     }
   *   }
   * });
   * ```
   */
  customAnalyzer?: CustomAnalyzer;

  /**
   * How long one call of `customAnalyzer.analyze` may take, in milliseconds (1 to 2147483647). An
   * analyzer that has not answered by then has failed, like one that throws: the rule-based scorer
   * answers for it, or with `fallbackToRules: false` `failOpen` of the gate decides about the script.
   * `customAnalyzer.initialize` has no limit.
   * @default 5000
   */
  timeoutMs?: number;
}

/**
 * Configuration for external API scorer
 */
export interface ExternalApiConfig {
  /**
   * API endpoint URL
   * @example 'https://api.example.com/score'
   */
  endpoint: string;

  /**
   * API key for authentication (sent as Bearer token)
   */
  apiKey?: string;

  /**
   * Request timeout in milliseconds
   * @default 5000
   */
  timeoutMs?: number;

  /**
   * Additional headers to include in requests
   */
  headers?: Record<string, string>;

  /**
   * Number of retries on failure
   * @default 1
   */
  retries?: number;
}

/**
 * Configuration for progressive scoring strategy
 *
 * Fast rule-based check first, escalate to detailed ML scoring
 * if the initial score exceeds the escalation threshold.
 */
export interface ProgressiveScoringConfig {
  /**
   * Strategy type identifier
   */
  strategy: 'progressive';

  /**
   * Fast initial scorer configuration (always rule-based)
   */
  fast: {
    type: 'rule-based';
    customRules?: Record<string, number>;
  };

  /**
   * Detailed follow-up scorer configuration
   */
  detailed: {
    type: 'local-llm' | 'external-api';
    localLlm?: LocalLlmConfig;
    externalApi?: ExternalApiConfig;
  };

  /**
   * Score threshold to trigger detailed scoring
   * If fast scorer returns >= this value, detailed scorer runs
   * @default 30
   */
  escalationThreshold?: number;

  /**
   * How to combine fast and detailed scores
   * - 'replace': Use detailed score only
   * - 'max': Use higher of the two scores
   * - 'avg': Average of both scores
   * @default 'max'
   */
  combination?: 'replace' | 'max' | 'avg';
}

/**
 * Default values for progressive scoring
 */
export const DEFAULT_PROGRESSIVE_CONFIG = {
  escalationThreshold: 30,
  combination: 'max' as const,
};

/**
 * Configuration for scoring cache
 */
export interface ScoringCacheConfig {
  /**
   * Whether caching is enabled
   * @default true
   */
  enabled: boolean;

  /**
   * Cache entry time-to-live in milliseconds
   * @default 300000 (5 minutes)
   */
  ttlMs?: number;

  /**
   * Maximum number of cached entries
   * @default 1000
   */
  maxEntries?: number;
}

/**
 * Configuration for the scoring gate
 *
 * Supports two configuration styles:
 * 1. Legacy single-scorer mode: Use `scorer` property
 * 2. Progressive mode: Use `scoring` property with ProgressiveScoringConfig
 *
 * @example
 * // Legacy single-scorer mode
 * { scorer: 'rule-based', blockThreshold: 70 }
 *
 * @example
 * // Progressive mode
 * {
 *   scoring: {
 *     strategy: 'progressive',
 *     fast: { type: 'rule-based' },
 *     detailed: { type: 'local-llm', localLlm: { modelId: 'Xenova/codebert-base' } },
 *     escalationThreshold: 30
 *   },
 *   blockThreshold: 70
 * }
 */
export interface ScoringGateConfig {
  /**
   * Scorer mode to use (legacy single-scorer mode)
   * Mutually exclusive with `scoring` property
   * @default 'disabled'
   */
  scorer?: ScorerType;

  /**
   * Progressive scoring configuration (new mode)
   * Mutually exclusive with `scorer` property
   * Takes precedence over `scorer` if both are provided
   */
  scoring?: ProgressiveScoringConfig;

  /**
   * Score threshold for blocking execution (0-100)
   * Scripts with scores >= this value will be blocked
   * @default 70
   */
  blockThreshold?: number;

  /**
   * Score threshold for warning (0-100)
   * Scripts with scores >= this value (and below `blockThreshold`) run, with `warned` set in the
   * result. The gate writes to the console only with `verbose`.
   * @default 40
   */
  warnThreshold?: number;

  /**
   * Configuration for local LLM scorer
   * Required when scorer='local-llm'
   */
  localLlm?: LocalLlmConfig;

  /**
   * Configuration for external API scorer
   * Required when scorer='external-api'
   */
  externalApi?: ExternalApiConfig;

  /**
   * Cache configuration
   */
  cache?: ScoringCacheConfig;

  /**
   * Behavior on scoring errors
   *
   * - true (fail-open): Allow execution if scoring fails
   * - false (fail-closed): Block execution if scoring fails
   *
   * A scoring error is anything that keeps the configured scorer from giving its answer: code
   * the feature extractor cannot parse, a scorer that throws, and in progressive mode a detailed
   * stage that fails or is missing once the fast score called for it. With `failOpen: false`
   * each of these blocks the script; with `failOpen: true` the script runs, and `reason` of the
   * result says why. In progressive mode a detailed stage that fails leaves the fast score to
   * decide, and the result has no reason for it.
   *
   * @default true
   */
  failOpen?: boolean;

  /**
   * Scores for the rules of the rule-based scorer, by rule id (see `RuleId`): the base score a
   * rule contributes when it fires, instead of the built-in one. Values are clamped to 0-100;
   * 0 turns a rule off. Ids that are not rule ids, and values that are not numbers, are ignored.
   *
   * @example { EXFIL_PATTERN: 100, BULK_OPERATION: 0 }
   */
  customRules?: Record<string, number>;

  /**
   * The tool namespaces of the sandbox whose scripts are scored (the `toolNamespaces` of the
   * enclave). A call of a namespace method, `mail.send(args)`, is scored as the tool call it
   * stands for, `callTool('mail.send', args)`. Without this the gate only sees `callTool`.
   */
  toolNamespaces?: ToolNamespaces | ReadonlyArray<NormalizedToolNamespace>;

  /**
   * Log detailed scoring information
   * @default false
   */
  verbose?: boolean;
}

/**
 * Default scoring gate configuration
 */
export const DEFAULT_SCORING_CONFIG: Required<
  Pick<ScoringGateConfig, 'blockThreshold' | 'warnThreshold' | 'failOpen' | 'verbose'>
> & {
  cache: Required<ScoringCacheConfig>;
} = {
  blockThreshold: 70,
  warnThreshold: 40,
  failOpen: true,
  verbose: false,
  cache: {
    enabled: true,
    ttlMs: 300000, // 5 minutes
    maxEntries: 1000,
  },
};

/**
 * Normalized internal configuration used by ScoringGate
 * This is the result of normalizing ScoringGateConfig
 */
export interface NormalizedScoringConfig {
  /**
   * The effective scorer type
   */
  scorerType: ScorerType;

  /**
   * Validated tool namespaces whose method calls are scored as tool calls (empty when none)
   */
  toolNamespaces: ReadonlyArray<NormalizedToolNamespace>;

  /**
   * Progressive config if using progressive strategy
   */
  progressiveConfig?: ProgressiveScoringConfig;

  /**
   * Block threshold
   */
  blockThreshold: number;

  /**
   * Warn threshold
   */
  warnThreshold: number;

  /**
   * Fail-open behavior
   */
  failOpen: boolean;

  /**
   * Verbose logging
   */
  verbose: boolean;

  /**
   * Cache configuration
   */
  cache: Required<ScoringCacheConfig>;

  /**
   * Local LLM configuration (from direct config or progressive)
   */
  localLlm?: LocalLlmConfig;

  /**
   * External API configuration (from direct config or progressive)
   */
  externalApi?: ExternalApiConfig;

  /**
   * Custom rules for rule-based scorer
   */
  customRules?: Record<string, number>;
}

/**
 * Normalize a ScoringGateConfig to NormalizedScoringConfig
 *
 * Handles both legacy single-scorer mode and new progressive mode,
 * producing a consistent internal representation.
 *
 * @param config - User-provided configuration
 * @returns Normalized configuration for internal use
 */
export function normalizeScoringConfig(config: ScoringGateConfig): NormalizedScoringConfig {
  // Determine scorer type: progressive config takes precedence
  let scorerType: ScorerType;
  let progressiveConfig: ProgressiveScoringConfig | undefined;
  let localLlm = config.localLlm;
  let externalApi = config.externalApi;
  let customRules = config.customRules;

  if (config.scoring) {
    // New progressive mode
    scorerType = 'progressive';
    progressiveConfig = config.scoring;

    // Extract nested configs from progressive
    if (progressiveConfig.detailed.localLlm) {
      localLlm = progressiveConfig.detailed.localLlm;
    }
    if (progressiveConfig.detailed.externalApi) {
      externalApi = progressiveConfig.detailed.externalApi;
    }
    if (progressiveConfig.fast.customRules) {
      customRules = { ...customRules, ...progressiveConfig.fast.customRules };
    }
  } else {
    // Legacy single-scorer mode
    scorerType = config.scorer ?? 'disabled';
  }

  // Namespaces as a host writes them are validated and normalized like the enclave does it;
  // a list is taken as normalized already (the enclave passes its own)
  const toolNamespaces: ReadonlyArray<NormalizedToolNamespace> = Array.isArray(config.toolNamespaces)
    ? (config.toolNamespaces as ReadonlyArray<NormalizedToolNamespace>)
    : normalizeToolNamespaces(config.toolNamespaces as ToolNamespaces | undefined);

  return {
    scorerType,
    toolNamespaces,
    progressiveConfig,
    blockThreshold: config.blockThreshold ?? DEFAULT_SCORING_CONFIG.blockThreshold,
    warnThreshold: config.warnThreshold ?? DEFAULT_SCORING_CONFIG.warnThreshold,
    failOpen: config.failOpen ?? DEFAULT_SCORING_CONFIG.failOpen,
    verbose: config.verbose ?? DEFAULT_SCORING_CONFIG.verbose,
    cache: {
      enabled: config.cache?.enabled ?? DEFAULT_SCORING_CONFIG.cache.enabled,
      ttlMs: config.cache?.ttlMs ?? DEFAULT_SCORING_CONFIG.cache.ttlMs,
      maxEntries: config.cache?.maxEntries ?? DEFAULT_SCORING_CONFIG.cache.maxEntries,
    },
    localLlm,
    externalApi,
    customRules,
  };
}

/**
 * Thresholds for various detection rules
 */
export const RULE_THRESHOLDS = {
  /**
   * Limit value considered excessive
   */
  EXCESSIVE_LIMIT: 10000,

  /**
   * Numeric value considered extreme
   */
  EXTREME_VALUE: 1000000,

  /**
   * Minimum tool calls to consider high density
   */
  HIGH_DENSITY_CALLS: 5,

  /**
   * Fan-out risk threshold
   */
  HIGH_FAN_OUT: 3,
} as const;
