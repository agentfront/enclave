/**
 * Regex detection and ReDoS analysis for the pre-scanner.
 * Detects regex literals and analyzes them for catastrophic backtracking.
 *
 * @module pre-scanner/checks/regex-check
 */

import type { PreScannerConfig } from '../config';
import type { ScanState } from '../scan-state';
import { PRESCANNER_ERROR_CODES } from '../errors';
import { findOverlappingQuantifiers } from './quantifier-overlap';

/**
 * ReDoS pattern types and their vulnerability scores
 */
export const REDOS_PATTERNS = {
  /** Nested quantifiers: (a+)+ */
  NESTED_QUANTIFIER: { name: 'nested_quantifier', baseScore: 90 },
  /** Overlapping alternation: (a|a)+ */
  OVERLAPPING_ALTERNATION: { name: 'overlapping_alternation', baseScore: 80 },
  /** Greedy backtracking: (.*a)+ */
  GREEDY_BACKTRACKING: { name: 'greedy_backtracking', baseScore: 75 },
  /** Multiple greedy: .*.*  */
  MULTIPLE_GREEDY: { name: 'multiple_greedy', baseScore: 70 },
  /** Repetition inside star: (a{2,})+ */
  REPETITION_IN_STAR: { name: 'repetition_in_star', baseScore: 85 },
  /** Star inside repetition: (a+){2,} */
  STAR_IN_REPETITION: { name: 'star_in_repetition', baseScore: 85 },
  /**
   * Overlapping character classes: [a-z]+[a-z]+
   * @deprecated No longer reported: `OVERLAPPING_QUANTIFIERS` covers it, for classes that share a character (above
   * U+007F, characters are kept in two buckets, so two classes there may be reported without sharing one).
   */
  OVERLAPPING_CLASSES: { name: 'overlapping_classes', baseScore: 50 },
  /**
   * Adjacent quantifiers that can match the same character: \s+.+, [^<(]+?\s*, \w+_\w+.
   * Quadratic, like the other polynomial types: above OVERLAPPING_CLASSES because the shared character
   * is checked, below MULTIPLE_GREEDY so that `.*x.*` keeps its name, and below BLOCK so that the
   * pre-scanner warns on it at the `polynomial` level (STANDARD) instead of refusing the script.
   */
  OVERLAPPING_QUANTIFIERS: { name: 'overlapping_quantifiers', baseScore: 60 },
} as const;

/**
 * Thresholds for ReDoS detection
 */
export const REDOS_THRESHOLDS = {
  /** Block immediately - critical vulnerability */
  BLOCK: 80,
  /** Warn but allow - suspicious pattern */
  WARN: 50,
  /** Safe - no detected issues */
  SAFE: 0,
} as const;

/**
 * JavaScript keywords that can be followed by a regex literal.
 * These keywords complete a statement or expression, so / after them is a regex, not division.
 */
const REGEX_KEYWORD_PREFIXES = new Set([
  'return',
  'throw',
  'case',
  'typeof',
  'void',
  'delete',
  'in',
  'instanceof',
  'new',
  'yield',
  'await',
  'else',
  'do',
]);

/**
 * Keywords whose parenthesized condition is followed by a statement: a `/` after the closing
 * parenthesis starts a regex, not a division.
 */
const CONDITION_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

/**
 * Result of ReDoS analysis for a single pattern
 */
export interface ReDoSAnalysisResult {
  /** The analyzed pattern */
  pattern: string;
  /** Is the pattern vulnerable? */
  vulnerable: boolean;
  /** Vulnerability score (0-100) */
  score: number;
  /** Type of vulnerability detected */
  vulnerabilityType?: string;
  /** Human-readable explanation */
  explanation?: string;
}

/**
 * Detect regex literals in source code.
 * This uses a simplified heuristic approach that may have false positives/negatives
 * but is safe for security purposes (may block valid code, won't allow attacks).
 *
 * @param source - The source code to scan
 * @param config - Pre-scanner configuration
 * @param state - Scan state for recording issues
 */
