/**
 * Deadline Guard Transform (cooperative timeout)
 *
 * The engine's watchdog, the `timeout` of `vm`, ends all JavaScript it finds in the call it is given to,
 * without running a `finally` block, a console handler or a function of the application included. A script
 * that can call the application is therefore started without it (`ExecutionContext.withoutVmTimeout`), and no
 * watchdog runs after its first `await` either (see ./script-jobs): the callback runs to its end, and the checks
 * below end the script.
 *
 * This transform makes the script check the clock itself. It inserts a call to `__ag_tick()`:
 * - at the start of every function body (arrow functions with an expression body get a block body),
 *   which bounds recursion and every callback a built-in drives (`map`, `sort`, a Proxy trap, a
 *   `toString` called by a coercion, ...);
 * - in front of what a parameter evaluates before the body starts (a default value, a computed
 *   key of a destructuring pattern);
 * - at the start of every loop body;
 * - in long code without a loop, after a number of operations (./deadline-spacing).
 *
 * `__ag_tick` is the sandbox realm's `__safe_tick`, captured once at program scope. The adapter
 * defines it; it samples the realm's clock and throws once the execution's deadline has passed, and
 * from then on throws on every call, so a script that catches the error still cannot run another
 * loop iteration or enter another function. An adapter that does not define `__safe_tick` gets a
 * no-op, so the transformed code runs unchanged there.
 *
 * Applied AFTER validation, like the computed-key guard, so the static rules see the script as
 * written and never the injected helper. `__ag_tick` is a constant of the program, and a script that
 * declares the name itself does not run (see ./runtime-names).
 *
 * With a memory limit the check is told what the values take that the pass it stands for makes by its
 * syntax (`__ag_tick(148)`, see ./handed-over), and hands the sum to the realm's accounting. A branch
 * or a `catch` that makes something only notes it (`__ag_costs.spent += 148`), and the next check pays:
 * so they are no place where a deadline ends a script, and run at a full stack as they do without a limit.
 *
 * What passes none of these checks is a built-in that calls other built-ins. The built-ins of the realm make
 * the same check ({@link RealmDeadlineChecks.builtIn}). What neither of them ends, a slow pattern for example, only
 * the watchdog does.
 *
 * @packageDocumentation
 */

import * as walk from 'acorn-walk';
import type * as acorn from 'acorn';
import { readStatementMarker } from '@enclave-vm/ast';
import { spaceChecks } from './deadline-spacing';
import { IDLE_GRACE_MS, LAST_STEPS_MS } from './execution-deadline';
import { FREE_MEMBERS, FixedCosts, PRICES, namesOf, readsOfArguments, variablesOf } from './handed-over';
import { REALM_STEPS_FN } from './realm-long-lists';

/** Name of the injected local that holds the realm's tick function. */
export const TICK_FN = '__ag_tick';

/** Name of the injected local for what a script spreads, where no accounting counts it (see `stepping` in ./realm-long-lists). */
const STEPS_FN = '__ag_steps';

/** Name of the tick function an adapter defines in the sandbox realm. */
export const REALM_TICK_FN = '__safe_tick';

/** Name of the injected local, and of the global of the realm, whose `spent` the checks look at (see ./handed-over). */
export const PROGRAM_COSTS = '__ag_costs';
const REALM_COSTS = '__safe_costs';

/**
 * How many ticks pass between two readings of the clock. A reading costs far more than the counter
 * increment, and a tick is at most one loop iteration or function entry apart from the next.
 */
export const TICKS_PER_CLOCK_CHECK = 256;

/** The same for the calls of built-ins that make the check themselves: one of them can take far longer than a step of the script. */
export const CALLS_PER_CLOCK_CHECK = 16;

/**
 * The same where no watchdog of the engine stands behind the checks (see ./script-jobs): the most ticks between two
 * readings. The distance starts at one, doubles while the ticks follow each other quickly, and is one again after a
 * reading that found more than a millisecond gone, so steps that take long (a sort of a large list in each pass of a
 * loop) are looked at one by one.
 */
