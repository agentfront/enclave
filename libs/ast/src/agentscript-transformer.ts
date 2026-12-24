/**
 * AgentScript Transformer
 *
 * Transforms user-written AgentScript code into safe, executable format:
 * 1. Wraps code in `async function __ag_main() { ... }`
 * 2. Transforms `callTool` → `__safe_callTool`
 * 3. Transforms loops → `__safe_for` / `__safe_forOf` / `__safe_while`
 *
 * @packageDocumentation
 */

import * as acorn from 'acorn';
import * as walk from 'acorn-walk';
import { generate } from 'astring';
import { markStatements } from './statement-markers';
import { transformAst } from './transformer';
import type { TransformConfig } from './interfaces';
import { walkAll } from './utils/ast-walk';

/** The runtime's name for the iteration limit of a loop (see `maxIterations` below). */
const MAX_ITERATIONS_NAME = '__maxIterations';

/**
 * Configuration for AgentScript transformation
 */
export interface AgentScriptTransformConfig {
  /**
   * Whether to wrap code in async function __ag_main()
   * Default: true
   */
  wrapInMain?: boolean;

  /** Put a marker with its location in the script before every statement (see `readStatementMarker`); default false */
  statementMarkers?: boolean;

  /**
   * Whether to transform callTool → __safe_callTool
   * Default: true
   */
  transformCallTool?: boolean;

  /**
   * Whether to transform loops for runtime safety
   * Default: true
   */
  transformLoops?: boolean;

  /**
   * Prefix for safe runtime functions
   * Default: '__safe_'
   */
  prefix?: string;

  /**
   * Additional identifiers to transform
   * Default: []
   */
  additionalIdentifiers?: string[];

  /**
   * The iteration limit of `for`, `while` and `do...while` loops, written into each loop's check
   * as a number. Without it the check compares with the runtime's `__maxIterations`, a name the
   * script must then not be able to declare (the validator reserves it; a script that uses the
   * name is refused here as well).
   */
  maxIterations?: number;

  /**
   * Parse options for acorn
   */
  parseOptions?: acorn.Options;
}

/**
 * Transform AgentScript code for safe execution
 *
 * **Transformation Steps:**
 * 1. Parse the code to AST
 * 2. Wrap in `async function __ag_main() { ... }` (if enabled)
 * 3. Transform `callTool` → `__safe_callTool` (if enabled)
 * 4. Transform loops → `__safe_for` / `__safe_forOf` (if enabled)
 * 5. Generate transformed code
 *
 * **Example:**
 * ```javascript
 * // Input:
 * const users = await callTool('users:list', {});
 * for (const user of users.items) {
 *   console.log(user.name);
 * }
 *
 * // Output:
 * async function __ag_main() {
 *   const users = await __safe_callTool('users:list', {});
 *   for (const user of __safe_forOf(users.items)) {
 *     console.log(user.name);
 *   }
 * }
 * ```
 *
 * @param code AgentScript code to transform
 * @param config Transformation configuration
 * @returns Transformed code ready for safe execution
 */