export function detectRegexLiterals(source: string, config: PreScannerConfig, state: ScanState): void {
  // If regex mode is 'allow', skip detection entirely
  if (config.regexMode === 'allow') {
    return;
  }

  const regexes = findRegexLiterals(source);

  // Where literals are blocked, the first one is what is reported: the count limit is for the
  // modes that allow some (a preset that blocks has a count of 0, which would otherwise answer
  // "too many" for a script that may have none)
  if (config.regexMode === 'block') {
    const first = regexes[0];
    if (first !== undefined) {
      state.reportFatalError({
        code: PRESCANNER_ERROR_CODES.REGEX_BLOCKED,
        message: `Regex literals are blocked in this security mode: /${truncate(first.pattern, 50)}/`,
        position: first.position,
        line: first.line,
        data: { pattern: first.pattern },
      });
    }
    return;
  }

  // Check regex count limit
  const maxCount = config.maxRegexCount ?? 20;
  if (regexes.length > maxCount) {
    state.reportFatalError({
      code: PRESCANNER_ERROR_CODES.REGEX_COUNT_EXCEEDED,
      message: `Number of regex literals (${regexes.length}) exceeds maximum allowed (${maxCount})`,
      data: { actual: regexes.length, limit: maxCount },
    });
    return;
  }

  // Process each regex
  for (const regex of regexes) {
    // Check regex length
    const maxLength = config.maxRegexLength ?? 200;
    if (regex.pattern.length > maxLength) {
      state.reportFatalError({
        code: PRESCANNER_ERROR_CODES.REGEX_TOO_LONG,
        message: `Regex pattern length (${regex.pattern.length}) exceeds maximum allowed (${maxLength})`,
        position: regex.position,
        data: { actual: regex.pattern.length, limit: maxLength },
      });
      return;
    }

    // Analyze for ReDoS (in 'analyze' mode)
    const analysis = analyzeForReDoS(regex.pattern, config.regexAnalysisLevel ?? 'catastrophic', regex.flags);

    // Record the detected regex
    state.addRegex({
      pattern: regex.pattern,
      flags: regex.flags,
      position: regex.position,
      line: regex.line,
      vulnerabilityScore: analysis.score,
      vulnerabilityType: analysis.vulnerabilityType,
    });

    // Report based on score
    if (analysis.score >= REDOS_THRESHOLDS.BLOCK) {
      state.reportFatalError({
        code: PRESCANNER_ERROR_CODES.REGEX_REDOS_DETECTED,
        message: `ReDoS vulnerability detected: ${analysis.vulnerabilityType} in /${truncate(regex.pattern, 50)}/`,
        position: regex.position,
        line: regex.line,
        data: {
          pattern: regex.pattern,
          score: analysis.score,
          type: analysis.vulnerabilityType,
          explanation: analysis.explanation,
        },
      });
      return;
    } else if (analysis.score >= REDOS_THRESHOLDS.WARN) {
      state.reportWarning({
        code: PRESCANNER_ERROR_CODES.REGEX_REDOS_DETECTED,
        message: `Suspicious regex pattern: ${analysis.vulnerabilityType} in /${truncate(regex.pattern, 50)}/`,
        position: regex.position,
        line: regex.line,
        data: {
          pattern: regex.pattern,
          score: analysis.score,
          type: analysis.vulnerabilityType,
        },
      });
    }
  }
}

/**
 * Find regex literals in source code.
 * Returns position, line, pattern, and flags for each.
 */