export const MAX_TICKS_WITHOUT_WATCHDOG = 4;

/**
 * How many more checks pass once an execution has ended, before every further check throws.
 * Enough for what a script left behind to settle; a chain that re-arms itself is over within
 * microseconds.
 */
export const TICKS_AFTER_END = 1024;

/** What a deadline check throws once the execution it belongs to has ended. */
export const EXECUTION_ENDED_MESSAGE = 'Script execution has ended';

/** What the passes made by their syntax is handed to the accounting in amounts of this many bytes. */
const COST_BATCH = 4096;

/** What the adapter holds of the checks of one execution */
export interface RealmDeadlineChecks {
  /**
   * The execution has ended (its script has settled, either way): lets `TICKS_AFTER_END` more
   * checks pass and makes every check after those throw, so that what the script left behind
   * settles if it is about to and is stopped if it keeps going, instead of running until the
   * deadline.
   */
  end(): void;
  /** Takes `end` back while the host reads the result: its getters have the time of the script, up to the deadline */
  goesOn(): void;
  /**
   * Called with the accounting before the script starts: from here on the checks hand it what the
   * passes cost (see ./handed-over), in batches. It answers a sum that is too large with a call of the
   * check, `__safe_tick(Infinity, refusal)`: every check throws the refusal then.
   */
  payTo(hand: (bytes: number) => void): void;
  /**
   * Hands the accounting what is noted and in no batch yet, and asks it for the total: for the host, where no check may
   * follow (the end of the script, the start of a tool, after a getter of the result).
   */
  payNoted(): void;
  /**
   * Called right before the script starts: the time counts from here, as it does for `vm`, or ends when it is said to, on
   * the clock of `Date.now()`.
   */
  scriptStarts(givenDeadline?: number): void;
  /**
   * From here on no watchdog of the engine stands behind the checks. A step of the script can take any time (an operator
   * on two long BigInts, a copy of a long list), so the clock is read at least every `MAX_TICKS_WITHOUT_WATCHDOG` checks.
   */
  goOnAlone(): void;
  /**
   * The host is about to deliver a result. One that comes after the deadline gives the script `LAST_STEPS_MS` to finish
   * with it. All of them together do: the time a script has used after the results before this one counts.
   *
   * @returns Whether there is time left. Otherwise the run is over, and the result is not delivered
   */
  resultArrives(): boolean;
  /** Called when the script has given up the thread after a result, which ends the time it uses for that one */
  stepsAreDone(): void;
  /**
   * Whether the time of the script is over, by the clock: asked when it has answered. It can have come to its end between
   * two readings, or have caught what a check threw. (What the accounting refused is no matter of time)
   */
  isTimeOver(): boolean;
  /**
   * The check for the built-ins of the realm (see ./realm-checked-built-ins). Unlike the checks in the script it goes by
   * the clock after `end` as well.
   * `isLong`: what follows can take long, whether it answers or throws, so the check after this one reads the clock.
   */
  builtIn(isLong?: boolean): void;
  /**
   * Called where the host refuses the script something because its run is over: throws the timeout where that is the
   * reason. After that a script has timed out, also when it catches the error and returns.
   */
  refusedForTime(): void;
  /**
   * Called when a line for the console handler or the console of the application is ready. No check may have read the
   * clock at the start of the console call, and an object that is written can take time: where the time is over it throws
   * what a check throws, and the line is not written.
   */
  consoleCallStarts(): void;
  /**
   * Called when a callback of the application has returned that the script has called: the application had the thread, for
   * a time that has nothing to do with the number of checks, so the next check reads the clock.
   */
  callbackReturned(): void;
}

/** Result of the deadline-guard transform. */
export interface DeadlineGuardResult {
  /** Number of deadline checks that were put into the program. */
  guardedCount: number;
}

/* eslint-disable @typescript-eslint/no-explicit-any -- acorn does not export per-node types */

