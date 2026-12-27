/**
 * The second memory total: what a script is handed
 *
 * `memoryLimit` bounds what a script ADDS (see ./realm-memory). Copies, parsed JSON, argument lists,
 * objects, functions and the other values a program makes and forgets are no part of that total:
 * charged to it, they would refuse programs that hold next to nothing. They go into a second one,
 * which may reach {@link HANDED_OVER_FACTOR} times the limit, and 4 MB in any case. Like the first it
 * only rises: what the engine frees during the run is not given back.
 *
 * What is added to it, and where:
 *
 * - A result whose size depends on data is measured when it is there: what a built-in of the realm
 *   answers with, the rest of a pattern, the members an object literal copies, a BigInt, the text of an
 *   error (./realm-memory, `hand`), and what a method of a list of another realm answers with
 *   (./double-vm/parent-vm-bootstrap, ./realm-airlock). A proxy of the membrane is counted when it is made.
 * - Everything whose size its syntax tells (object literals, functions, classes, `new`, the start of an
 *   async function or generator, with their variables) is added up here and paid for by the deadline
 *   checks (./deadline-guard).
 *
 * The prices are bytes, close to what the engine takes for such a value in Node.js 24.
 *
 * @packageDocumentation
 */

import * as walk from 'acorn-walk';

/**
 * How many times `memoryLimit` the second total may reach. The code, the message and the tests read it from here. The
 * number, and what follows from it (128 MB with the default, a limit of 32 KB for `LEAST`, about 5,700 items and 4,000
 * keys for a copy in every step), is written out in: README.md ("What `memoryLimit` Counts"), CHANGELOG.md and
 * src/types.ts (`memoryLimit`) of this package, CHANGELOG.md of the repository, and docs/enclave
 * (core-libraries/enclave-vm/configuration, libraries/enclave, concepts/security-model, guides/security-hardening,
 * troubleshooting/faq and common-errors).
 */
export const HANDED_OVER_FACTOR = 128;

/** What the second total may reach at least: with a small limit a short program makes more than that many times it. */
const LEAST = 4 * 1024 * 1024;

/** The bytes the second total may reach with this `memoryLimit`. */
export function handedOverLimit(memoryLimit: number): number {
  return Math.max(memoryLimit * HANDED_OVER_FACTOR, LEAST);
}

/** Bytes a value is counted as, or a part of one. */
export const PRICES = {
  /** A list, without its slots */
  list: 48,
  /** A text, without its characters (two bytes each) */
  text: 24,
  /** An object literal, without its members */
  object: 24,
  /** A member written in an object literal, or by its name */
  member: 8,
  /** The same, copied from an object with more than {@link MANY_MEMBERS}: the engine keeps those in a table */
  copiedMember: 16,
  /** A new member under a computed key */
  newMember: 48,
  /** A pair of `Object.entries`, with the slot that holds it */
  pair: 72,
  /** A function, with the list that holds the variables it reads (see `variable`) */
  function: 100,
  /** A variable of a function that one inside it reads, or of one that can wait: it is kept outside the stack */
  variable: 8,
  class: 500,
  /** The start of a generator, and an error */
  generator: 500,
  error: 600,
  /** Any other object of a fixed size a built-in makes (an iterator, a Date, a promise) */
  other: 100,
  /** `new`, a call of an async function, an item of `Promise.all`, a caught error */
  made: 200,
  /** A promise, for good: something can keep it after it has settled */
  promise: 48,
  /** A call of an async function until it has ended, beside its promise (together they are `made`) */
  running: 152,
  /** A call of `then` until the promise has settled, beside its own: what waits, and the two functions of the runtime */
  waiting: 448,
  /** An object of a class of the program, without its fields but for the first {@link FREE_MEMBERS} */
  instance: 56,
  /** A proxy of the double VM's membrane */
  proxy: 512,
  /** The two proxies in front of a value from `globals` in the single VM */
  airlock: 2560,
} as const;

/** Members an object has without a table for them, at least. */
export const MANY_MEMBERS = 64;

/** Names of members a program writes that cost nothing: an empty object has room for them (see `object`). */
export const FREE_MEMBERS = 4;