export function findRegexLiterals(source: string): Array<{
  pattern: string;
  flags: string;
  position: number;
  end: number;
  line: number;
}> {
  const results: Array<{ pattern: string; flags: string; position: number; end: number; line: number }> = [];
  // What was read while the end of a literal was looked for (see tryParseRegex)
  let read: Uint8Array | undefined;

  let inString: string | null = null;
  let inTemplateString = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  let line = 1;

  // Track context to distinguish regex from division
  // (In an object, so that its assignments in flushIdentifier are seen by the type checker.)
  const token: { last: 'operator' | 'identifier' | 'number' | 'close' | 'other' } = { last: 'other' };
  // Buffer for tracking identifier/keyword being scanned
  let identifierBuffer = '';
  // The identifier last completed, and whether the one being scanned follows a `.` (a property
  // name, never a keyword)
  let lastIdentifier = '';
  let lastIdentifierStartedStatement = false;
  let identifierAfterDot = false;
  let identifierStartedStatement = false;
  let exportStatementPrefix = false;
  let lastPunctuation = '';
  let statementStart = true;
  // A case expression may contain object literals, ternaries, or even nested switch blocks.
  // Only the colon at the case keyword's own nesting depth ends that case expression.
  const pendingCases: Array<{ parenDepth: number; braceDepth: number; bracketDepth: number }> = [];
  const pendingFunctions: Array<{
    parenDepth: number;
    braceDepth: number;
    bracketDepth: number;
    expression: boolean;
    paramsClosed: boolean;
  }> = [];
  const pendingClasses: Array<{ parenDepth: number; braceDepth: number; bracketDepth: number; expression: boolean }> =
    [];
  let pendingLabel = false;
  let ternaryDepth = 0;
  let statementColon = false;
  let pendingArrowBody = false;
  // For each open parenthesis: whether it holds the condition of if/while/for/with
  const parens: boolean[] = [];
  // Brace depth, and the depths at which a template interpolation `${` was opened: its code is
  // scanned like any code, up to its closing brace
  let braceDepth = 0;
  let bracketDepth = 0;
  const templateBraces: number[] = [];
  // A closing object literal is a value (so a following slash divides); a closing statement
  // block can be followed by a regex literal that starts the next statement.
  const expressionBraces: boolean[] = [];
  // An arrow or function-expression body is a statement block inside, but a value outside.
  const valueBodyBraces: boolean[] = [];

  const flushIdentifier = (): void => {
    if (!identifierBuffer) return;
    const keyword = !identifierAfterDot && REGEX_KEYWORD_PREFIXES.has(identifierBuffer);
    const caseKeyword = !identifierAfterDot && (identifierBuffer === 'case' || identifierBuffer === 'default');
    pendingLabel = identifierStartedStatement && !keyword && !caseKeyword && !identifierAfterDot;
    if (caseKeyword && identifierStartedStatement) {
      pendingCases.push({ parenDepth: parens.length, braceDepth, bracketDepth });
    }
    if (!identifierAfterDot && identifierBuffer === 'function') {
      const declaration =
        identifierStartedStatement ||
        (lastIdentifier === 'async' && lastIdentifierStartedStatement) ||
        exportStatementPrefix;
      pendingFunctions.push({
        parenDepth: parens.length,
        braceDepth,
        bracketDepth,
        expression: !declaration,
        paramsClosed: false,
      });
      exportStatementPrefix = false;
    } else if (!identifierAfterDot && identifierBuffer === 'class') {
      pendingClasses.push({
        parenDepth: parens.length,
        braceDepth,
        bracketDepth,
        expression: !identifierStartedStatement && !exportStatementPrefix,
      });
      exportStatementPrefix = false;
    } else if (!identifierAfterDot && identifierBuffer === 'export' && identifierStartedStatement) {
      exportStatementPrefix = true;
    } else if (identifierBuffer !== 'default' && identifierBuffer !== 'async') {
      exportStatementPrefix = false;
    }
    token.last = keyword ? 'other' : 'identifier';
    lastIdentifier = identifierAfterDot ? '' : identifierBuffer;
    lastIdentifierStartedStatement = identifierStartedStatement;
    identifierBuffer = '';
    // The property name took the dot: what follows it is not a property name too
    lastPunctuation = '';
  };

  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    const nextChar = source[i + 1];

    // Track line numbers
    if (char === '\n' || char === '\r' || char === '\u2028' || char === '\u2029') {
      line++;
      inLineComment = false;
      if (!inString && !inTemplateString) flushIdentifier();
      // A backslash followed by a line terminator is a complete string continuation. CRLF is
      // consumed as one terminator below, so the following quote must not remain escaped.
      escaped = false;
      if (char === '\r' && nextChar === '\n') i++;
      continue;
    }

    // Handle escape
    if (escaped) {
      escaped = false;
      continue;
    }

    if (char === '\\' && (inString || inTemplateString)) {
      escaped = true;
      continue;
    }

    // Skip comments
    if (inLineComment) continue;

    if (inBlockComment) {
      if (char === '*' && nextChar === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }

    // Check comment start
    if (!inString && !inTemplateString && char === '/') {
      if (nextChar === '/') {
        inLineComment = true;
        i++;
        continue;
      }
      if (nextChar === '*') {
        inBlockComment = true;
        i++;
        continue;
      }
    }

    // Handle strings
    if (inTemplateString) {
      if (char === '`') {
        inTemplateString = false;
        // A finished template is a value: a slash after it divides
        token.last = 'close';
      } else if (char === '$' && nextChar === '{') {
        // An interpolation is code, scanned as code up to its closing brace
        inTemplateString = false;
        templateBraces.push(braceDepth);
        braceDepth++;
        expressionBraces.push(true);
        valueBodyBraces.push(false);
        i++;
        token.last = 'other';
        lastPunctuation = '{';
      }
      continue;
    }

    if (inString) {
      if (char === inString) {
        inString = null;
        // A finished string is a value: a slash after it divides
        token.last = 'close';
      }
      continue;
    }

    if (!isWhitespace(char) && char !== '{' && char !== '>') pendingArrowBody = false;

    // A character that ends an identifier: the identifier is classified before the character is
    if (!isIdentifierChar(char)) flushIdentifier();

    if (char === '"' || char === "'") {
      inString = char;
      token.last = 'other';
      continue;
    }

    if (char === '`') {
      inTemplateString = true;
      token.last = 'other';
      continue;
    }

    // Potential regex literal
    if (char === '/') {
      // Division vs regex heuristic:
      // Regex follows: return, =, (, [, {, ,, ;, :, !, &, |, ?, +, -, ~, typeof, void, in, delete
      // Division follows: identifier, number, ), ]
      if (token.last !== 'identifier' && token.last !== 'number' && token.last !== 'close') {
        // Try to parse as regex
        read ??= new Uint8Array(source.length);
        const regexResult = tryParseRegex(source, i, read);
        if (regexResult) {
          results.push({
            pattern: regexResult.pattern,
            flags: regexResult.flags,
            position: i,
            end: regexResult.endIndex,
            line,
          });
          i = regexResult.endIndex;
          // A completed regex literal is a value. A following slash divides that value.
          token.last = 'close';
          continue;
        }
      }
      token.last = 'operator';
      continue;
    }

    // Track token types for regex vs division detection
    if (isIdentifierChar(char)) {
      if (!identifierBuffer) {
        identifierAfterDot = lastPunctuation === '.';
        identifierStartedStatement = statementStart;
        statementStart = false;
      }
      identifierBuffer += char;
    } else {
      // Handle other token types
      if (isDigit(char)) {
        token.last = 'number';
      } else if (char === '(') {
        exportStatementPrefix = false;
        // The condition of if/while/for/with: a statement follows its closing parenthesis
        parens.push(token.last === 'identifier' && CONDITION_KEYWORDS.has(lastIdentifier));
        token.last = 'other';
        statementStart = false;
      } else if (char === ')') {
        const condition = parens.pop() === true;
        const pendingFunction = pendingFunctions[pendingFunctions.length - 1];
        if (pendingFunction && pendingFunction.parenDepth === parens.length) pendingFunction.paramsClosed = true;
        token.last = condition ? 'other' : 'close';
        statementStart = condition;
      } else if (char === '[') {
        bracketDepth++;
        token.last = 'other';
        statementStart = false;
      } else if (char === ']') {
        bracketDepth--;
        token.last = 'close';
      } else if (char === '{') {
        const arrowBody = pendingArrowBody;
        const pendingFunction = pendingFunctions[pendingFunctions.length - 1];
        const functionBody =
          pendingFunction?.paramsClosed === true &&
          pendingFunction.parenDepth === parens.length &&
          pendingFunction.braceDepth === braceDepth &&
          pendingFunction.bracketDepth === bracketDepth
            ? pendingFunctions.pop()
            : undefined;
        const pendingClass = pendingClasses[pendingClasses.length - 1];
        const classBody =
          !functionBody &&
          pendingClass !== undefined &&
          pendingClass.parenDepth === parens.length &&
          pendingClass.braceDepth === braceDepth &&
          pendingClass.bracketDepth === bracketDepth
            ? pendingClasses.pop()
            : undefined;
        const valueBody = arrowBody || functionBody?.expression === true || classBody?.expression === true;
        const expression =
          !statementStart &&
          !arrowBody &&
          !functionBody &&
          !classBody &&
          (token.last === 'operator' ||
            (lastPunctuation !== '' && '([{,:?'.includes(lastPunctuation) && !statementColon) ||
            ['return', 'throw', 'yield', 'await'].includes(lastIdentifier));
        pendingArrowBody = false;
        expressionBraces.push(expression);
        valueBodyBraces.push(valueBody);
        braceDepth++;
        token.last = 'other';
        statementStart = !expression;
        statementColon = false;
      } else if (char === '}') {
        braceDepth--;
        while (pendingCases.length > 0 && pendingCases[pendingCases.length - 1]!.braceDepth > braceDepth) {
          pendingCases.pop();
        }
        while (pendingFunctions.length > 0 && pendingFunctions[pendingFunctions.length - 1]!.braceDepth > braceDepth) {
          pendingFunctions.pop();
        }
        while (pendingClasses.length > 0 && pendingClasses[pendingClasses.length - 1]!.braceDepth > braceDepth) {
          pendingClasses.pop();
        }
        const expression = expressionBraces.pop() === true;
        const valueBody = valueBodyBraces.pop() === true;
        token.last = expression || valueBody ? 'close' : 'other';
        statementStart = !(expression || valueBody);
        if (templateBraces.length > 0 && templateBraces[templateBraces.length - 1] === braceDepth) {
          // The end of a template interpolation: back in the template's text
          templateBraces.pop();
          inTemplateString = true;
        }
      } else if (char === '?') {
        if (nextChar !== '?' && source[i - 1] !== '?' && nextChar !== '.') ternaryDepth++;
        token.last = 'operator';
        statementStart = false;
      } else if (char === ':') {
        if (ternaryDepth > 0) {
          ternaryDepth--;
          statementColon = false;
        } else {
          const pendingCase = pendingCases[pendingCases.length - 1];
          const caseColon =
            pendingCase !== undefined &&
            pendingCase.parenDepth === parens.length &&
            pendingCase.braceDepth === braceDepth &&
            pendingCase.bracketDepth === bracketDepth;
          statementColon = caseColon || pendingLabel;
          if (caseColon) pendingCases.pop();
          pendingLabel = false;
        }
        token.last = 'other';
        statementStart = statementColon;
      } else if (char === ';') {
        token.last = 'other';
        statementStart = true;
      } else if (
        (char === '+' || char === '-') &&
        nextChar === char &&
        (token.last === 'identifier' || token.last === 'number' || token.last === 'close')
      ) {
        // A postfix increment/decrement completes a value; a slash after it is division.
        i++;
        token.last = 'close';
        statementStart = false;
      } else if (isOperator(char)) {
        if (char === '>' && source[i - 1] === '=') pendingArrowBody = true;
        token.last = 'operator';
        statementStart = false;
      } else if (!isWhitespace(char)) {
        token.last = 'other';
        statementStart = false;
      }
      if (!isWhitespace(char) && char !== ':') statementColon = false;
      if (!isWhitespace(char)) lastPunctuation = char;
    }
  }

  return results;
}