export function transformAgentScript(code: string, config: AgentScriptTransformConfig = {}): string {
  const {
    wrapInMain = true,
    statementMarkers = false,
    transformCallTool = true,
    transformLoops = true,
    prefix = '__safe_',
    additionalIdentifiers = [],
    maxIterations,
    parseOptions = {},
  } = config;
  if (maxIterations !== undefined && !(typeof maxIterations === 'number' && Number.isFinite(maxIterations))) {
    throw new TypeError('transformAgentScript: maxIterations must be a finite number');
  }

  // Parse the code
  // AgentScript allows top-level return/await, so we wrap it in an async function for parsing
  const defaultParseOptions: acorn.Options = {
    ecmaVersion: 'latest',
    sourceType: 'script',
    locations: true,
    ...parseOptions,
    ...(statementMarkers ? { locations: true } : {}),
  };

  let ast: acorn.Node;
  let needsUnwrapping = false;

  try {
    // Try parsing as-is first
    ast = acorn.parse(code, defaultParseOptions) as unknown as acorn.Node;
  } catch (scriptErr) {
    // If parsing fails, try as module (for top-level await)
    try {
      ast = acorn.parse(code, { ...defaultParseOptions, sourceType: 'module' }) as unknown as acorn.Node;
    } catch (moduleErr) {
      // If still fails, wrap in async function to allow top-level return/await
      try {
        const wrappedCode = `async function __temp__() {\n${code}\n}`;
        ast = acorn.parse(wrappedCode, defaultParseOptions) as unknown as acorn.Node;
        needsUnwrapping = true;
      } catch (wrappedErr: unknown) {
        const error = wrappedErr as Error;
        throw new Error(`Failed to parse AgentScript code: ${error.message}`);
      }
    }
  }

  // If we wrapped the code, extract the function body
  if (needsUnwrapping) {
    // AST structure: Program -> FunctionDeclaration (__temp__) -> BlockStatement -> body
    const program = ast as any;
    if (program.body && program.body[0] && program.body[0].type === 'FunctionDeclaration') {
      const funcDecl = program.body[0];
      if (funcDecl.body && funcDecl.body.type === 'BlockStatement') {
        // Replace the program body with the function's body statements
        program.body = funcDecl.body.body;
      }
    }
  }

  // Step 1: Transform identifiers using WHITELIST mode
  // In AgentScript, we whitelist safe globals and transform everything else
  if (transformCallTool) {
    // Whitelist of allowed globals that should NOT be transformed
    const whitelistedIdentifiers = [
      // Standard safe globals (these are validated separately)
      'Math',
      'JSON',
      'Array',
      'Object',
      'String',
      'Number',
      'Date',
      'NaN',
      'Infinity',
      'undefined',
      'isNaN',
      'isFinite',
      'parseInt',
      'parseFloat',

      // URI encoding/decoding functions (safe string manipulation)
      'encodeURI',
      'decodeURI',
      'encodeURIComponent',
      'decodeURIComponent',

      // Additional identifiers to whitelist (these will NOT be transformed)
      ...additionalIdentifiers,
    ];

    const transformConfig: TransformConfig = {
      enabled: true,
      mode: 'whitelist', // WHITELIST MODE: Transform everything except whitelisted
      whitelistedIdentifiers,
      prefix,
    };

    transformAst(ast, transformConfig);
  }

  // Step 2: Transform loops (for, for-of, while, do-while)
  if (transformLoops) {
    transformLoopsInAst(ast, prefix, maxIterations);
  }

  // After the loop transform: only the statements of the script, which keep their locations, are marked
  if (statementMarkers) markStatements(ast as never, needsUnwrapping ? 1 : 0);

  // Step 3: Wrap in async function __ag_main() if needed
  if (wrapInMain) {
    ast = wrapInMainFunction(ast);
  }

  // Step 4: Generate code
  return generate(ast);
}

/**
 * Wrap AST in `async function __ag_main() { ... }`
 *
 * @param ast The AST to wrap
 * @returns New AST with code wrapped in __ag_main
 */
function wrapInMainFunction(ast: any): any {
  // Extract the body statements from the Program node
  const bodyStatements = ast.type === 'Program' ? ast.body : [ast];

  // Convert last expression statement to return statement
  // This allows code like `const x = 5; x + 3` to return the value
  if (bodyStatements.length > 0) {
    const lastStatement = bodyStatements[bodyStatements.length - 1];

    // If the last statement is an ExpressionStatement, convert it to ReturnStatement
    if (lastStatement.type === 'ExpressionStatement') {
      bodyStatements[bodyStatements.length - 1] = {
        type: 'ReturnStatement',
        argument: lastStatement.expression,
      };
    }
  }

  // Create the wrapper function
  const wrappedAst: any = {
    type: 'Program',
    sourceType: 'script',
    body: [
      {
        type: 'FunctionDeclaration',
        id: {
          type: 'Identifier',
          name: '__ag_main',
        },
        params: [],
        body: {
          type: 'BlockStatement',
          body: bodyStatements,
        },
        async: true,
        generator: false,
      },
    ],
  };

  return wrappedAst;
}

/** Where a statement holds one statement and not a list of them. */
const STATEMENT_SLOTS: Readonly<Record<string, readonly string[] | undefined>> = {
  IfStatement: ['consequent', 'alternate'],
  ForStatement: ['body'],
  ForInStatement: ['body'],
  ForOfStatement: ['body'],
  WhileStatement: ['body'],
  DoWhileStatement: ['body'],
};

/** Whether a statement is a loop with a counter, with or without a label in front of it. */
function isCountedLoop(statement: any): boolean {
  let node = statement;
  while (node?.type === 'LabeledStatement') node = node.body;
  return node?.type === 'ForStatement' || node?.type === 'WhileStatement' || node?.type === 'DoWhileStatement';
}

