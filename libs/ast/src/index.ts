/**
 * @enclave-vm/ast - A static validator for JavaScript: parses a script and reports what its rules refuse
 *
 * @packageDocumentation
 */

// Core validator
export { JSAstValidator, DEFAULT_MAX_ISSUES } from './validator';

// Transformer
export { transformAst, generateCode, transformCode } from './transformer';

// AgentScript Transformer
export { transformAgentScript, isWrappedInMain, unwrapFromMain } from './agentscript-transformer';
export type { AgentScriptTransformConfig } from './agentscript-transformer';
export { readStatementMarker, takeStatementMarkers } from './statement-markers';
export type { StatementLocation } from './statement-markers';

// Interfaces and types
export type {
  ValidationRule,
  ValidationConfig,
  ValidationResult,
  ValidationContext,
  ValidationIssue,
  ValidationStats,
  SourceLocation,
  RuleConfig,
  TransformConfig,
  TransformMode,
  WhitelistedGlobals,
  PreScanConfig,
} from './interfaces';

export { ValidationSeverity } from './interfaces';

// Error classes
export {
  AstGuardError,
  ParseError,
  RuleConfigurationError,
  ConfigurationError,
  RuleNotFoundError,
  InvalidSourceError,
} from './errors';

// Built-in rules
export {
  DisallowedIdentifierRule,
  ForbiddenLoopRule,
  RequiredFunctionCallRule,
  UnreachableCodeRule,
  CallArgumentValidationRule,
  NoEvalRule,
  NoAsyncRule,
  NoGlobalAccessRule,
  ReservedPrefixRule,
  UnknownGlobalRule,
  NoUserDefinedFunctionsRule,
  NoCallTargetAssignmentRule,
  UnicodeSecurityRule,
  StaticCallTargetRule,
  NoRegexLiteralRule,
  NoRegexMethodsRule,
  NoComputedDestructuringRule,
  NoJsonCallbacksRule,
  AllowedSyntaxRule,
  AGENTSCRIPT_ALLOWED_NODE_TYPES,
} from './rules';

// Rule options types
export type { DisallowedIdentifierOptions } from './rules/disallowed-identifier.rule';
export type { ForbiddenLoopOptions } from './rules/forbidden-loop.rule';
export type { RequiredFunctionCallOptions } from './rules/required-function-call.rule';
export type {
  CallArgumentValidationOptions,
  FunctionArgumentConfig,
  ArgumentValidator,
} from './rules/call-argument-validation.rule';
export type { NoAsyncOptions } from './rules/no-async.rule';
export type { NoGlobalAccessOptions } from './rules/no-global-access.rule';
export type { ReservedPrefixOptions } from './rules/reserved-prefix.rule';
export type { UnknownGlobalOptions } from './rules/unknown-global.rule';
export type { NoUserDefinedFunctionsOptions } from './rules/no-user-functions.rule';
export type { StaticCallTargetOptions } from './rules/static-call-target.rule';
export type { NoRegexLiteralOptions } from './rules/no-regex-literal.rule';
export type { NoRegexMethodsOptions } from './rules/no-regex-methods.rule';
export type { NoComputedDestructuringOptions } from './rules/no-computed-destructuring.rule';
export type { NoJsonCallbacksOptions } from './rules/no-json-callbacks.rule';
export type { AllowedSyntaxOptions } from './rules/allowed-syntax.rule';

// Presets
export {
  PresetLevel,
  Presets,
  createPreset,
  createStrictPreset,
  createSecurePreset,
  createStandardPreset,
  createPermissivePreset,
  createAgentScriptPreset,
  // Security-level-aware globals for multi-layer defense
  AGENTSCRIPT_STRICT_GLOBALS,
  AGENTSCRIPT_SECURE_GLOBALS,
  AGENTSCRIPT_STANDARD_GLOBALS,
  AGENTSCRIPT_PERMISSIVE_GLOBALS,
  AGENTSCRIPT_DISALLOWED_IDENTIFIERS,
  AGENTSCRIPT_DISALLOWED_PROPERTIES,
  AGENTSCRIPT_BASE_GLOBALS, // Legacy alias for STRICT
  getAgentScriptGlobals,
  // Babel preset for TSX/JSX transformation
  createBabelPreset,
  getBabelConfig,
  BABEL_SECURITY_CONFIGS,
} from './presets';

