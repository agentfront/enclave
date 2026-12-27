/**
 * Deadline checks in long code without a loop
 *
 * The checks at the start of functions and loop passes (./deadline-guard) say nothing about what stands between two of
 * them: a script can write ten thousand operations one after the other, and one can take milliseconds (a long text made a
 * date or a BigInt, two long BigInts divided). So a step of the script is at most {@link OPERATIONS_PER_TICK} of them: where
 * more can follow each other there is a check in between, in front of a statement or of an operand. It reads the clock: what
 * came before it can have been quick.
 *
 * A statement or an operand that has no more of them is never cut: the check is in front of all of it. So none comes between
 * a call and its handler, as in `load(id).catch(report)`, where an error would leave the promise of the call to nobody.
 *
 * Counted is what can run in a row. A branch may not run, and a `break` or an error can leave a block early, so a check in
 * there counts for the code in there only. A short function or loop has fewer operations than that, and stays as it is.
 *
 * @packageDocumentation
 */

/** The most operations of a script between two checks, not counting those of the functions it calls. */
export const OPERATIONS_PER_TICK = 8;

/* eslint-disable @typescript-eslint/no-explicit-any -- acorn does not export per-node types */

const QUICK_OPERATORS = new Set(['!', 'typeof', 'void', 'delete']);

/** What the checks and the accounting of the enclave put into the code (see ./deadline-guard): it takes hardly any time */
const isOfEnclave = (node: any): boolean => node.type === 'Identifier' && node.name.startsWith('__ag_');

/** Whether a node is an operation of its own, besides those in it: its time can depend on how long a value is */
function isOperation(node: any): boolean {
  switch (node.type) {
    case 'BinaryExpression':
    case 'UpdateExpression':
    case 'NewExpression':
    case 'TaggedTemplateExpression':
    case 'SpreadElement':
    case 'RestElement':
      return true;
    case 'UnaryExpression':
      return !QUICK_OPERATORS.has(node.operator);
    case 'CallExpression':
      return !isOfEnclave(node.callee);
    case 'AssignmentExpression':
      return node.operator !== '=' && !(node.left.type === 'MemberExpression' && isOfEnclave(node.left.object));
    case 'TemplateLiteral':
      return node.expressions.length > 0;
    case 'MemberExpression':
      return node.computed && node.property.type !== 'Literal';
    default:
      return false;
  }
}

const isNode = (value: any): boolean => typeof value?.type === 'string';
const isFunction = (node: any): boolean => /^(Arrow)?Function/.test(node.type);
/** A function or a class can have its name from where it is written, so nothing is put in front of it */
const isNamedByPlace = (node: any): boolean => /^(Arrow)?Function|^Class/.test(node.type);

/**
 * Put checks into a program that has those of ./deadline-guard
 *
 * @param statement Makes the statement that is a check
 * @param precede Makes the expression that is a check and then this one
 * @returns How many there are
 */