/** `cost` is the argument of the call, if it has one. */
function tickStatement(cost?: any): any {
  return {
    type: 'ExpressionStatement',
    expression: {
      type: 'CallExpression',
      callee: { type: 'Identifier', name: TICK_FN },
      arguments: cost === undefined ? [] : [cost],
      optional: false,
    },
  };
}

/** `__ag_costs.spent += bytes`: the next check pays it. No call, so that it runs at a full stack too, in a `catch`. */
function spend(bytes: number): any {
  return {
    type: 'AssignmentExpression',
    operator: '+=',
    left: {
      type: 'MemberExpression',
      object: { type: 'Identifier', name: PROGRAM_COSTS },
      property: { type: 'Identifier', name: 'spent' },
      computed: false,
      optional: false,
    },
    right: { type: 'Literal', value: bytes, raw: String(bytes) },
  };
}

/** An expression for `bytes`, and for the slots of each list of arguments in `lists`; none for nothing. */
function costOf(bytes: number, lists: readonly string[] = []): any {
  if (bytes === 0 && lists.length === 0) return undefined;
  return lists.reduce<any>(
    (sum, name) => ({
      type: 'BinaryExpression',
      operator: '+',
      left: sum,
      right: {
        type: 'BinaryExpression',
        operator: '*',
        left: { type: 'Literal', value: 8, raw: '8' },
        right: {
          type: 'MemberExpression',
          object: { type: 'Identifier', name },
          property: { type: 'Identifier', name: 'length' },
          computed: false,
          optional: false,
        },
      },
    }),
    { type: 'Literal', value: bytes, raw: String(bytes) },
  );
}

/** Insert a statement into a block, after any directive prologue (`'use strict'`). */
function prependToBlock(block: any, statement: any): void {
  let index = 0;
  while (
    index < block.body.length &&
    typeof block.body[index].directive === 'string' &&
    !readStatementMarker(block.body[index])
  ) {
    index++;
  }
  block.body.splice(index, 0, statement);
}

/** `(first, expression)`; without `first` the check: `(__ag_tick(), expression)`. */
function precede(expression: any, first: any = tickStatement().expression): any {
  return { type: 'SequenceExpression', expressions: [first, expression] };
}

/** The value of a field of a class, or of a parameter. A function gets its name from it where it is written directly in it. */
export function namedByField({ key, value, computed }: any): any {
  if (!value)
    return {
      type: 'UnaryExpression',
      operator: 'void',
      prefix: true,
      argument: { type: 'Literal', value: 0, raw: '0' },
    };
  if (computed || value.id || !/^(Arrow)?Function|^Class/.test(value.type)) return value;
  // (`__proto__: value` in an object literal sets the prototype, and `['__proto__']: value` makes a member of that name)
  const isPrototype = isNamedPrototype(key);
  const written = isPrototype ? '__proto__' : key.type === 'PrivateIdentifier' ? `#${key.name}` : undefined;
  const name = written === undefined ? key : { type: 'Literal', value: written, raw: `'${written}'` };
  return {
    type: 'MemberExpression',
    object: {
      type: 'ObjectExpression',
      properties: [
        { type: 'Property', key: name, value, kind: 'init', computed: isPrototype, method: false, shorthand: false },
      ],
    },
    property: name,
    computed: name.type === 'Literal',
    optional: false,
  };
}

function isNamedPrototype(key: any): boolean {
  return key.type !== 'PrivateIdentifier' && (key.name ?? key.value) === '__proto__';
}

/**
 * Whether the value of a field, or of a parameter, is a function or a class that only has its name where it is written
 * directly, so that nothing can stand before it: a computed key is evaluated once for all objects. (With a class that
 * `namedByField` names `__proto__`, by such a key, the engine puts that name over a static member `name`)
 */
function isNamedInPlace({ key, value, computed }: any): boolean {
  if (!value || value.id) return false;
  return isClass(value) ? computed || isNamedPrototype(key) : computed && /^(Arrow)?Function/.test(value.type);
}

