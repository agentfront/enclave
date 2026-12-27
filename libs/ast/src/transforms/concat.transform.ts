/**
 * Concatenation Transform
 *
 * Transforms string concatenation operations (a + b) to safe function calls
 * (__safe_concat__(a, b)). This enables reference-aware concatenation that
 * can detect and properly handle reference IDs.
 *
 * @packageDocumentation
 */

import * as walk from 'acorn-walk';
import type * as acorn from 'acorn';

/**
 * Configuration for concatenation transformation
 */
export interface ConcatTransformConfig {
  /**
   * Prefix for safe functions
   * Default: '__safe_'
   */
  prefix?: string;

  /**
   * Function name to use for concatenation
   * Default: 'concat'
   * Full name will be: prefix + functionName (e.g., '__safe_concat')
   */
  functionName?: string;

  /**
   * Also rewrite `target += value` into `target = __safe_concat(target, value)`, so that what
   * `+=` builds is accounted for like what `+` builds. The object and the key of the target are
   * evaluated once, and in the order the language defines: where writing the target twice would not
   * do that, it is given to a function in place, `((__ag_object) => ...)(...)`, whose parameters
   * have names the program does not use.
   * Default: true
   */
  compoundAssignment?: boolean;

  /**
   * Also hand every array literal that has elements to the runtime when it exists, so that it is
   * counted like any other array. One with a spread, `[a, ...b]`, becomes
   * `__safe_array(__safe_arrayStart(), [a, ...__safe_spread(b)])`, so that the runtime also sees
   * each source before it is spread; one without, `[a, b]`, becomes `__safe_array(0, [a, b])`.
   * Only for a runtime that defines those three functions.
   * Default: false
   */
  arraySpread?: boolean;
}

/**
 * Result of concatenation transformation
 */