/* eslint-disable @typescript-eslint/no-explicit-any -- acorn does not export per-node types */

/** Nodes with a deadline check of their own: what is in them is paid for there. */
const LOOPS = new Set(['ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement']);
/** Constructors that make something without `new` as well, by the names the transform gives them too. */
const MADE_BY_CALL = new Set(['Object', 'Date', 'RegExp'].flatMap((name) => [name, `__safe_${name}`]));
const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
/** After one of these nothing that follows in a list of statements runs. (An error is no usual way out) */
const LEAVES = new Set(['ReturnStatement', 'BreakStatement', 'ContinueStatement']);
/** Assignments that evaluate their value only where it is needed */
const LOGICAL_ASSIGNMENTS = new Set(['&&=', '||=', '??=']);

const isNode = (value: any): boolean => value !== null && typeof value === 'object';

/** Calls `visit` for every node; what is in a nested function is left out with `ownOnly`. */
export function eachNode(root: any, visit: (node: any) => void, ownOnly = false): void {
  if (!isNode(root)) return;
  if (Array.isArray(root)) {
    for (const item of root) eachNode(item, visit, ownOnly);
    return;
  }
  if (ownOnly && FUNCTIONS.has(root.type)) return;
  visit(root);
  for (const key of Object.keys(root)) eachNode(root[key], visit, ownOnly);
}

/** The names a pattern gives a value to, or declares. (A name alone is one too) */
export function namesOf(pattern: any): any[] {
  switch (pattern?.type) {
    case 'Identifier':
      return [pattern];
    case 'AssignmentPattern':
      return namesOf(pattern.left);
    case 'RestElement':
      return namesOf(pattern.argument);
    case 'ArrayPattern':
      return pattern.elements.flatMap(namesOf);
    case 'ObjectPattern':
      return pattern.properties.flatMap((property: any) => namesOf(property.value ?? property));
    default:
      return [];
  }
}

/** The names a function declares, those of its blocks included, but for the functions in it. */
function declaredIn(node: any): any[] {
  const found: any[][] = (node.params ?? []).map(namesOf);
  const visit = (inner: any): void => {
    if (inner.type === 'VariableDeclarator' || inner.type === 'ClassDeclaration') found.push(namesOf(inner.id));
    else if (inner.type === 'CatchClause') found.push(namesOf(inner.param));
  };
  eachNode(node.body, visit, true);
  return found.flat();
}

/** How many variables a function has: one that can wait keeps a place for each. */
export function variablesOf(node: any): number {
  return declaredIn(node).length;
}

/** What the prices of a program depend on beyond the place they are paid at. */
interface Declarations {
  /** The names, where they are declared, that a function inside the one that declares them mentions */
  captured: Set<any>;
  /** The classes without a parent, by the names that mean nothing else in the program */
  classes: Set<string>;
}

function declarationsOf(program: any): Declarations {
  const captured = new Set<any>();
  const classes = new Set<any>();
  // How often a name is declared or assigned
  const times = new Map<string, number>();
  const count = ({ name }: any): void => void times.set(name, (times.get(name) ?? 0) + 1);
  /** Answers with the names that are mentioned in a function, and in those inside it */
  const inFunction = (node: any): Set<string> => {
    const declared = declaredIn(node);
    const own = new Set<string>();
    const inside = new Set<string>();
    const visit = (inner: any): void => {
      if (!isNode(inner)) return;
      if (Array.isArray(inner)) return inner.forEach(visit);
      if (inner !== node && FUNCTIONS.has(inner.type)) {
        if (inner.type === 'FunctionDeclaration') declared.push(inner.id);
        for (const name of inFunction(inner)) inside.add(name);
        return;
      }
      const { type, left, init, id } = inner;
      if (type === 'Identifier') own.add(inner.name);
      // (Of a loop head, where it declares nothing)
      else if (left && type !== 'BinaryExpression') namesOf(left).forEach(count);
      else if (type === 'ClassDeclaration' && !inner.superClass) classes.add(id);
      else if (type === 'VariableDeclarator' && init?.type === 'ClassExpression' && !init.superClass) classes.add(id);
      for (const key of Object.keys(inner)) visit(inner[key]);
    };
    visit(node);
    for (const id of declared) {
      count(id);
      if (inside.has(id.name)) captured.add(id);
    }
    for (const name of own) inside.add(name);
    return inside;
  };
  inFunction(program);
  return { captured, classes: new Set([...classes].map(({ name }) => name).filter((name) => times.get(name) === 1)) };
}

