/**
 * Large Results Transform
 *
 * Some syntax makes a result whose size does not follow from the size of what is written: a call
 * that spreads a list into its arguments, a pattern that collects the rest of what an iterator
 * yields, and the operators that lengthen a BigInt. A runtime that accounts for memory
 * (`@enclave-vm/core`) can hold such a result to its limit only if it sees the operands first. This
 * transform hands them to it:
 *
 * - `f(a, ...b)` becomes `f(a, ...__safe_args(b, 1))`. A call with more to it, `f(...a, ...b)` or
 *   `f(...a, b)`, becomes `f(...__safe_argList(__safe_arrayStart(), [...__safe_spread(a), ...__safe_spread(b)]))`,
 *   so that its sources are counted together.
 * - `const [a, ...rest] = items` becomes `const [a, ...rest] = __safe_restOf(items)`, and so does the
 *   statement `[a, ...rest] = items`.
 * - `a * b`, `a ** b`, `a << b` and `a >> b` become `__safe_times(a, b)`, `__safe_power(a, b)`,
 *   `__safe_shiftLeft(a, b)` and `__safe_shiftRight(a, b)` where both operands can be a BigInt, and
 *   so do their compound assignments. An operation with a number written into it (`i * 2`) is left as
 *   it is: with a BigInt on the other side it throws.
 *
 * (In the output they are called by names of the program, `__ag_args` and so on, which one statement
 * at its top binds to them.)
 *
 * Apply it after `transformConcatenation`, for a runtime that defines these functions.
 *
 * @packageDocumentation
 */

import * as walk from 'acorn-walk';
import type * as acorn from 'acorn';

import { rewriteCompoundAssignments } from './concat.transform';
import { bindRuntimeFunctions } from './runtime-bindings';

/** Result of {@link transformLargeResults}. */
export interface LargeResultsTransformResult {
  /** Number of operations handed to the runtime */
  transformedCount: number;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Node = any;

/** What the program calls each runtime function (see {@link bindRuntimeFunctions}). */
const LOCAL_NAMES = {
  __safe_args: '__ag_args',
  __safe_argList: '__ag_argList',
  __safe_restOf: '__ag_restOf',
  __safe_times: '__ag_times',
  __safe_power: '__ag_power',
  __safe_shiftLeft: '__ag_shiftLeft',
  __safe_shiftRight: '__ag_shiftRight',
} as const;
type RuntimeFunction = keyof typeof LOCAL_NAMES;

/** The operators that can make a BigInt far longer than both operands, with the runtime function for each. */
const LENGTHENING_OPERATORS: ReadonlyMap<string, RuntimeFunction> = new Map([
  ['*', '__safe_times'],
  ['**', '__safe_power'],
  ['<<', '__safe_shiftLeft'],
  ['>>', '__safe_shiftRight'],
] as const);

/** The operators whose result is a BigInt only when both operands are. */
const ARITHMETIC = new Set(['+', '-', '*', '/', '%', '**', '&', '|', '^', '<<', '>>']);

function call(name: string, args: Node[]): Node {
  return { type: 'CallExpression', callee: { type: 'Identifier', name }, arguments: args, optional: false };
}

/** Whether the value of an expression can be a BigInt, as far as its text says. */
function canBeBigInt(node: Node): boolean {
  switch (node.type) {
    case 'Literal':
      return typeof node.bigint === 'string';
    case 'TemplateLiteral':
      return false;
    case 'ParenthesizedExpression':
      return canBeBigInt(node.expression);
    case 'UnaryExpression':
      return (node.operator === '-' || node.operator === '~') && canBeBigInt(node.argument);
    case 'BinaryExpression':
      return ARITHMETIC.has(node.operator) && canBeBigInt(node.left) && canBeBigInt(node.right);
    case 'CallExpression':
      // (A `+` is a call by now)
      return !(
        node.callee.type === 'Identifier' &&
        node.callee.name === '__safe_concat' &&
        node.arguments.some((operand: Node) => !canBeBigInt(operand))
      );
    default:
      return true;
  }
}

/** Whether a pattern collects the rest of what it is given. */
function collectsRest(pattern: Node): boolean {
  return pattern.type === 'ArrayPattern' && pattern.elements.at(-1)?.type === 'RestElement';
}

/**
 * Hand the operations whose result can be far larger than their operands to the runtime (see the
 * module text).
 *
 * @param ast The program, changed in place
 * @returns The number of operations rewritten
 */
export function transformLargeResults(ast: acorn.Node): LargeResultsTransformResult {
  let transformedCount = 0;
  const used = new Set<RuntimeFunction>();
  const handTo = (name: RuntimeFunction, args: Node[]): Node => {
    used.add(name);
    return call(LOCAL_NAMES[name], args);
  };

  // `a *= b` and the like become `a = a * b`, with the target evaluated once
  for (const [operator, name] of LENGTHENING_OPERATORS) {
    const count = rewriteCompoundAssignments(ast, new Map([[`${operator}=`, LOCAL_NAMES[name]]]), {
      applies: ({ right }) => canBeBigInt(right),
      keysOnce: true,
    });
    if (count > 0) used.add(name);
    transformedCount += count;
  }

  const spreadCall = (node: Node): void => {
    const args: Node[] = node.arguments;
    const first = args.findIndex((argument) => argument.type === 'SpreadElement');
    if (first < 0) return;
    transformedCount++;
    if (first === args.length - 1) {
      // (With the number of the arguments before it)
      const before = first === 0 ? [] : [{ type: 'Literal', value: first, raw: String(first) }];
      args[first].argument = handTo('__safe_args', [args[first].argument, ...before]);
      return;
    }
    // More than one source, or arguments after it: the engine puts them into a list first, and so does this
    for (const argument of args) {
      if (argument.type === 'SpreadElement') argument.argument = call('__safe_spread', [argument.argument]);
    }
    const list = { type: 'ArrayExpression', elements: args };
    node.arguments = [
      { type: 'SpreadElement', argument: handTo('__safe_argList', [call('__safe_arrayStart', []), list]) },
    ];
  };

  walk.simple(ast, {
    CallExpression: spreadCall,
    NewExpression: spreadCall,
    VariableDeclarator: (node: Node) => {
      if (!node.init || !collectsRest(node.id)) return;
      node.init = handTo('__safe_restOf', [node.init]);
      transformedCount++;
    },
    // (As a statement only: the value of the assignment is its source)
    ExpressionStatement: ({ expression: node }: Node) => {
      if (node.type !== 'AssignmentExpression' || node.operator !== '=' || !collectsRest(node.left)) return;
      node.right = handTo('__safe_restOf', [node.right]);
      transformedCount++;
    },
    BinaryExpression: (node: Node) => {
      const name = LENGTHENING_OPERATORS.get(node.operator);
      if (name === undefined || !canBeBigInt(node.left) || !canBeBigInt(node.right)) return;
      const operands = [node.left, node.right];
      delete node.operator;
      delete node.left;
      delete node.right;
      Object.assign(node, handTo(name, operands));
      transformedCount++;
    },
  } as walk.SimpleVisitors<unknown>);

  bindRuntimeFunctions(
    ast,
    [...used].map((name) => [LOCAL_NAMES[name], name] as const),
  );
  return { transformedCount };
}
