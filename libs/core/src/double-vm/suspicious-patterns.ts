/**
 * Default Suspicious Pattern Detectors
 *
 * These patterns detect potentially malicious operation sequences
 * that may indicate data exfiltration, enumeration attacks, or
 * other security threats.
 *
 * @packageDocumentation
 */

import * as acorn from 'acorn';

import type { SuspiciousPattern, SerializableSuspiciousPattern, OperationHistory } from './types';

/**
 * Detect list/query followed by send/export (potential data exfiltration)
 *
 * This pattern detects when a script queries data and then attempts
 * to send it somewhere, which could indicate data theft.
 */
const EXFIL_LIST_SEND: SuspiciousPattern = {
  id: 'EXFIL_LIST_SEND',
  description: 'List/query followed by send/export (potential exfiltration)',
  detect: (operationName: string, _args: unknown, history: OperationHistory[]): boolean => {
    // Look for recent data retrieval operations
    const recentQueries = history.filter(
      (h) => /list|query|get|fetch|read|search|find|select/i.test(h.operationName) && Date.now() - h.timestamp < 5000,
    );

    // Check if current operation is a send/export operation
    const isSendOperation = /send|export|post|write|upload|publish|emit|transmit|forward/i.test(operationName);

    return recentQueries.length > 0 && isSendOperation;
  },
};

/**
 * Detect rapid enumeration of resources
 *
 * This pattern detects when the same operation is called excessively
 * in quick succession, which could indicate enumeration attacks or DoS.
 *
 * Legitimate use cases are allowed:
 * - Pagination: Up to N calls to same operation (configurable via rapidEnumerationThreshold)
 * - Iteration: Up to N calls with different arguments
 *
 * Suspicious patterns that trigger detection:
 * - Same operation called more than threshold times in 5s
 *
 * @remarks
 * The default threshold of 30 allows legitimate pagination and iteration scenarios
 * while still protecting against excessive enumeration attacks.
 * Configure via:
 * - rapidEnumerationThreshold: Default threshold for all operations
 * - rapidEnumerationOverrides: Per-operation thresholds (e.g., { 'search': 100 })
 * For stricter control, use maxToolCalls config option.
 */
const RAPID_ENUMERATION: SuspiciousPattern = {
  id: 'RAPID_ENUMERATION',
  description: 'Rapid enumeration of resources (same operation called too many times in 5s)',
  detect: (operationName: string, _args: unknown, history: OperationHistory[]): boolean => {
    const now = Date.now();
    const recentSameOperation = history.filter((h) => h.operationName === operationName && now - h.timestamp < 5000);

    // Get the threshold - check for per-operation override first, then use default
    // Note: validationConfig is available in the parent VM scope where this runs
    // We use a try-catch to safely access it since it doesn't exist at compile time
    let threshold = 30; // Default fallback
    try {
      // Try direct access (works in parent VM where validationConfig is a local variable)
      // @ts-expect-error validationConfig exists in parent VM runtime scope
      const localConfig = typeof validationConfig !== 'undefined' ? validationConfig : null;
      if (localConfig) {
        const defaultThreshold = localConfig.rapidEnumerationThreshold ?? 30;
        const overrides = localConfig.rapidEnumerationOverrides ?? {};
        // Only a number the overrides list for this name themselves: a name such as toString or
        // constructor would otherwise read what the object inherits, and no count is above that.
        const override = Object.prototype.hasOwnProperty.call(overrides, operationName)
          ? overrides[operationName]
          : undefined;
        threshold = typeof override === 'number' ? override : defaultThreshold;
      }
    } catch {
      // Fallback to default if config is not accessible
      threshold = 30;
    }

    return recentSameOperation.length > threshold;
  },
};

/**
 * Detect credential/secret access followed by external call
 *
 * This pattern detects when credentials are accessed and then
 * an external-looking operation is attempted.
 */
const CREDENTIAL_EXFIL: SuspiciousPattern = {
  id: 'CREDENTIAL_EXFIL',
  description: 'Credential access followed by external operation',
  detect: (operationName: string, _args: unknown, history: OperationHistory[]): boolean => {
    // Look for recent credential access
    const recentCredentialAccess = history.filter(
      (h) =>
        /secret|credential|password|token|key|auth|api[_-]?key/i.test(h.operationName) &&
        Date.now() - h.timestamp < 10000,
    );

    // Check if current operation looks like external communication
    const isExternalOperation = /http|api|external|webhook|slack|email|sms|notification/i.test(operationName);

    return recentCredentialAccess.length > 0 && isExternalOperation;
  },
};