export type {
  PresetOptions,
  AgentScriptOptions,
  SecurityLevel,
  BabelPresetOptions,
  BabelSecurityConfig,
} from './presets';

// Tool namespaces (`mail.list(args)` bindings that are plain `callTool()` calls)
export {
  normalizeToolNamespaces,
  MAX_TOOL_NAMESPACE_TOOL_NAME_LENGTH,
  TOOL_NAMESPACE_TOOL_NAME_PATTERN,
} from './tool-namespaces';
export type {
  ToolNamespaces,
  ToolNamespaceMethod,
  NormalizedToolNamespace,
  NormalizeToolNamespacesOptions,
} from './tool-namespaces';

// Lexical scopes of a parsed program (which declaration each identifier refers to)
export { analyzeScopes } from './utils/scope-analysis';
export type { ScopeAnalysis, ScopeBinding, ScopeReference, BindingKind } from './utils/scope-analysis';

// AgentScript tool descriptions for AI agents
export {
  AGENTSCRIPT_DESCRIPTION,
  AGENTSCRIPT_DESCRIPTION_SHORT,
  AGENTSCRIPT_DESCRIPTION_MEDIUM,
  AGENTSCRIPT_DESCRIPTION_FULL,
} from './agentscript-description';

// AST Transforms (for pass-by-reference support)
export {
  // String extraction
  extractLargeStrings,
  shouldExtract,
  // Concatenation transformation
  transformConcatenation,
  transformTemplateLiterals,
  // Import rewriting
  rewriteImports,
  isValidPackageName,
  isValidSubpath,
  // Computed member key runtime guard
  guardComputedMemberKeys,
  GUARD_KEY_FN,
  DEFAULT_GUARD_BLOCKED_KEYS,
  guardArrayWrites,
  ARRAY_WRITE_SET_FN,
  ARRAY_WRITE_SLOT_FN,
  // Operations that can make far more than they are given
  transformLargeResults,
} from './transforms';

export type { ArrayWriteGuardOptions, ArrayWriteGuardResult, LargeResultsTransformResult } from './transforms';

export type {
  StringExtractionConfig,
  StringExtractionResult,
  ConcatTransformConfig,
  ConcatTransformResult,
  ImportRewriteConfig,
  ImportRewriteResult,
  ComputedMemberGuardResult,
  ComputedMemberGuardOptions,
} from './transforms';

// Pre-Scanner (Layer 0 Defense)
export {
  PreScanner,
  preScan,
  isPreScanValid,
  MANDATORY_LIMITS,
  PRESCANNER_ERROR_CODES,
  PreScannerError,
  ReDoSError,
  BiDiAttackError,
  PreScannerErrors,
  ScanState,
  PRESCANNER_PRESETS,
  AGENTSCRIPT_PRESCANNER_CONFIG,
  STRICT_PRESCANNER_CONFIG,
  SECURE_PRESCANNER_CONFIG,
  STANDARD_PRESCANNER_CONFIG,
  PERMISSIVE_PRESCANNER_CONFIG,
  getPreScannerPreset,
  createPreScannerConfig,
  exceedsMandatoryLimit,
  clampToMandatoryLimit,
  // ReDoS analysis utilities
  REDOS_PATTERNS,
  REDOS_THRESHOLDS,
  analyzeForReDoS,
  calculateStarHeight,
  // BiDi attack detection
  BIDI_OVERRIDE_CHARS,
  ALL_BIDI_CHARS,
  INVISIBLE_CHARS,
  ALL_INVISIBLE_CHARS,
} from './pre-scanner';

export type {
  PreScannerOptions,
  PreScannerConfig,
  PartialPreScannerConfig,
  PreScannerPresetLevel,
  RegexMode,
  RegexAnalysisLevel,
  PreScannerErrorCode,
  PreScannerErrorDetails,
  PreScanIssueSeverity,
  PreScanIssue,
  DetectedRegex,
  PreScanStats,
  PreScanResult,
  MandatoryLimitKey,
  ReDoSAnalysisResult,
} from './pre-scanner';