/** How a character was read while an end was looked for: as part of a character class, or not. */
const READ_OUTSIDE_CLASS = 1;
const READ_INSIDE_CLASS = 2;

/**
 * Try to parse a regex literal starting at position
 *
 * Whether a literal ends depends on where it is read from and on whether that is inside a
 * character class, not on where it began. A search that finds an end is followed by a search behind
 * it, never inside it, so a character that was read before in the same state leads to no end. Each
 * character is read at most twice.
 *
 * @param read What the searches in this source have read, one entry for each character (changed in place)
 */
function tryParseRegex(
  source: string,
  start: number,
  read: Uint8Array,
): { pattern: string; flags: string; endIndex: number } | null {
  if (source[start] !== '/') return null;

  let inCharClass = false;
  let closed = false;
  let i = start + 1;

  // Parse pattern
  while (i < source.length) {
    const char = source[i];
    const state = inCharClass ? READ_INSIDE_CLASS : READ_OUTSIDE_CLASS;
    if ((read[i] & state) !== 0) return null;
    read[i] |= state;

    if (char === '\\') {
      i += 2; // with the character it escapes
      continue;
    }

    if (char === '/' && !inCharClass) {
      closed = true;
      break;
    }

    if (char === '\n' || char === '\r' || char === '\u2028' || char === '\u2029') {
      // Invalid - newline in regex
      return null;
    }

    if (char === '[') inCharClass = true;
    else if (char === ']') inCharClass = false;
    i++;
  }

  // Empty pattern or unclosed - invalid (a source that ends with a slash is taken to close it)
  const pattern = source.slice(start + 1, closed ? i : source.length);
  if (pattern.length === 0 || (!closed && !source.endsWith('/'))) {
    return null;
  }
  if (closed) i++;

  // Parse flags (includes ES2022 'd' indices and ES2024 'v' unicodeSets)
  let flags = '';
  while (i < source.length && /[dgimsuyv]/.test(source[i])) {
    flags += source[i];
    i++;
  }

  return { pattern, flags, endIndex: i - 1 };
}