/**
 * Detect bulk data operations
 *
 * This pattern detects when bulk/batch operations are used,
 * which could indicate mass data extraction.
 * Note: Uses word boundaries to avoid false positives like "install" matching "all"
 */
const BULK_OPERATION: SuspiciousPattern = {
  id: 'BULK_OPERATION',
  description: 'Bulk/batch operation detected',
  detect: (operationName: string, args: unknown, _history: OperationHistory[]): boolean => {
    // Check operation name for bulk indicators (with word boundaries to avoid false positives)
    // Examples that should match: bulk_export, batch:process, export_all, mass-delete
    // Examples that should NOT match: install, deleteAll, getAllUsers
    const isBulkOperation = /\b(bulk|batch|mass|dump)\b|export[_-]all\b/i.test(operationName);

    // Check for suspicious arguments that indicate bulk access
    if (typeof args === 'object' && args !== null) {
      try {
        const argStr = JSON.stringify(args).toLowerCase();
        // "limit" followed, anywhere later, by a number of four digits or more; a "*" value; or
        // "no limit" in one of its spellings. Written as plain scans: as one pattern with
        // `limit.*[0-9]{4,}`, every "limit" in the text restarted a scan to its end, and the time
        // of one tool call grew with the square of the size of its arguments.
        const firstLimit = argStr.indexOf('limit');
        const hasBulkArgs =
          (firstLimit >= 0 && /[0-9]{4}/.test(argStr.slice(firstLimit + 5))) ||
          argStr.indexOf('"*"') >= 0 ||
          argStr.indexOf('nolimit') >= 0 ||
          argStr.indexOf('no_limit') >= 0 ||
          argStr.indexOf('no-limit') >= 0;
        if (hasBulkArgs) return true;
      } catch {
        // If args contains circular references or is not serializable,
        // we can't check for bulk patterns - return false to allow the call
        // (the call will fail later if args are truly malformed)
      }
    }

    return isBulkOperation;
  },
};

/**
 * Detect delete operations after data access
 *
 * This pattern detects potential cover-up attempts where
 * data is accessed and then deleted.
 */
const DELETE_AFTER_ACCESS: SuspiciousPattern = {
  id: 'DELETE_AFTER_ACCESS',
  description: 'Delete operation after data access (potential cover-up)',
  detect: (operationName: string, _args: unknown, history: OperationHistory[]): boolean => {
    // Check if current operation is a delete operation
    const isDeleteOperation = /delete|remove|destroy|purge|clear|wipe|erase/i.test(operationName);

    if (!isDeleteOperation) return false;

    // Look for recent data access
    const recentDataAccess = history.filter(
      (h) => /list|query|get|fetch|read|search|find|select/i.test(h.operationName) && Date.now() - h.timestamp < 30000,
    );

    return recentDataAccess.length > 0;
  },
};

/**
 * Default suspicious patterns
 *
 * These are enabled by default when blockSuspiciousSequences is true.
 */
export const DEFAULT_SUSPICIOUS_PATTERNS: SuspiciousPattern[] = [
  EXFIL_LIST_SEND,
  RAPID_ENUMERATION,
  CREDENTIAL_EXFIL,
  BULK_OPERATION,
  DELETE_AFTER_ACCESS,
];

/**
 * The function of each detector seen so far, as an expression: the text of a function does not change.
 * The built-in ones are arrow functions, whose text is one: they are not parsed.
 */
const detectorExpressions = new WeakMap<SuspiciousPattern['detect'], string>(
  DEFAULT_SUSPICIOUS_PATTERNS.map(({ detect }) => [detect, Function.prototype.toString.call(detect)]),
);

/** The option custom detectors are given in, as the messages name it */
const DETECTORS_OPTION = 'doubleVm.parentValidation.suspiciousPatterns';