/** Where these parts of a function read its `arguments`. (Any function inside that is no arrow function has its own) */
export function readsOfArguments(parts: readonly any[]): any[] {
  const reads: any[] = [];
  const visitors: Record<string, (node: any, state: unknown, visit: any) => void> = {
    Identifier: (node) => {
      if (node.name === 'arguments') reads.push(node);
    },
    // (What is read is about to be replaced: `{ arguments }` is written out)
    Property: (node, state, visit) => {
      if (node.value.name === 'arguments') node.shorthand = false;
      walk.base['Property']?.(node, state, visit);
    },
    Function: (node, state, visit) => {
      if (node.type === 'ArrowFunctionExpression') walk.base['Function']?.(node, state, visit);
    },
  };
  for (const part of parts) walk.recursive(part, undefined, visitors as walk.RecursiveVisitors<unknown>);
  return reads;
}

/** Whether running a statement can end the function or the loop it is in. */
function mayLeave(statement: any): boolean {
  let leaves = false;
  eachNode(statement, (node) => (leaves ||= LEAVES.has(node.type)), true);
  return leaves;
}

/** Whether an assignment can give an object a member under a name written in the program. */
function writesMember({ operator, left }: any): boolean {
  return operator === '=' && left.type === 'MemberExpression' && !left.computed;
}

/** Writes down what is made after it, for the next deadline check to pay (see ./deadline-guard). */
export interface CostNote {
  /** The note as a statement */
  statement(bytes: number): any;
  /** The note, then the expression */
  before(expression: any, bytes: number): any;
}

/**
 * Adds up what the values take that a pass through a function or a loop body makes by its syntax alone.
 *
 * What only some passes make (in a branch, after a `return` or a `continue` that may be taken, in a `catch`)
 * is noted there, and paid for by the next check. What is in a nested function or loop is no part of the pass.
 */
export class FixedCosts {
  /** What a member written by its name takes */
  private readonly member: number;
  private readonly declarations: Declarations;

  constructor(
    program: any,
    private readonly note: CostNote,
  ) {
    const members = new Set<string>();
    eachNode(program, (node) => {
      if (node.type === 'AssignmentExpression' && writesMember(node)) members.add(node.left.property.name);
    });
    this.member = members.size > FREE_MEMBERS ? PRICES.member : 0;
    this.declarations = declarationsOf(program);
  }

  /**
   * What every pass through these nodes makes, lists of nodes included. (Adds the notes for what only some passes
   * make.) A list is given as it is: a literal can have more items than a call takes arguments
   */
  of(...nodes: any[]): number {
    return this.all(nodes);
  }

  private all(nodes: any[]): number {
    let bytes = 0;
    for (const node of nodes) bytes += this.cost(node);
    return bytes;
  }

  /** What the variables take that a declaration, or the head of a loop, makes anew for each pass. */
  variables(names: any[]): number {
    return names.filter((id) => this.declarations.captured.has(id)).length * PRICES.variable;
  }

  private statements(list: any[]): number {
    let bytes = 0;
    // A function that is declared is there from the start
    let declared = 0;
    for (let i = list.length - 1; i >= 0; i--) {
      const statement = list[i];
      if (bytes > 0 && mayLeave(statement)) {
        list.splice(i + 1, 0, this.note.statement(bytes));
        bytes = 0;
      }
      if (statement.type === 'FunctionDeclaration') declared += PRICES.function + this.variables([statement.id]);
      else bytes += this.cost(statement);
    }
    return declared + bytes;
  }