/**
 * Maximum safe pattern length for ReDoS detection.
 * Limits input length to prevent ReDoS in the detection patterns themselves.
 */
export const MAX_SAFE_PATTERN_LENGTH = 500;

/**
 * Safely test a pattern against input with bounded backtracking.
 * Limits input length and uses linear-time character scanning when possible.
 *
 * @param input - The input string to test (will be truncated to MAX_SAFE_PATTERN_LENGTH)
 * @param testPattern - The regex pattern to use for testing
 * @returns Whether the pattern matches
 */
function safePatternTest(input: string, testPattern: RegExp): boolean {
  const safeInput = input.length > MAX_SAFE_PATTERN_LENGTH ? input.slice(0, MAX_SAFE_PATTERN_LENGTH) : input;

  try {
    return testPattern.test(safeInput);
  } catch {
    // If regex execution fails, treat as no match
    return false;
  }
}

/**
 * Safely match a pattern against input with bounded backtracking.
 *
 * @param input - The input string to match (will be truncated)
 * @param matchPattern - The regex pattern to use for matching
 * @returns The match result or null
 */
function safePatternMatch(input: string, matchPattern: RegExp): RegExpMatchArray | null {
  const safeInput = input.length > MAX_SAFE_PATTERN_LENGTH ? input.slice(0, MAX_SAFE_PATTERN_LENGTH) : input;

  try {
    return safeInput.match(matchPattern);
  } catch {
    return null;
  }
}