function isClass(node: any): boolean {
  return /^Class/.test(node.type);
}

/** Put the check, or `first`, in front of what a class evaluates first: what it extends, its first computed key, or its static part. */
function guardClass(node: any, first: any = tickStatement().expression): void {
  const keyed = node.body.body.find((member: any) => member.computed);
  if (node.superClass) node.superClass = precede(node.superClass, first);
  else if (keyed) keyed.key = precede(keyed.key, first);
  else node.body.body.unshift({ type: 'StaticBlock', body: [{ type: 'ExpressionStatement', expression: first }] });
}

/** Whether an expression is a plain value that is no object. */
function isPlainPrimitive(node: any): boolean {
  return node.type === 'Literal' ? !node.regex : /^(Unary|Binary)Expression$/.test(node.type) && isPlainValue(node);
}

/** Whether an expression is a plain value: evaluating it runs no other code, also not by reading or converting an object. */
export function isPlainValue(node: any): boolean {
  switch (node?.type) {
    case undefined:
    case 'Literal':
    case 'Identifier':
    case 'ThisExpression':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      return true;
    case 'TemplateLiteral':
      return node.expressions.length === 0;
    case 'ArrayExpression':
      return node.elements.every(isPlainValue);
    case 'ObjectExpression':
      return node.properties.every(({ type, computed, value }: any) => {
        return type === 'Property' && !computed && isPlainValue(value);
      });
    case 'UnaryExpression':
      return /^(!|void|typeof)$/.test(node.operator) ? isPlainValue(node.argument) : isPlainPrimitive(node.argument);
    case 'BinaryExpression':
      return isPlainPrimitive(node.left) && isPlainPrimitive(node.right);
    case 'LogicalExpression':
      return isPlainValue(node.left) && isPlainValue(node.right);
    case 'ConditionalExpression':
      return isPlainValue(node.test) && isPlainValue(node.consequent) && isPlainValue(node.alternate);
    case 'ClassExpression':
      return (
        !node.superClass &&
        node.body.body.every((member: any) => {
          if (member.type === 'StaticBlock' || member.computed) return false;
          return member.type === 'MethodDefinition' || !member.static || isPlainValue(member.value);
        })
      );
    default:
      return false;
  }
}

/**
 * Put the check in front of everything a parameter evaluates before the function body starts:
 * a default value (`(a = expr) => ...`, also inside a destructuring pattern) and a computed key
 * of a pattern. Without it the body's own check comes too late for that code.
 */
function guardParameter(pattern: any): void {
  if (!pattern || typeof pattern !== 'object') return;
  switch (pattern.type) {
    case 'AssignmentPattern':
      // (A function that is written there runs later, and has a check of its own)
      if (!/^(Arrow)?Function/.test(pattern.right.type)) {
        const { left, right } = pattern;
        if (left.type === 'Identifier' && isNamedInPlace({ key: left, value: right, computed: false })) {
          guardClass(right);
        } else {
          pattern.right = precede(namedByField({ key: left, value: right, computed: left.type !== 'Identifier' }));
        }
      }
      guardParameter(pattern.left);
      break;
    case 'ObjectPattern':
      for (const property of pattern.properties ?? []) {
        if (property.type === 'RestElement') {
          guardParameter(property.argument);
        } else {
          if (property.computed) {
            property.key = precede(property.key);
          }
          guardParameter(property.value);
        }
      }
      break;
    case 'ArrayPattern':
      for (const element of pattern.elements ?? []) guardParameter(element);
      break;
    case 'RestElement':
      guardParameter(pattern.argument);
      break;
    default:
      break;
  }
}

/** Put the check, or `first`, in front of what a field evaluates, which is not a function that is named in place. */
function guardField(field: any, first?: any): boolean {
  if (!field) return false;
  if (isNamedInPlace(field)) guardClass(field.value, first);
  else field.value = precede(namedByField(field), first);
  return true;
}

