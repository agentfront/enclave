/**
 * Deadline Guard Transform (cooperative timeout)
 *
 * `vm`'s `timeout` only bounds the synchronous run of the script evaluation that it was passed to.
 * A script is an async function: everything after its first `await` runs as a promise job on the
 * host's event loop, outside that watchdog. The enclave's own timer cannot stop it either, because a
 * timer only fires between jobs, and a script that never yields never lets one fire. So
 * `await 0; <busy work>` used to run for as long as it liked, on the host's only thread.
 *
 * Nor is that watchdog set for every script. It ends all JavaScript it finds in the call, without
 * running a `finally` block, a console handler or a function of the application included. A script
 * that can call the application before its first `await` is therefore started without it
 * (`ExecutionContext.withoutVmTimeout`): the callback runs to its end, and the checks below end the
 * script.
 *
 * This transform makes the script check the clock itself. It inserts a call to `__ag_tick()`:
 * - at the start of every function body (arrow functions with an expression body get a block body),
 *   which bounds recursion and every callback a built-in drives (`map`, `sort`, a Proxy trap, a
 *   `toString` called by a coercion, ...);
 * - in front of what a parameter evaluates before the body starts (a default value, a computed
 *   key of a destructuring pattern);
 * - at the start of every loop body.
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
 * What this does not bound: built-in calls that do all their work natively, one or several with no
 * function entry or loop iteration between them (the memory limits bound those), and a script run
 * with `transform: false`.
 *
 * @packageDocumentation
 */

import * as walk from 'acorn-walk';
import type * as acorn from 'acorn';
import { readStatementMarker } from '@enclave-vm/ast';
import { FREE_MEMBERS, FixedCosts, PRICES, eachNode, namesOf, readsOfArguments, variablesOf } from './handed-over';

/** Name of the injected local that holds the realm's tick function. */
export const TICK_FN = '__ag_tick';

/** Name of the tick function an adapter defines in the sandbox realm. */
export const REALM_TICK_FN = '__safe_tick';

/** Name of the injected local, and of the global of the realm, whose `spent` the checks look at (see ./handed-over). */
const COSTS = '__ag_costs';
const REALM_COSTS = '__safe_costs';

/**
 * How many ticks pass between two readings of the clock. A reading costs far more than the counter
 * increment, and a tick is at most one loop iteration or function entry apart from the next.
 */
export const TICKS_PER_CLOCK_CHECK = 256;

/**
 * The same until the first `await` of a script that is started without the `timeout` of `vm` (see
 * `ExecutionContext.withoutVmTimeout`): the most ticks between two readings. The distance starts at
 * one, doubles while the ticks follow each other quickly, and is one again after a reading that
 * found more than a millisecond gone, so steps that take long (a sort of a large list in each pass
 * of a loop) are looked at one by one.
 */
export const MAX_TICKS_PER_CLOCK_CHECK_AT_START = 4;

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
  /**
   * Called with the accounting before the script starts: from here on the checks hand it what the
   * passes cost (see ./handed-over), in batches. It answers a sum that is too large with a call of the
   * check, `__safe_tick(Infinity, refusal)`: every check throws the refusal then.
   */
  payTo(hand: (bytes: number) => void): void;
  /**
   * Called right before a script that is started without the `timeout` of `vm`. Until its first
   * `await` these checks stand in for it: the time counts from here, as it does for `vm`, and the
   * clock is read at least every `MAX_TICKS_PER_CLOCK_CHECK_AT_START` checks.
   */
  scriptStarts(): void;
  /**
   * Called when that start has returned, at the script's first `await` or its end: from here on the
   * clock is read every `TICKS_PER_CLOCK_CHECK` checks, as in every other script.
   */
  startIsOver(): void;
  /**
   * Called around each line that the console handler or the console of the application writes. The
   * application has the thread there, for a time that has nothing to do with the number of checks, so
   * the next check reads the clock. That holds from the first line that starts before the deadline
   * until the script gives up the thread in time: one that goes on after the deadline with a tool
   * result that was delivered late may go on for a few steps.
   *
   * `consoleCallStarts` is called when the line is ready. Where the script has had the thread since
   * before the deadline, as until its first `await`, and the deadline has passed (at the start of the
   * console call no check may have read the clock, and an object that is written can take time), it
   * throws what a check throws, and the line is not written.
   */
  consoleCallStarts(): void;
  consoleCallReturned(): void;
}