// Pre-compiled safe patterns with bounded quantifiers to prevent ReDoS
// Using {0,100} instead of * to limit backtracking
const REDOS_DETECTION_PATTERNS = {
  // Nested quantifiers: (a+)+, (a*)+, (a+)*, etc. - bounded to prevent backtracking
  nestedQuantifier1: /\([^)]{0,100}[+*][^)]{0,100}\)[+*]/,
  nestedQuantifier2: /\([^)]{0,100}[+*]\)[+*]/,
  // (.+)+ or (.*)+
  wildcardNested: /\(\.\*\)[+*]|\(\.\+\)[+*]/,
  // Repetition inside star: (a{2,})+
  repetitionInStar: /\([^)]{0,100}\{\d+,\}[^)]{0,100}\)[+*]/,
  // Star inside repetition: (a+){2,}
  starInRepetition: /\([^)]{0,100}[+*][^)]{0,100}\)\{\d+,\}/,
  // Overlapping alternation - bounded
  alternationWithQuantifier: /\(([^|)]{0,50})\|([^)]{0,50})\)[+*]/,
  // Multiple greedy quantifiers
  multipleGreedy1: /\.\*[^.]{0,50}\.\*/,
  multipleGreedy2: /\.\+[^.]{0,50}\.\+/,
  // Greedy backtracking: (.*a)+
  greedyBacktracking: /\(\.\*[^)]{1,50}\)[+*]|\(\.\+[^)]{1,50}\)[+*]/,
} as const;