/**
 * Transform loops in the AST for runtime safety
 *
 * Transformations:
 * - `for (init; test; update) { body }` → inject iteration counter check at start of body
 * - `for (const x of iterable) { body }` → `for (const x of __safe_forOf(iterable)) { body }`
 * - `while (test) { body }` → inject iteration counter check at start of body
 * - `do { body } while (test)` → inject iteration counter check at start of body
 *
 * For for/while/do-while, we inject a counter variable and check rather than using
 * callbacks, to preserve break/continue semantics.
 *
 * Example transformation for `for`:
 * ```javascript
 * // Original:
 * for (let i = 0; i < 10; i++) { doSomething(); }
 *
 * // Transformed:
 * for (let i = 0; i < 10; i++) {
 *   if (++__iter_0 > __maxIterations) throw new Error('Maximum iteration limit exceeded');
 *   doSomething();
 * }
 * ```
 *
 * @param ast The AST to transform
 * @param prefix Prefix for safe functions (default: '__safe_')
 */
function transformLoopsInAst(ast: any, prefix = '__safe_', maxIterations?: number): void {
  let iterCounterIndex = 0;

  // Hygiene: a loop counter must be a name the script cannot mention. The counter lives in the
  // script's own scope, so if the script could name it, `__iter_0 = 0` inside the loop body would
  // reset the limit on every pass. Collect every identifier the script uses (in ANY position)
  // before anything is injected, and never hand out one of those names.
  const scriptIdentifiers = new Set<string>();
  walkAll(ast, (node) => {
    if (node.type === 'Identifier' && typeof node.name === 'string') scriptIdentifiers.add(node.name);
  });
  const nextCounterName = (): string => {
    let name = `__iter_${iterCounterIndex++}`;
    while (scriptIdentifiers.has(name)) name = `__iter_${iterCounterIndex++}`;
    return name;
  };

  // The limit a counter is compared with. A number when the caller knows it: nothing the script
  // declares can stand in for a literal. Otherwise the runtime's `__maxIterations`, and then the
  // script may not use that name at all: declared in any scope around a loop, it would be the
  // limit of that loop.
  if (maxIterations === undefined && scriptIdentifiers.has(MAX_ITERATIONS_NAME)) {
    throw new Error(
      `Failed to transform AgentScript code: "${MAX_ITERATIONS_NAME}" is the name of the runtime's ` +
        `iteration limit and cannot be used in a script`,
    );
  }
  const limitNode = (): any =>
    maxIterations === undefined
      ? { type: 'Identifier', name: MAX_ITERATIONS_NAME }
      : { type: 'Literal', value: maxIterations, raw: String(maxIterations) };

  /**
   * Create the iteration check statement to inject at the start of loop body
   * `if (++__iter_N > __maxIterations) throw new Error(...)`
   */
  function createIterationCheck(counterName: string): any {
    return {
      type: 'IfStatement',
      test: {
        type: 'BinaryExpression',
        operator: '>',
        left: {
          type: 'UpdateExpression',
          operator: '++',
          prefix: true,
          argument: {
            type: 'Identifier',
            name: counterName,
          },
        },
        right: limitNode(),
      },
      consequent: {
        type: 'ThrowStatement',
        // Throw a string literal instead of Error object to avoid needing Error constructor access
        // The enclave will catch this and wrap it in a proper error
        argument: {
          type: 'Literal',
          value: 'Maximum iteration limit exceeded. This limit prevents infinite loops.',
        },
      },
      alternate: null,
    };
  }

  /**
   * Create a counter variable declaration: `let __iter_N = 0;`
   */
  function createCounterDeclaration(counterName: string): any {
    return {
      type: 'VariableDeclaration',
      kind: 'let',
      declarations: [
        {
          type: 'VariableDeclarator',
          id: {
            type: 'Identifier',
            name: counterName,
          },
          init: {
            type: 'Literal',
            value: 0,
          },
        },
      ],
    };
  }

  /**
   * Inject iteration check at the start of a loop body
   */
  function injectIterationCheck(node: any, counterName: string): void {
    const check = createIterationCheck(counterName);

    if (node.body.type === 'BlockStatement') {
      // Insert at start of block
      node.body.body.unshift(check);
    } else {
      // Convert single statement to block
      node.body = {
        type: 'BlockStatement',
        body: [check, node.body],
      };
    }
  }

  /**
   * The statement list a loop stands in, and the statement of the list that is the loop: the loop
   * itself, or the label in front of it.
   */
  function placeOf(ancestors: any[]): { list: any[]; statement: any } | null {
    let i = ancestors.length - 1;
    while (i > 0 && ancestors[i - 1].type === 'LabeledStatement') i--;
    const parent = ancestors[i - 1];
    const list = parent?.type === 'SwitchCase' ? parent.consequent : parent?.body;
    return Array.isArray(list) ? { list, statement: ancestors[i] } : null;
  }

  // A loop that is the whole body of an `if`, an `else` or another loop gets a block of its own: its
  // counter is declared right before it, and a declaration needs a statement list
  walkAll(ast, (node) => {
    for (const slot of STATEMENT_SLOTS[node.type] ?? []) {
      if (isCountedLoop(node[slot])) node[slot] = { type: 'BlockStatement', body: [node[slot]] };
    }
  });

  // Collect loops to transform (can't modify while walking)
  const loopsToTransform: Array<{ node: any; ancestors: any[]; type: string }> = [];

  walk.ancestor(ast, {
    ForStatement: (node: any, _state: any, ancestors: any[]) => {
      loopsToTransform.push({ node, ancestors: [...ancestors], type: 'for' });
    },

    WhileStatement: (node: any, _state: any, ancestors: any[]) => {
      loopsToTransform.push({ node, ancestors: [...ancestors], type: 'while' });
    },

    DoWhileStatement: (node: any, _state: any, ancestors: any[]) => {
      loopsToTransform.push({ node, ancestors: [...ancestors], type: 'do-while' });
    },

    ForOfStatement: (node: any) => {
      // Transform: for (const x of iterable) { ... }
      // → for (const x of __safe_forOf(iterable)) { ... }
      if (node.right) {
        node.right = {
          type: 'CallExpression',
          callee: {
            type: 'Identifier',
            name: `${prefix}forOf`,
          },
          arguments: [node.right],
        };
      }
    },
  });

  // Transform collected loops. The counter declarations are gathered per statement list and
  // each list is rebuilt once: searching the list and inserting into it for every loop made the
  // cost of this step grow with the square of the number of loops in one block.
  const declarationsByBody = new Map<any[], Map<any, any>>();
  for (let i = loopsToTransform.length - 1; i >= 0; i--) {
    const { node, ancestors } = loopsToTransform[i];
    const counterName = nextCounterName();

    // Inject iteration check at start of loop body
    injectIterationCheck(node, counterName);

    // The counter is declared right before the loop
    const place = placeOf(ancestors);
    if (place) {
      let declarations = declarationsByBody.get(place.list);
      if (!declarations) {
        declarations = new Map<any, any>();
        declarationsByBody.set(place.list, declarations);
      }
      declarations.set(place.statement, createCounterDeclaration(counterName));
    }
  }
  for (const [parentBody, declarations] of declarationsByBody) {
    const rebuilt: any[] = [];
    for (const statement of parentBody) {
      const declaration = declarations.get(statement);
      if (declaration) rebuilt.push(declaration);
      rebuilt.push(statement);
    }
    parentBody.length = 0;
    for (const statement of rebuilt) parentBody.push(statement);
  }
}

/**
 * Check if code is already wrapped in __ag_main
 *
 * @param code Code to check
 * @returns true if code is already wrapped
 */
export function isWrappedInMain(code: string): boolean {
  try {
    const ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'script' });
    if ((ast as any).body.length === 1) {
      const first = (ast as any).body[0];
      return first.type === 'FunctionDeclaration' && first.id && first.id.name === '__ag_main' && first.async === true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Extract code from __ag_main wrapper (if present)
 *
 * @param code Code that may be wrapped
 * @returns Unwrapped code
 */
export function unwrapFromMain(code: string): string {
  try {
    const ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'script' }) as any;
    if (ast.body.length === 1) {
      const first = ast.body[0];
      if (
        first.type === 'FunctionDeclaration' &&
        first.id &&
        first.id.name === '__ag_main' &&
        first.async === true &&
        first.body &&
        first.body.type === 'BlockStatement'
      ) {
        // Generate code from the body statements
        const unwrappedAst = {
          type: 'Program',
          sourceType: 'script',
          body: first.body.body,
        };
        return generate(unwrappedAst);
      }
    }
    return code;
  } catch {
    return code;
  }
}