  /** `node[key]` is evaluated in some passes only. Answers with what is left for every pass to pay. */
  private branch(node: any, key: string): number {
    const part = node[key];
    const bytes = this.cost(part);
    if (bytes === 0) return 0;
    // (`f ??= () => {}` gives the function its name, which it only has where it is written directly)
    if (FUNCTIONS.has(part.type) || part.type === 'ClassExpression') return bytes;
    if (part.type === 'BlockStatement') part.body.unshift(this.note.statement(bytes));
    else if (/Statement$/.test(part.type)) {
      node[key] = { type: 'BlockStatement', body: [this.note.statement(bytes), part] };
    } else node[key] = this.note.before(part, bytes);
    return 0;
  }

  private cost(node: any): number {
    if (!isNode(node)) return 0;
    if (Array.isArray(node)) return this.all(node);
    // (Of a loop, what runs once, before it)
    if (LOOPS.has(node.type)) return this.cost(node.type === 'ForStatement' ? node.init : node.right);
    if (FUNCTIONS.has(node.type)) return PRICES.function;
    switch (node.type) {
      case 'Literal':
        return node.regex ? PRICES.other : 0;
      case 'Identifier':
        return this.variables([node]);
      case 'BlockStatement':
      case 'StaticBlock':
        return this.statements(node.body);
      case 'IfStatement':
      case 'ConditionalExpression':
        return this.cost(node.test) + this.branch(node, 'consequent') + this.branch(node, 'alternate');
      case 'LogicalExpression':
        return this.cost(node.left) + this.branch(node, 'right');
      case 'AssignmentPattern':
        return this.cost(node.left) + this.branch(node, 'right');
      case 'SwitchStatement':
        for (const { consequent } of node.cases) {
          const bytes = this.statements(consequent);
          if (bytes > 0) consequent.unshift(this.note.statement(bytes));
        }
        return this.of(
          node.discriminant,
          node.cases.map(({ test }: any) => test),
        );
      case 'CatchClause':
        node.body.body.unshift(this.note.statement(PRICES.made + this.of(node.param, node.body)));
        return 0;
      case 'ClassDeclaration':
      case 'ClassExpression':
        return PRICES.class + this.of(node.id, node.superClass, node.body.body);
      case 'PropertyDefinition':
        // (The value of a field that is not static is made by `new`, see injectDeadlineChecks)
        return PRICES.member + (node.computed ? this.cost(node.key) : 0) + (node.static ? this.cost(node.value) : 0);
      case 'ObjectExpression': {
        // (An empty one has room for some members)
        const { properties } = node;
        const empty = properties.length === 0 ? FREE_MEMBERS * PRICES.member : 0;
        return properties.reduce(
          (total: number, { computed, kind = 'init', key }: any) =>
            total +
            (computed ? PRICES.newMember : (key?.name ?? key?.value) === '__proto__' ? PRICES.made : PRICES.member) +
            (kind === 'init' ? 0 : PRICES.other),
          PRICES.object + empty + this.all(properties),
        );
      }
      case 'RestElement':
        return PRICES.object + this.cost(node.argument);
      case 'ArrayExpression':
        return PRICES.list + this.all(node.elements);
      case 'NewExpression':
        return (
          (this.declarations.classes.has(node.callee.name) ? PRICES.instance : PRICES.made) +
          this.of(node.callee, node.arguments)
        );
      case 'YieldExpression':
        return PRICES.object + 2 * PRICES.member + this.cost(node.argument);
      case 'CallExpression': {
        const { callee } = node;
        const method = callee.type === 'MemberExpression' && !callee.computed ? callee.property.name : '';
        let made = method === 'next' ? PRICES.object + 2 * PRICES.member : 0;
        if (callee.type === 'Identifier' && MADE_BY_CALL.has(callee.name)) made = PRICES.other;
        return made + this.of(callee, node.arguments);
      }
      case 'AssignmentExpression':
        if (LOGICAL_ASSIGNMENTS.has(node.operator)) return this.cost(node.left) + this.branch(node, 'right');
        return (writesMember(node) ? this.member : 0) + this.of(node.left, node.right);
      default:
        return this.all(Object.keys(node).map((key) => (key === 'type' ? null : node[key])));
    }
  }
}