/**
 * Analyze a regex pattern for ReDoS vulnerabilities.
 * Uses static analysis to detect dangerous patterns.
 * Input is safely bounded to prevent the analyzer itself from being vulnerable.
 *
 * @param input - The pattern: its source text, or a `RegExp` (whose `flags` are used when `flags` is not given)
 * @param level - `catastrophic` for exponential shapes only; `polynomial` also for quadratic ones
 * @param flags - The flags the pattern runs with (`'i'`, `'su'`, `''` for none, as a JSON Schema `pattern`).
 *   They decide what the pattern matches: case folding with `i`, line terminators for `.` with `s`, code
 *   points and `\p{...}` with `u` or `v`. Left out for a string, the flags are not known, and the pattern
 *   is read both as it is written and as `i` reads it.
 */
export function analyzeForReDoS(
  input: string | RegExp,
  level: 'catastrophic' | 'polynomial',
  flags?: string,
): ReDoSAnalysisResult {
  const pattern = typeof input === 'string' ? input : input.source;
  const patternFlags = flags ?? (typeof input === 'string' ? undefined : input.flags);
  let maxScore = 0;
  let detectedType: string | undefined;
  let explanation: string | undefined;

  // Check for nested quantifiers: (a+)+, (a*)+, (a+)*, etc.
  // This is the most common ReDoS pattern
  if (
    safePatternTest(pattern, REDOS_DETECTION_PATTERNS.nestedQuantifier1) ||
    safePatternTest(pattern, REDOS_DETECTION_PATTERNS.nestedQuantifier2)
  ) {
    const score = REDOS_PATTERNS.NESTED_QUANTIFIER.baseScore;
    if (score > maxScore) {
      maxScore = score;
      detectedType = REDOS_PATTERNS.NESTED_QUANTIFIER.name;
      explanation = 'Nested quantifiers cause exponential backtracking';
    }
  }

  // Check for (.+)+ or (.*)+
  if (safePatternTest(pattern, REDOS_DETECTION_PATTERNS.wildcardNested)) {
    const score = REDOS_PATTERNS.NESTED_QUANTIFIER.baseScore + 5;
    if (score > maxScore) {
      maxScore = score;
      detectedType = REDOS_PATTERNS.NESTED_QUANTIFIER.name;
      explanation = 'Wildcard with nested quantifier causes severe backtracking';
    }
  }

  // Check for repetition inside star: (a{2,})+
  if (safePatternTest(pattern, REDOS_DETECTION_PATTERNS.repetitionInStar)) {
    const score = REDOS_PATTERNS.REPETITION_IN_STAR.baseScore;
    if (score > maxScore) {
      maxScore = score;
      detectedType = REDOS_PATTERNS.REPETITION_IN_STAR.name;
      explanation = 'Repetition quantifier inside star causes exponential backtracking';
    }
  }

  // Check for star inside repetition: (a+){2,}
  if (safePatternTest(pattern, REDOS_DETECTION_PATTERNS.starInRepetition)) {
    const score = REDOS_PATTERNS.STAR_IN_REPETITION.baseScore;
    if (score > maxScore) {
      maxScore = score;
      detectedType = REDOS_PATTERNS.STAR_IN_REPETITION.name;
      explanation = 'Star quantifier inside repetition causes exponential backtracking';
    }
  }

  // Check for overlapping alternation: (a|a)+, (a|ab)+
  // Simplified check - looks for repeated patterns in alternation
  const altMatch = safePatternMatch(pattern, REDOS_DETECTION_PATTERNS.alternationWithQuantifier);
  if (altMatch) {
    const [, left, right] = altMatch;
    if (left === right || left.startsWith(right) || right.startsWith(left)) {
      const score = REDOS_PATTERNS.OVERLAPPING_ALTERNATION.baseScore;
      if (score > maxScore) {
        maxScore = score;
        detectedType = REDOS_PATTERNS.OVERLAPPING_ALTERNATION.name;
        explanation = 'Overlapping alternatives cause exponential backtracking';
      }
    }
  }

  // Polynomial-level checks (less severe but still problematic)
  if (level === 'polynomial') {
    // Multiple greedy quantifiers: .*foo.*bar
    if (
      safePatternTest(pattern, REDOS_DETECTION_PATTERNS.multipleGreedy1) ||
      safePatternTest(pattern, REDOS_DETECTION_PATTERNS.multipleGreedy2)
    ) {
      const score = REDOS_PATTERNS.MULTIPLE_GREEDY.baseScore;
      if (score > maxScore) {
        maxScore = score;
        detectedType = REDOS_PATTERNS.MULTIPLE_GREEDY.name;
        explanation = 'Multiple greedy quantifiers cause polynomial backtracking';
      }
    }

    // Greedy backtracking: (.*a)+
    if (safePatternTest(pattern, REDOS_DETECTION_PATTERNS.greedyBacktracking)) {
      const score = REDOS_PATTERNS.GREEDY_BACKTRACKING.baseScore;
      if (score > maxScore) {
        maxScore = score;
        detectedType = REDOS_PATTERNS.GREEDY_BACKTRACKING.name;
        explanation = 'Greedy quantifier before fixed pattern causes backtracking';
      }
    }

    // Adjacent quantifiers that can match the same character: \s+.+ (also [a-z]+[a-z]+). This one
    // reads the whole pattern, in linear time, not the first MAX_SAFE_PATTERN_LENGTH characters.
    const score = REDOS_PATTERNS.OVERLAPPING_QUANTIFIERS.baseScore;
    const overlap = score > maxScore ? findOverlappingQuantifiers(pattern, patternFlags) : null;
    if (overlap) {
      maxScore = score;
      detectedType = REDOS_PATTERNS.OVERLAPPING_QUANTIFIERS.name;
      explanation =
        `Adjacent quantifiers ${overlap.first} and ${overlap.second} can match the same character, ` +
        'so an input of that character can be split between them in many ways: polynomial backtracking';
    }
  }

  return {
    pattern,
    vulnerable: maxScore >= REDOS_THRESHOLDS.WARN,
    score: maxScore,
    vulnerabilityType: detectedType,
    explanation,
  };
}