export interface ConcatTransformResult {
  /**
   * Number of binary expressions transformed
   */
  transformedCount: number;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Node = any;

/**
 * The names a `+=` that is rewritten to a function gives to what it works with: the object and the
 * key of its target, what the target held, and what is appended to it. Where the program has a name
 * of its own like one of them, a number is added (see `surroundingsOf`).
 */
interface AppendNames {
  object: string;
  key: string;
  held: string;
  appended: string;
}
const APPEND_NAMES: AppendNames = {
  object: '__ag_object',
  key: '__ag_key',
  held: '__ag_held',
  appended: '__ag_appended',
};

/** Whether a name can be the one a rewritten `+=` gives to the key of its target. */
export function isAppendKeyName(name: string): boolean {
  return name.startsWith(APPEND_NAMES.key) && /^\d*$/.test(name.slice(APPEND_NAMES.key.length));
}

/**
 * Whether evaluating an assignment target a second time does nothing: a name, or a member of a
 * name, `this` or `super` under a fixed name, a literal key or a name. Anything longer reads a
 * property on its way (`a.b.c`), and that can be a getter; anything else calls or computes.
 * With `keysOnce` a key in a name is not repeated either: where it holds an object, each use asks
 * that for its text.
 */
function isRepeatableTarget(target: Node, keysOnce: boolean): boolean {
  if (target.type === 'Identifier') return true;
  const { object, property } = target;
  if (object.type !== 'Identifier' && object.type !== 'ThisExpression' && object.type !== 'Super') return false;
  return !target.computed || property.type === 'Literal' || (property.type === 'Identifier' && !keysOnce);
}

function identifier(name: string): Node {
  return { type: 'Identifier', name };
}

function callOf(callee: Node, args: Node[]): Node {
  return { type: 'CallExpression', callee, arguments: args, optional: false };
}

function arrow(params: string[], body: Node): Node {
  return {
    type: 'ArrowFunctionExpression',
    id: null,
    params: params.map(identifier),
    body,
    expression: body.type !== 'BlockStatement',
    generator: false,
    async: false,
  };
}

/** What the rewriting of a compound assignment has to know about the program around it. */
interface Surroundings {
  /** The nodes that call a function, wait or yield while they are evaluated */
  calling: Set<Node>;
  names: AppendNames;
}

/** Read a program once for what `appendOnce` has to know. */
function surroundingsOf(ast: Node, helpers: ReadonlyMap<string, string>): Surroundings {
  const calling = new Set<Node>();
  const taken = new Set<string>();
  const mark = (_node: Node, _state: unknown, ancestors: Node[]): void => {
    for (let index = ancestors.length - 1; index >= 0; index--) {
      const node = ancestors[index];
      // (What is around a marked node is marked, so each node is visited once. What a function does
      // is not done where the function is written)
      if (calling.has(node) || /Function/.test(node.type)) return;
      calling.add(node);
    }
  };
  const take = (node: Node): void => {
    if (node.name.startsWith('__ag_')) taken.add(node.name);
  };
  walk.ancestor(ast, {
    CallExpression: mark,
    NewExpression: mark,
    TaggedTemplateExpression: mark,
    ImportExpression: mark,
    AwaitExpression: mark,
    YieldExpression: mark,
    // (Such an assignment is a call once it is rewritten)
    AssignmentExpression: (node: Node, state: unknown, ancestors: Node[]) => {
      if (helpers.has(node.operator)) mark(node, state, ancestors);
    },
    Identifier: take,
    VariablePattern: take,
  } as walk.AncestorVisitors<unknown>);

  const free = (name: string): string => {
    let chosen = name;
    for (let count = 2; taken.has(chosen); count++) chosen = `${name}${count}`;
    return chosen;
  };
  const { object, key, held, appended } = APPEND_NAMES;
  return { calling, names: { object: free(object), key: free(key), held: free(held), appended: free(appended) } };
}

/**
 * `target += value` for a member whose object or key must not be evaluated twice: a function that
 * is given both, called in place.
 *
 * - `((object, key) => object[key] = concat(object[key], value))(OBJECT, KEY)`. An arrow function
 *   has the `this`, the `super`, the `arguments` and the private names of the code around it, so
 *   `value` means the same inside it, and is evaluated after the target was read.
 * - Where `value` calls a function, waits or yields, it stays outside: what the target held is kept
 *   by a second function, which is given `value` once it is there. So a function that calls itself
 *   in `value` is as deep as without the rewriting, and an `await` or a `yield` belongs to the
 *   function it is written in:
 *   `((object, key) => { const held = object[key]; return (v) => object[key] = concat(held, v); })(OBJECT, KEY)(value)`.
 *
 * In both the key is a parameter that is only used as a key: `guardComputedMemberKeys` relies on
 * that, and checks it.
 */
function appendOnce(
  target: Node,
  value: Node,
  { calling, names }: Surroundings,
  concat: (held: Node, value: Node) => Node,
): Node {
  // (`super[KEY]`: what comes before the key is `this`, which a constructor may not have yet)
  const isSuper = target.object.type === 'Super';
  const params = [names.object];
  const args = [isSuper ? { type: 'ThisExpression' } : target.object];
  // (A key that is written out stays where it is used)
  const keyed = target.computed && target.property.type !== 'Literal';
  if (keyed) {
    params.push(names.key);
    args.push(target.property);
  }
  const member = (): Node => ({
    type: 'MemberExpression',
    object: isSuper ? { type: 'Super' } : identifier(names.object),
    // (Marked as a key that is written here, for a later transform of the same program)
    property: keyed ? { ...identifier(names.key), __agKey: true } : cloneNode(target.property),
    computed: target.computed,
    optional: false,
  });
  const store = (right: Node): Node => ({ type: 'AssignmentExpression', operator: '=', left: member(), right });

  if (!calling.has(value)) {
    return callOf(arrow(params, store(concat(member(), value))), args);
  }
  const held = {
    type: 'VariableDeclaration',
    kind: 'const',
    declarations: [{ type: 'VariableDeclarator', id: identifier(names.held), init: member() }],
  };
  const write = arrow([names.appended], store(concat(identifier(names.held), identifier(names.appended))));
  const body = { type: 'BlockStatement', body: [held, { type: 'ReturnStatement', argument: write }] };
  return callOf(callOf(arrow(params, body), args), [value]);
}

/** A copy of a node made of plain data (identifiers, members, literals). */
function cloneNode(node: any): any {
  if (node === null || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(cloneNode);
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(node)) {
    copy[key] = cloneNode(node[key]);
  }
  return copy;
}

/**
 * Rewrite `target op= value` into `target = helper(target, value)`, for each operator that has a
 * helper. The object and the key of the target are evaluated once, as the operator does
 * (see `appendOnce`).
 *
 * @param ast - The AST to process (mutated in place)
 * @param helpers - The assignment operators to rewrite, each with the name of its runtime function
 * @param options - `applies`: which of these assignments are rewritten, all of them unless given.
 *   `keysOnce`: whether a computed key is given to a function also where it is a name
 * @returns The number of assignments rewritten
 */
export function rewriteCompoundAssignments(
  ast: acorn.Node,
  helpers: ReadonlyMap<string, string>,
  { applies, keysOnce = false }: { applies?: (assignment: Node) => boolean; keysOnce?: boolean } = {},
): number {
  let count = 0;
  let surroundings: Surroundings | undefined;
  // (The walk is from the inside out: an assignment inside a target or a value is a call by then)
  walk.simple(ast as any, {
    AssignmentExpression: (node: Node) => {
      const name = helpers.get(node.operator);
      if (name === undefined || applies?.(node) === false) return;
      const helper = (held: Node, value: Node): Node => callOf(identifier(name), [held, value]);
      let target = node.left;
      while (target.type === 'ParenthesizedExpression') target = target.expression;
      if (isRepeatableTarget(target, keysOnce)) {
        node.operator = '=';
        node.right = helper(cloneNode(target), node.right);
      } else {
        surroundings ??= surroundingsOf(ast, helpers);
        Object.assign(node, appendOnce(target, node.right, surroundings, helper));
        delete node.operator;
        delete node.left;
        delete node.right;
      }
      count++;
    },
  });
  return count;
}

/**
 * Transform string concatenation to safe function calls
 *
 * This function mutates the AST in place, replacing `+` binary expressions
 * with calls to `__safe_concat__()`. This allows the runtime to detect
 * and handle reference IDs in concatenation operations.
 *
 * Note: This transforms ALL `+` operations, not just string concatenations.
 * The safe_concat function at runtime handles both string and numeric addition.
 *
 * @param ast - The AST to process (mutated in place)
 * @param config - Transformation configuration
 * @returns Information about transformed expressions
 *
 * @example
 * ```typescript
 * // Input: a + b + c
 * // Output: __safe_concat__(__safe_concat__(a, b), c)
 *
 * const result = transformConcatenation(ast, { prefix: '__safe_' });
 * console.log(`Transformed ${result.transformedCount} concatenations`);
 * ```
 */
export function transformConcatenation(ast: acorn.Node, config: ConcatTransformConfig = {}): ConcatTransformResult {
  const prefix = config.prefix ?? '__safe_';
  const functionName = config.functionName ?? 'concat';
  const safeConcatName = `${prefix}${functionName}`;

  let transformedCount = 0;

  // `target += value`, before the `+` pass below: the call it becomes is not a BinaryExpression,
  // and the value keeps being visited where it now sits.
  if (config.compoundAssignment !== false) {
    transformedCount += rewriteCompoundAssignments(ast, new Map([['+=', safeConcatName]]));
  }

  // `[a, ...b]`: each spread source goes through __safe_spread, and the literal as a whole is
  // handed to __safe_array together with what __safe_arrayStart returned before it was built.
  // `[a, b]`: the literal is handed to __safe_array as it is (0 stands for no spread), which
  // checks and charges its slots like those of any array.
  if (config.arraySpread === true) {
    walk.simple(ast as any, {
      ArrayExpression: (node: any) => {
        const elements: any[] = node.elements ?? [];
        if (!elements.some((element) => element && element.type === 'SpreadElement')) {
          if (elements.length === 0) {
            return;
          }
          const literal = { type: 'ArrayExpression', elements };
          node.type = 'CallExpression';
          node.callee = { type: 'Identifier', name: `${prefix}array` };
          node.arguments = [{ type: 'Literal', value: 0, raw: '0' }, literal];
          node.optional = false;
          delete node.elements;
          transformedCount++;
          return;
        }
        for (const element of elements) {
          if (element && element.type === 'SpreadElement') {
            element.argument = {
              type: 'CallExpression',
              callee: { type: 'Identifier', name: `${prefix}spread` },
              arguments: [element.argument],
              optional: false,
            };
          }
        }
        const literal = { type: 'ArrayExpression', elements };
        node.type = 'CallExpression';
        node.callee = { type: 'Identifier', name: `${prefix}array` };
        node.arguments = [
          {
            type: 'CallExpression',
            callee: { type: 'Identifier', name: `${prefix}arrayStart` },
            arguments: [],
            optional: false,
          },
          literal,
        ];
        node.optional = false;
        delete node.elements;
        transformedCount++;
      },
    });
  }

  // Use simple walker. Because we mutate the node type to 'CallExpression'
  // and move children to 'arguments', the walker will naturally
  // continue traversing the children in their new location.
  walk.simple(ast as any, {
    BinaryExpression: (node: any) => {
      // Only transform addition operator
      if (node.operator !== '+') {
        return;
      }

      // 1. Capture References
      // CRITICAL: Do not use { ...node.left }. We must use the reference
      // so that if the child is also transformed, this parent sees the result.
      const left = node.left;
      const right = node.right;

      // 2. Transform to CallExpression
      // We mutate the type first so any subsequent traversal tools see the new structure
      node.type = 'CallExpression';

      node.callee = {
        type: 'Identifier',
        name: safeConcatName,
        // We do not set loc/start/end on the identifier implies it's synthetic,
        // which is usually fine.
      };

      node.arguments = [left, right];
      node.optional = false;

      // 3. Clean up BinaryExpression specific properties
      // CRITICAL: Do NOT delete all keys (Object.keys...).
      // We must preserve 'loc', 'start', 'end', 'range' for Source Maps.
      delete node.left;
      delete node.right;
      delete node.operator;

      transformedCount++;
    },
  });

  return {
    transformedCount,
  };
}

/**
 * Transform template literals with expressions to safe template calls
 *
 * Transforms template literals like `Hello ${name}!` to
 * __safe_template__(['Hello ', '!'], name)
 *
 * This is optional and only needed if you want to intercept template
 * literal interpolation for reference detection.
 *
 * @param ast - The AST to process (mutated in place)
 * @param config - Transformation configuration
 * @returns Information about transformed templates
 */
export function transformTemplateLiterals(ast: acorn.Node, config: ConcatTransformConfig = {}): ConcatTransformResult {
  const prefix = config.prefix ?? '__safe_';
  const safeFn = `${prefix}template`;

  let transformedCount = 0;

  // Track which TemplateLiteral nodes are part of TaggedTemplateExpressions
  // We should NOT transform these as they need to pass the raw template to the tag function
  const taggedTemplates = new Set<acorn.Node>();

  // First pass: identify tagged template literals
  walk.simple(ast as any, {
    TaggedTemplateExpression: (node: any) => {
      taggedTemplates.add(node.quasi);
    },
  });

  walk.simple(ast as any, {
    TemplateLiteral: (node: any) => {
      // Skip tagged templates - they pass templates directly to the tag function
      if (taggedTemplates.has(node)) {
        return;
      }

      // Only transform templates with expressions
      if (node.expressions.length === 0) {
        return;
      }

      // Build the quasis array (static parts)
      const quasisArray: any = {
        type: 'ArrayExpression',
        elements: node.quasis.map((quasi: any) => ({
          type: 'Literal',
          value: quasi.value.cooked ?? quasi.value.raw,
          raw: JSON.stringify(quasi.value.cooked ?? quasi.value.raw),
        })),
      };

      // 1. Capture References
      // CRITICAL: Do not spread/copy. Use the reference array.
      // However, since we are moving them into a new array structure
      // for the arguments, we can reference the items directly.
      const expressionRefs = node.expressions;

      // 2. Transform to CallExpression
      node.type = 'CallExpression';

      node.callee = {
        type: 'Identifier',
        name: safeFn,
      };

      // The first argument is the array of strings, followed by the expressions
      node.arguments = [quasisArray, ...expressionRefs];
      node.optional = false;

      // 3. Clean up TemplateLiteral specific properties
      // CRITICAL: Preserve location data
      delete node.quasis;
      delete node.expressions;

      transformedCount++;
    },
  });

  return {
    transformedCount,
  };
}