export function spaceChecks(program: any, statement: () => any, precede: (expression: any) => any): number {
  let placed = 0;
  // The operations seen so far in the function
  let seen = 0;

  const sizes = new Map<unknown, number>();
  /** The most operations of a node, without those of the functions in it */
  const sizeOf = (node: any): number => {
    const known = sizes.get(node);
    if (known !== undefined) return known;
    let size = isOperation(node) ? 1 : 0;
    if (!isFunction(node)) {
      for (const value of Object.values(node).flat()) if (isNode(value)) size += sizeOf(value);
    }
    sizes.set(node, size);
    return size;
  };
  /** Whether a check is due in front of a node that comes after so many operations */
  const isDue = (node: any, since: number): boolean =>
    since >= OPERATIONS_PER_TICK || (sizeOf(node) <= OPERATIONS_PER_TICK && since + sizeOf(node) > OPERATIONS_PER_TICK);

  /** `since`: how many operations there can have been when the node begins. Answers with how many there are at its end. */
  const visit = (node: any, since: number): number => {
    const before = seen;
    /** For what need not run from its first to its last operation: no check in there counts */
    const atMost = (): number => Math.min(since + seen - before, OPERATIONS_PER_TICK);
    switch (node.type) {
      case 'Program':
      case 'BlockStatement':
      case 'StaticBlock':
        return visitList(node, 'body', since);
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        for (const param of node.params) visit(param, 0);
        visit(node.body, 0);
        seen = before;
        return since;
      case 'ClassBody':
        return visitClass(node, since);
      // (What a pattern holds are places to write to: only its defaults and computed names are evaluated)
      case 'ArrayPattern':
        return node.elements.reduce((count: number, item: any) => (item ? visit(item, count) : count), since);
      case 'ObjectPattern':
        return node.properties.reduce((count: number, item: any) => {
          if (item.type === 'RestElement') return visit(item, count);
          return visit(item.value, item.computed ? visit(item.key, count) : count);
        }, since);
      case 'AssignmentPattern':
        operand(node, 'right', visit(node.left, since));
        return atMost();
      case 'IfStatement':
      case 'ConditionalExpression': {
        const tested = visit(node.test, since);
        for (const branch of ['consequent', 'alternate']) if (node[branch]) operand(node, branch, tested);
        return atMost();
      }
      case 'LogicalExpression':
        operand(node, 'right', visit(node.left, since));
        return atMost();
      case 'SwitchStatement': {
        visit(node.discriminant, since);
        for (const part of node.cases) {
          if (part.test) visit(part.test, atMost());
          visitList(part, 'consequent', atMost());
        }
        return atMost();
      }
      case 'TryStatement':
        visit(node.block, since);
        // (With its own count: a short one runs at a full stack as it is written)
        for (const other of [node.handler, node.finalizer]) if (other) visit(other, 0);
        return atMost();
      case 'LabeledStatement':
      case 'ChainExpression':
        visitAll(node, since);
        return atMost();
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement':
      case 'WhileStatement':
      case 'DoWhileStatement': {
        // (The check of each pass is at the start of the body)
        for (const key of ['init', 'right']) if (node[key]) visit(node[key], since);
        for (const key of ['left', 'test', 'update', 'body']) if (node[key]) visit(node[key], 0);
        return atMost();
      }
      default: {
        const count = visitAll(node, since);
        if (!isOperation(node)) return count;
        seen++;
        return count + 1;
      }
    }
  };

  /** The nodes in a node one after the other, in the order in which they are written */
  const visitAll = (node: any, since: number): number => {
    let count = since;
    for (const key of Object.keys(node)) {
      const value = node[key];
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
          if (isNode(value[i])) count = sizeOf(value[i]) > 0 ? operand(value, i, count) : visit(value[i], count);
        }
      } else if (isNode(value)) {
        count = isOperand(node, key) ? operand(node, key, count) : visit(value, count);
      }
    }
    return count;
  };

  const isOperand = (node: any, key: string): boolean =>
    (node.type === 'BinaryExpression' && key === 'right') ||
    (node.type === 'UnaryExpression' && !QUICK_OPERATORS.has(node.operator)) ||
    (node.type === 'MemberExpression' && key === 'property' && node.computed) ||
    (node.type === 'Property' && key === 'value' && node.kind === 'init' && !node.method && !node.shorthand);

  /** What is evaluated right where it is written: with a check in front of it where that is due */
  const operand = (holder: any, key: string | number, since: number): number => {
    const node = holder[key];
    const isExpression = /Expression$|^(Identifier|TemplateLiteral)$/.test(node.type) && !isNamedByPlace(node);
    if (!isDue(node, since) || !isExpression) return visit(node, since);
    const count = visit(node, 0);
    holder[key] = precede(node);
    placed++;
    return count;
  };

  const visitList = (holder: any, key: string, since: number): number => {
    const list: any[] = holder[key];
    // (Made anew: a list of thousands of statements would be moved for each check that is put into it)
    const spaced: any[] = [];
    let count = since;
    for (const item of list) {
      if (sizeOf(item) > 0 && isDue(item, count)) {
        spaced.push(statement());
        placed++;
        count = 0;
      }
      spaced.push(item);
      count = visit(item, count);
    }
    if (spaced.length > list.length) holder[key] = spaced;
    return count;
  };

  const visitClass = (body: any, since: number): number => {
    let count = since;
    let ofObject = 0;
    for (const member of body.body) {
      if (member.computed) count = visit(member.key, count);
      if (member.type === 'StaticBlock') count = visit(member, count);
      else if (member.value) {
        const isField = member.type === 'PropertyDefinition';
        const start = !isField ? 0 : member.static ? count : ofObject;
        const end = isField ? operand(member, 'value', start) : visit(member.value, 0);
        if (isField && member.static) count = end;
        else if (isField) ofObject = end;
      }
    }
    return count;
  };

  visit(program, 0);
  return placed;
}