/**
 * Calculate star height (nesting depth of quantifiers).
 * Star height > 1 indicates potential vulnerability.
 *
 * Uses a group stack to properly track nested quantified groups.
 * For example, (a+)+ has star height 2:
 * - Level 1: a+ (char with quantifier)
 * - Level 2: (a+)+ (group containing quantified content, itself quantified)
 */
export function calculateStarHeight(pattern: string): number {
  let maxHeight = 0;
  const groupStack: boolean[] = []; // Track if each group level has quantified content

  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];

    if (char === '(') {
      groupStack.push(false); // Push new group, not yet containing quantified content
    } else if (char === ')') {
      const next = pattern[i + 1];
      const hasQuantifier = next === '+' || next === '*' || next === '?';

      if (hasQuantifier) {
        // Count nested quantified groups including this one
        const depth = groupStack.filter((g) => g).length + 1;
        if (depth > maxHeight) {
          maxHeight = depth;
        }
        groupStack.pop();
        // Mark parent group as containing quantified content
        if (groupStack.length > 0) {
          groupStack[groupStack.length - 1] = true;
        }
      } else {
        groupStack.pop();
      }
    } else if ((char === '+' || char === '*') && pattern[i - 1] !== ')') {
      // Direct quantifier on character within current group
      const depth = groupStack.filter((g) => g).length + 1;
      if (depth > maxHeight) {
        maxHeight = depth;
      }
      // Mark current group as containing quantified content
      if (groupStack.length > 0) {
        groupStack[groupStack.length - 1] = true;
      }
    }
  }

  return maxHeight;
}

/**
 * Perform regex checks.
 */
export function performRegexChecks(source: string, config: PreScannerConfig, state: ScanState): void {
  detectRegexLiterals(source, config, state);
}

// Helper functions
function isIdentifierChar(char: string): boolean {
  return /[a-zA-Z0-9_$]/.test(char);
}

function isDigit(char: string): boolean {
  return /[0-9]/.test(char);
}

function isOperator(char: string): boolean {
  return /[+\-*/%=<>!&|^~?:]/.test(char);
}

function isWhitespace(char: string): boolean {
  return /\s/.test(char);
}

function truncate(str: string, maxLen: number): string {
  return str.length > maxLen ? str.slice(0, maxLen) + '...' : str;
}