/** Put `first` at the start of the constructor of a class, which gets the one it would have if it has none. */
function guardConstructor({ superClass, body }: any, first: any, parse: (source: string) => acorn.Node): void {
  let own = body.body.find((member: any) => member.kind === 'constructor');
  if (!own) {
    const source = superClass
      ? `extends null { constructor() { super(...${PROGRAM_COSTS}.passedOn(arguments)); } }`
      : '{ constructor() {} }';
    own = (parse(`(class ${source});`) as any).body[0].expression.body.body[0];
    body.body.push(own);
  }
  prependToBlock(own.value.body, { type: 'ExpressionStatement', expression: first });
}

/** What a call of the function makes by its syntax, and by the lists of arguments it asks for. */
function costOfCall(node: any, costs: FixedCosts): any {
  const rest = node.params.at(-1);
  const lists: string[] = [];
  if (rest?.type === 'RestElement' && rest.argument.type === 'Identifier') lists.push(rest.argument.name);
  // (What starts a generator, its `arguments` included, and a parameter that reads them, pays before the body: see
  // ./handed-over.transform)
  const own = node.type !== 'ArrowFunctionExpression' && !node.generator;
  if (own && readsOfArguments([...node.params, node.body]).length > 0) lists.push('arguments');
  const started = node.async && !node.generator ? PRICES.promise + variablesOf(node) * PRICES.variable : 0;
  return costOf(costs.of(node.params, node.body) + started + PRICES.list * lists.length, lists);
}

/** What one pass of a loop makes by its syntax: what runs once, before the first, is not part of it. */
function costOfPass(node: any, costs: FixedCosts): any {
  const head = node.init?.type === 'VariableDeclaration' && node.init.kind !== 'var' ? node.init.declarations : [];
  const variables = costs.variables(head.flatMap(({ id }: any) => namesOf(id)));
  return costOf(variables + costs.of(node.test, node.update, node.right ? node.left : null, node.body));
}

function guardFunction(node: any, cost?: any): boolean {
  if (!node.body) return false;
  for (const parameter of node.params ?? []) guardParameter(parameter);
  if (node.body.type === 'BlockStatement') {
    prependToBlock(node.body, tickStatement(cost));
    return true;
  }
  // Arrow function with an expression body: `x => expr` becomes `x => { __ag_tick(); return expr; }`.
  node.body = {
    type: 'BlockStatement',
    body: [tickStatement(cost), { type: 'ReturnStatement', argument: node.body }],
  };
  node.expression = false;
  return true;
}

function guardLoop(node: any, cost?: any): boolean {
  if (!node.body) return false;
  if (node.body.type === 'BlockStatement') {
    node.body.body.unshift(tickStatement(cost));
  } else {
    node.body = { type: 'BlockStatement', body: [tickStatement(cost), node.body] };
  }
  return true;
}

/**
 * Source of the statement that captures the realm's tick function. `typeof` on an undeclared global
 * does not throw, so this also runs where no adapter defined it.
 */
function helperSource(withCosts: boolean): string {
  const tick = `const ${TICK_FN} = (typeof ${REALM_TICK_FN} === 'function') ? ${REALM_TICK_FN} : () => {};`;
  if (!withCosts) {
    return `${tick} const ${STEPS_FN} = (typeof ${REALM_STEPS_FN} === 'function') ? ${REALM_STEPS_FN} : (source) => source;`;
  }
  return `${tick} const ${PROGRAM_COSTS} = (typeof ${REALM_COSTS} === 'function') ? ${REALM_COSTS}() : { spent: 0, passedOn: (list) => list };`;
}

/**
 * Insert a deadline check at the start of every function and loop body, and the helper it calls at
 * the top of the program.
 *
 * Mutates the AST in place. Must be given a Program node.
 *
 * @param ast Program AST to transform
 * @param parse Acorn parse function, used to build the injected helper statement
 * @param withCosts Whether each check is told what the pass it stands for makes (see ./handed-over)
 * @param isSpaced Whether long code without a loop gets checks (see ./deadline-spacing)
 * @returns Number of bodies guarded, and of fields and constructors that only got a cost
 */