/** What the parser gives for `text` between `before` and `after`, in the parent VM's strict mode */
function parseBetween(before: string, text: string, after: string): acorn.Expression | undefined {
  try {
    const program = acorn.parse(`'use strict'; (${before}${text}${after});`, {
      ecmaVersion: 'latest',
      sourceType: 'script',
    });
    const statement = program.body[1];
    return statement.type === 'ExpressionStatement' ? statement.expression : undefined;
  } catch {
    return undefined;
  }
}

function parseFunction(text: string): acorn.FunctionExpression | acorn.ArrowFunctionExpression | undefined {
  const node = parseBetween('', text, '\n');
  return node?.type === 'FunctionExpression' || node?.type === 'ArrowFunctionExpression' ? node : undefined;
}

/**
 * A detector as the text of an expression that evaluates to it, with its own parameters.
 *
 * `toString()` gives a function or an arrow function as such an expression. A method (`detect(name)
 * { ... }` in an object or a class) is one with the word `function` in the place of its name. The
 * word `async` is left out: a detector answers at once, and one that awaits is refused.
 *
 * @throws TypeError for a function that cannot run in another realm as it is written
 */
function detectorExpression(pattern: SuspiciousPattern): string {
  const known = detectorExpressions.get(pattern.detect);
  if (known !== undefined) return known;

  const text = Function.prototype.toString.call(pattern.detect);
  let expression = text;
  const written = parseFunction(text);
  if (written?.async) {
    expression = text.slice('async'.length);
  } else if (!written) {
    const before = 'class { ';
    const holder = parseBetween(before, text, '\n}');
    const method = holder?.type === 'ClassExpression' ? holder.body.body[0] : undefined;
    if (method?.type === 'MethodDefinition') {
      const offset = `'use strict'; (${before}`.length;
      expression = `function ${text.slice(method.value.start - offset, method.value.end - offset)}`;
      if (method.value.generator) expression = '';
    }
  }

  const carried = parseFunction(expression);
  if (!carried || carried.generator) {
    throw new TypeError(
      `${DETECTORS_OPTION}: the detector "${pattern.id}" cannot be carried into the parent VM. It must be a function ` +
        'written in JavaScript that returns true or false: not a native or bound function, a class or a generator, ' +
        'and without await, super or private names',
    );
  }
  detectorExpressions.set(pattern.detect, expression);
  return expression;
}

/**
 * Convert a SuspiciousPattern to serializable form
 *
 * Since functions cannot be passed across VM boundaries, the detector is carried over as its own
 * source text, whole: its parameters keep the names they were given. What it reads from the code
 * around it does not come along. Such a detector throws in the parent VM, and a detector that
 * throws refuses the call it was asked about.
 *
 * @throws {TypeError} If the detector is not a function that can run in another realm as it is written
 */
export function serializePattern(pattern: SuspiciousPattern): SerializableSuspiciousPattern {
  if (typeof pattern.detect !== 'function') {
    throw new TypeError(`${DETECTORS_OPTION}: the detector "${pattern.id}" must have a detect function`);
  }

  return {
    id: pattern.id,
    description: pattern.description,
    detect: detectorExpression(pattern),
  };
}

/** The kinds of function that give no answer when they are called, by the tag every realm gives them */
const ANSWERS_LATER: ReadonlySet<string> = new Set([
  '[object AsyncFunction]',
  '[object GeneratorFunction]',
  '[object AsyncGeneratorFunction]',
]);

/**
 * Check the detectors that are called in this process as the functions they are, where no parent
 * VM applies the policy (see ../operation-policy).
 *
 * @throws {TypeError} For a function that does not return its answer
 */
export function assertCallableDetectors(patterns: readonly SuspiciousPattern[]): void {
  for (const { id, detect } of patterns) {
    if (
      ANSWERS_LATER.has(Object.prototype.toString.call(detect)) ||
      /^class\b/.test(Function.prototype.toString.call(detect))
    ) {
      throw new TypeError(
        `${DETECTORS_OPTION}: the detector "${id}" must return true or false when it is called: ` +
          'not an async function, a generator or a class',
      );
    }
  }
}

/**
 * Serialize all patterns for passing to parent VM
 */
export function serializePatterns(patterns: SuspiciousPattern[]): SerializableSuspiciousPattern[] {
  return patterns.map(serializePattern);
}