/** Result of the deadline-guard transform. */
export interface DeadlineGuardResult {
  /** Number of function and loop bodies that received a deadline check. */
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
      object: { type: 'Identifier', name: COSTS },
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

/** Insert the check into a block, after any directive prologue (`'use strict'`). */
function prependToBlock(block: any, cost?: any): void {
  let index = 0;
  while (
    index < block.body.length &&
    typeof block.body[index].directive === 'string' &&
    !readStatementMarker(block.body[index])
  ) {
    index++;
  }
  block.body.splice(index, 0, tickStatement(cost));
}

/** `(first, expression)`; without `first` the check: `(__ag_tick(), expression)`. */
function precede(expression: any, first: any = tickStatement().expression): any {
  return { type: 'SequenceExpression', expressions: [first, expression] };
}

/** The value of a field of a class, or of a parameter. A function gets its name from it where it is written directly in it. */
function namedByField({ key, value, computed }: any): any {
  if (!value)
    return {
      type: 'UnaryExpression',
      operator: 'void',
      prefix: true,
      argument: { type: 'Literal', value: 0, raw: '0' },
    };
  if (computed || !/^(Arrow)?Function|^Class/.test(value.type)) return value;
  const name =
    key.type === 'PrivateIdentifier' ? { type: 'Literal', value: `#${key.name}`, raw: `'#${key.name}'` } : key;
  return {
    type: 'MemberExpression',
    object: {
      type: 'ObjectExpression',
      properties: [
        { type: 'Property', key: name, value, kind: 'init', computed: false, method: false, shorthand: false },
      ],
    },
    property: name,
    computed: name.type === 'Literal',
    optional: false,
  };
}

/**
 * Whether the value of a field is a function or a class that gets its name from a computed key. Nothing can stand
 * before it then: it only has the name where it is written directly, and the key is evaluated once for all objects.
 */
function isNamedByKey({ value, computed }: any): boolean {
  return computed && !!value && !value.id && /^(Arrow)?Function|^Class/.test(value.type);
}

/** `#name;` in a class: a field that no code sees. */
function privateField(name: string): any {
  return {
    type: 'PropertyDefinition',
    static: false,
    computed: false,
    key: { type: 'PrivateIdentifier', name },
    value: null,
  };
}

/** A private name the program has not: one of the class itself, or of a class around it that a method reads. */
function unusedPrivateName(program: any): string {
  const used = new Set<string>();
  eachNode(program, (node) => {
    if (node.type === 'PrivateIdentifier') used.add(node.name);
  });
  let name = COSTS;
  while (used.has(name)) name += '_';
  return name;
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
        pattern.right = precede(namedByField({ key: left, value: right, computed: left.type !== 'Identifier' }));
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

/** What a call of the function makes by its syntax, and by the lists of arguments it asks for. */
function costOfCall(node: any, costs: FixedCosts): any {
  const rest = node.params.at(-1);
  const lists: string[] = [];
  if (rest?.type === 'RestElement' && rest.argument.type === 'Identifier') lists.push(rest.argument.name);
  if (node.type !== 'ArrowFunctionExpression' && readsOfArguments([node.body]).length > 0) lists.push('arguments');
  // (What starts a generator, and a parameter that reads `arguments`, pays before the body: see ./handed-over.transform)
  const started = node.async && !node.generator ? PRICES.made + variablesOf(node) * PRICES.variable : 0;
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
    prependToBlock(node.body, cost);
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
  if (!withCosts) return tick;
  return `${tick} const ${COSTS} = (typeof ${REALM_COSTS} === 'function') ? ${REALM_COSTS}() : { spent: 0 };`;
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
 * @returns Number of bodies guarded
 */
export function injectDeadlineChecks(
  ast: acorn.Node,
  parse: (source: string) => acorn.Node,
  withCosts = false,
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
  walk.simple(ast, {
    ArrowFunctionExpression: onFunction,
    FunctionExpression: onFunction,
    FunctionDeclaration: onFunction,
    ForStatement: onLoop,
    ForInStatement: onLoop,
    ForOfStatement: onLoop,
    WhileStatement: onLoop,
    DoWhileStatement: onLoop,
    ClassBody: ({ body }: any) => {
      if (!costs) return;
      // What a field holds is made for each object of the class, which has room for some. The first pays for the rest
      const fields = body.filter((node: any) => node.type === 'PropertyDefinition' && !node.static);
      const paying = fields.filter((field: any) => !isNamedByKey(field));
      const others = fields.filter(isNamedByKey).map(({ value }: any) => value);
      let bytes = Math.max(0, fields.length - FREE_MEMBERS) * PRICES.member + costs.of(others);
      if (bytes > 0 && paying.length === 0) {
        paying.push(privateField(unusedPrivateName(ast)));
        body.push(paying[0]);
      }
      for (const field of paying) {
        bytes += costs.of(field.value);
        if (bytes > 0) field.value = precede(namedByField(field), spend(bytes));
        bytes = 0;
      }
    },
  });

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
  // No positive timeout means no deadline.
  var deadline = timeoutMs > 0 ? now() + timeoutMs : Infinity;
  var expired = false;
  // The checks since the clock was read, and how many of them make the next reading
  var count = 0;
  var distance = ${TICKS_PER_CLOCK_CHECK};
  // Between scriptStarts and startIsOver the distance follows the time the steps of the script take
  var starting = false;
  var lastReading = 0;
  // The script has the thread since before the deadline, and has made a console call
  var inTime = false;
  // The next check reads the clock, whatever the count is
  var readNext = false;
  // A promise job: it runs when the script gives up the thread, before all that a later result starts
  async function forgetConsoleCalls() {
    await undefined;
    inTime = false;
    // (Kept when the script had the thread until after the deadline: its next check ends it)
    if (now() < deadline) readNext = false;
  }
  // Set when the execution has ended; what the script left behind then gets graceLeft more
  // checks to settle in.
  var ended = false;
  var graceLeft = ${TICKS_AFTER_END};
  var hand = null;
  // What the script made by its syntax since it paid the last time
  // (Not \`{ __proto__: null }\`: the engine keeps such an object as a dictionary, and every check reads this one)
  var costs = { spent: 0 };
  Object.setPrototypeOf(costs, null);
  Object.seal(costs);
  // (The program asks for it once, before the script runs: no value of the script is what the checks read)
  var forProgram = costs;
  var message = 'Script execution timed out after ' + timeoutMs + 'ms';
  function pay(refusal) {
    if (refusal !== undefined) {
      // From here on every check refuses, also that of a pass that makes nothing
      expired = true;
      message = refusal;
      return;
    }
    var bytes = costs.spent;
    costs.spent = 0;
    if (hand === null) return;
    try {
      hand(bytes);
    } catch (error) {
      // (At a full stack it can be the call that failed: the next check pays)
      costs.spent += bytes;
      throw error;
    }
  }
  function check() {
    if (!expired) {
      if (ended) {
        if (graceLeft-- > 0) return;
      } else {
        count = 0;
        readNext = false;
        var reading = now();
        if (reading < deadline) {
          if (starting) {
            if (reading - lastReading > 1) distance = 1;
            else if (distance < ${MAX_TICKS_PER_CLOCK_CHECK_AT_START}) distance *= 2;
            lastReading = reading;
          }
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
      if (expired || ended || readNext || ++count >= distance) check();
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
        message = ${JSON.stringify(EXECUTION_ENDED_MESSAGE)};
      }
    },
    payTo: function (accounting) {
      hand = accounting;
    },
    scriptStarts: function () {
      starting = true;
      distance = 1;
      lastReading = now();
      if (timeoutMs > 0) deadline = lastReading + timeoutMs;
    },
    startIsOver: function () {
      starting = false;
      distance = ${TICKS_PER_CLOCK_CHECK};
    },
    consoleCallStarts: function () {
      if (now() < deadline) {
        if (!inTime) forgetConsoleCalls();
        inTime = true;
      } else if ((starting || inTime) && !ended) {
        expired = true;
        throw message;
      }
    },
    consoleCallReturned: function () {
      readNext = inTime;
    }
  });
})(${timeout})
`.trim();
}