export function injectDeadlineChecks(
  ast: acorn.Node,
  parse: (source: string) => acorn.Node,
  withCosts = false,
  isSpaced = true,
): DeadlineGuardResult {
  const program = ast as unknown as { type?: string; body?: unknown[] };
  if (program.type !== 'Program' || !Array.isArray(program.body)) {
    throw new Error('injectDeadlineChecks requires a Program AST node to inject its runtime helper');
  }

  let guardedCount = 0;
  const count = (guarded: boolean): void => {
    if (guarded) guardedCount++;
  };

  const costs = withCosts
    ? new FixedCosts(ast, {
        statement: (bytes) => ({ type: 'ExpressionStatement', expression: spend(bytes) }),
        before: (expression, bytes) => precede(expression, spend(bytes)),
      })
    : undefined;
  // (The walk is from the inside out: the functions and loops inside of a body have their checks when it is measured)
  const onFunction = (node: any): void => count(guardFunction(node, costs && costOfCall(node, costs)));
  const onLoop = (node: any): void => count(guardLoop(node, costs && costOfPass(node, costs)));
  const noteFields = (node: any): void => {
    if (!costs) return;
    // What a field holds is made for each object of the class, which has room for some. The first pays for the rest. The
    // constructor pays where all are functions that are named in place, and where some of those come before the first
    // that can pay: an object the base answers with can refuse one of them, and then no later field is evaluated
    const fields = node.body.body.filter((member: any) => member.type === 'PropertyDefinition' && !member.static);
    const paying = fields.filter((field: any) => !isNamedInPlace(field) || isClass(field.value));
    const others = fields.filter((field: any) => !paying.includes(field)).map(({ value }: any) => value);
    let bytes = Math.max(0, fields.length - FREE_MEMBERS) * PRICES.member + costs.of(others);
    if (bytes > 0 && (paying.length === 0 || (node.superClass && paying[0] !== fields[0]))) {
      guardConstructor(node, spend(bytes), parse);
      count(true);
      bytes = 0;
    }
    for (const field of paying) {
      bytes += costs.of(field.value);
      if (bytes > 0) count(guardField(field, spend(bytes)));
      bytes = 0;
    }
  };
  // A spread, and the rest of a list pattern, are loops of the engine. The accounting counts their steps
  const checkSteps = (source: any): any => ({
    type: 'CallExpression',
    callee: { type: 'Identifier', name: STEPS_FN },
    arguments: [source],
    optional: false,
  });
  const onSpread =
    (list: 'arguments' | 'elements') =>
    (node: any): void => {
      if (withCosts) return;
      for (const item of node[list]) if (item?.type === 'SpreadElement') item.argument = checkSteps(item.argument);
    };
  const collects = (pattern: any): boolean =>
    !withCosts && pattern.type === 'ArrayPattern' && pattern.elements.at(-1)?.type === 'RestElement';

  walk.simple(ast, {
    ArrayExpression: onSpread('elements'),
    CallExpression: onSpread('arguments'),
    NewExpression: onSpread('arguments'),
    VariableDeclarator: (node: any) => {
      if (node.init && collects(node.id)) node.init = checkSteps(node.init);
    },
    ExpressionStatement: ({ expression }: any) => {
      // (Anywhere else the assignment has a value, which is the source itself)
      if (expression.type === 'AssignmentExpression' && collects(expression.left)) {
        expression.right = checkSteps(expression.right);
      }
    },
    ArrowFunctionExpression: onFunction,
    FunctionExpression: onFunction,
    FunctionDeclaration: onFunction,
    ForStatement: onLoop,
    ForInStatement: onLoop,
    ForOfStatement: onLoop,
    WhileStatement: onLoop,
    DoWhileStatement: onLoop,
    Class: (node: any) => {
      const [field, ofClass] = [false, true].map((isStatic) =>
        node.body.body.find((member: any) => {
          return member.type === 'PropertyDefinition' && member.static === isStatic && !isPlainValue(member.value);
        }),
      );
      noteFields(node);
      count(guardField(field));
      count(guardField(ofClass));
    },
  });

  if (isSpaced) {
    // (`true`: each stands for many operations, so it reads the clock)
    const check = (): any => tickStatement({ type: 'Literal', value: true, raw: 'true' });
    guardedCount += spaceChecks(program, check, (expression) => precede(expression, check().expression));
  }

  if (guardedCount > 0) {
    const helper = parse(helperSource(withCosts)) as unknown as { body: unknown[] };
    program.body.unshift(...helper.body);
  }

  return { guardedCount };
}

/**
 * Source of an expression that, evaluated in a sandbox realm BEFORE any script code, defines the
 * realm's `__safe_tick` for an execution that may run for `timeoutMs`.
 *
 * It captures the realm's own `Date.now` (so nothing the script does to `Date` afterwards matters)
 * and installs `__safe_tick` as a read-only global. What it throws is a string: an inert value in a
 * script's `catch`, and the adapters already report a thrown string as the error message.
 *
 * The expression's value is an object of that realm, for the adapter alone (see {@link RealmDeadlineChecks}).
 */
export function realmTickSource(timeoutMs: number): string {
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : 0;
  return `
(function (timeoutMs) {
  'use strict';
  var now = Date.now;
  // None until the script starts: what the runtime does with the built-ins before that is not the script's time. And no
  // positive timeout means no deadline.
  var deadline = Infinity;
  var expired = false;
  // The checks since the clock was read, and how many of them make the next reading
  var count = 0;
  var distance = ${TICKS_PER_CLOCK_CHECK};
  // The same for the calls of built-ins
  var calls = 0;
  // Without a watchdog the distance follows the time the steps of the script take
  var isAlone = false;
  var lastReading = 0;
  // The next check reads the clock, whatever the count is
  var readNext = false;
  // After the deadline: when the result came that the script goes on with, how much time is left for such results in all,
  // and until when that is
  var arrival = 0;
  var stepsLeft = ${LAST_STEPS_MS};
  var lastSteps = 0;
  // Set when the execution has ended; what the script left behind then gets graceLeft more
  // checks to settle in.
  var ended = false;
  var graceLeft = ${TICKS_AFTER_END};
  // Whether that is why the checks refuse. It is not the end of the time there is for reading the result
  var isGraceOver = false;
  var hand = null;
  // What the script made by its syntax since it paid the last time
  // (Not \`{ __proto__: null }\`: the engine keeps such an object as a dictionary, and every check reads this one)
  var costs = { spent: 0, passedOn: passedOn };
  Object.setPrototypeOf(costs, null);
  Object.seal(costs);
  // (The program asks for it once, before the script runs: no value of the script is what the checks read)
  var forProgram = costs;
  var timeoutMessage = 'Script execution timed out after ' + timeoutMs + 'ms';
  var message = timeoutMessage;
  // A constructor that is not written passes its arguments on as they are. One that is written spreads them: the iterator
  // it uses yields as many as there are
  var getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  var iteratorSymbol = Symbol.iterator;
  var listSteps = Object.getPrototypeOf([][iteratorSymbol]());
  var listStep = listSteps.next;
  function passedOn(list) {
    var held = getOwnPropertyDescriptor(listSteps, 'next');
    if (held !== undefined && held.value === listStep) return list;
    var at = 0;
    var items = { __proto__: null };
    items[iteratorSymbol] = function () {
      return {
        next: function () {
          return at < list.length ? { done: false, value: list[at++] } : { done: true, value: undefined };
        }
      };
    };
    return items;
  }
  function pay(refusal) {
    if (refusal !== undefined) {
      // From here on every check refuses, also that of a pass that makes nothing
      expired = true;
      isGraceOver = false;
      message = refusal;
      return;
    }
    // (Paid off after the call: at a full stack it can fail, and the next check pays)
    if (hand !== null) hand(typeof costs.spent === 'number' ? costs.spent : 0);
    try {
      costs.spent = 0;
    } catch (error) {
      // A script that runs without the transform can take the counter, and freeze it
    }
  }
  function check() {
    if (!expired) {
      if (ended) {
        if (graceLeft-- > 0) return;
        isGraceOver = true;
      } else {
        count = 0;
        readNext = false;
        var reading = now();
        if (reading < deadline || reading < lastSteps) {
          if (isAlone) {
            if (reading - lastReading > 1) distance = 1;
            else if (distance < ${MAX_TICKS_WITHOUT_WATCHDOG}) distance *= 2;
          }
          lastReading = reading;
          return;
        }
      }
      expired = true;
    }
    throw message;
  }
  Object.defineProperty(globalThis, ${JSON.stringify(REALM_TICK_FN)}, {
    // (Small, so that the engine can put it into the function that calls it)
    value: function (cost, refusal) {
      if (typeof cost === 'number' && cost > 0) costs.spent += cost;
      if (costs.spent >= ${COST_BATCH}) pay(refusal);
      if (expired || ended || readNext || ++count >= distance || (cost === true && isAlone)) check();
    },
    writable: false,
    configurable: false,
    enumerable: false
  });
  Object.defineProperty(globalThis, ${JSON.stringify(REALM_COSTS)}, {
    value: function () {
      var given = forProgram;
      forProgram = undefined;
      return given;
    },
    writable: false,
    configurable: false,
    enumerable: false
  });
  return Object.freeze({
    __proto__: null,
    end: function () {
      if (!expired && !ended) {
        ended = true;
        expired = isGraceOver;
        message = ${JSON.stringify(EXECUTION_ENDED_MESSAGE)};
      }
    },
    goesOn: function () {
      if (!ended) return;
      ended = false;
      if (isGraceOver) expired = false;
      message = timeoutMessage;
    },
    payTo: function (accounting) {
      hand = accounting;
    },
    payNoted: function () {
      pay();
    },
    scriptStarts: function (givenDeadline) {
      lastReading = now();
      if (timeoutMs > 0) deadline = givenDeadline === undefined ? lastReading + timeoutMs : givenDeadline;
    },
    goOnAlone: function () {
      if (isAlone) return;
      isAlone = true;
      distance = 1;
    },
    resultArrives: function () {
      var reading = now();
      if (reading < deadline || arrival > 0) return true;
      if (stepsLeft <= 0 || (expired && message === timeoutMessage)) return false;
      arrival = lastReading = reading;
      lastSteps = reading + stepsLeft;
      return true;
    },
    stepsAreDone: function () {
      if (arrival === 0) return;
      stepsLeft -= now() - arrival;
      arrival = 0;
    },
    isTimeOver: function () {
      if (!expired && !ended) {
        var reading = now();
        expired = reading >= deadline && reading >= lastSteps;
      }
      return expired && message === timeoutMessage;
    },
    builtIn: function (isLong) {
      if (expired || readNext || ++calls >= ${CALLS_PER_CLOCK_CHECK} || calls >= distance) {
        calls = 0;
        if (expired || !ended || now() >= deadline + ${IDLE_GRACE_MS}) check();
      }
      if (isLong === true) readNext = true;
    },
    // (With a late result the script has a little more time. The error it gets then is the one of the host, but it does
    // not go on after it)
    refusedForTime: function () {
      if (ended) return;
      var reading = now();
      if (reading < deadline) return;
      var hasLateResult = !expired && reading < lastSteps;
      expired = true;
      if (!hasLateResult) throw message;
    },
    consoleCallStarts: function () {
      if (!ended) check();
    },
    callbackReturned: function () {
      readNext = true;
    }
  });
})(${timeout})
`.trim();
}
