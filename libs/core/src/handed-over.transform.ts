/**
 * Handed-over transform
 *
 * Some syntax copies data without calling anything: `{...object}`, `{ a, ...rest }`, `[a, ...rest]`, an
 * operator on a BigInt. This transform hands what is copied to the realm's accounting (see
 * ./handed-over and `realmArrayAccountingSource` in ./realm-memory):
 *
 * - `{...source}` becomes `{...__ag_members(source)}`.
 * - A pattern with a rest element stays as it is written, so that its defaults, its computed keys and the names it
 *   declares mean what they mean without a limit. Its source passes through a function, which answers with the source
 *   itself, or with something that gives the pattern what the source gives and counts what the rest element collects:
 *   `{ a, ...rest } = __ag_membersOf(source)` and `[a, ...rest] = __ag_rest(source)`. (Where the latter is all of a
 *   declaration or of a statement `@enclave-vm/ast` has written it already, as `__ag_restOf`.)
 * - A pattern inside a pattern gets its source from the one around it. Where one inside collects, the function is told
 *   the {@link Shape} of the whole, and does the same for the parts: `{ a: [b, ...c], d } = __ag_from(source, shape)`.
 *   A default in it is a source of its own, and so is the list of a rest element that has a pattern:
 *   `[a, ...{ [__ag_noted()]: {}, [__ag_none()]: { [__ag_rested(shape)]: [b, ...c] } = __ag_parts() }]`. That list has
 *   no name. A getter of the runtime, under the name `__ag_noted` answers with, notes the list it is read from. Nothing
 *   has a member under the name `__ag_none` answers with, so the default is taken: `__ag_parts`, which has that list.
 * - Where the value of such an assignment is used, `__ag_source(pattern = source)` answers with the source.
 * - A pattern without a source that is written out gets one: in the head of a loop and in a `catch` a name takes its
 *   place, and the block that follows begins with the pattern. For a parameter it is a rest parameter, in which each
 *   parameter from that one on follows in its place: `([a, ...b], c = 1) => d` becomes
 *   `(__ag_part0, __ag_part1 = void 0, ...{ length: __ag_part2, [__ag_counted(__ag_part2)]: { [__ag_given(__ag_part0, shape)]: [a, ...b], [__ag_given(__ag_part1)]: c = 1 } = __ag_values() }) => d`.
 *   `__ag_values` answers with what has the value `__ag_given` was given under the name that answers with. `__ag_counted`
 *   is `__ag_none`, and counts the list, which the engine keeps as long as the call. Beside a rest parameter `...e` it is
 *   `...{ [__ag_noted()]: {}, [__ag_none()]: { …, list: e } = __ag_parts() }`.
 * - A generator exists before its body runs, so its parameters pay for it, and for the lists of its arguments: the one of
 *   a parameter like that, where nothing else counts it, and `arguments`, where they are read anywhere in it.
 *   `(a, ...{ length: __ag_part0, [__ag_started(500, 1, __ag_part0)]: {} })`
 * - `arguments` in a parameter becomes `__ag_arguments(arguments)`. (In a body the check at its start pays for the list)
 * - The text of an error can have a long name in it: a `catch` begins with `__ag_caught(error)`, and an async function
 *   does the same with an error that leaves it. At a full stack that call fails, where a `catch` runs without a limit:
 *   it goes on then, with the error of that call, `try { __ag_caught(error); } catch (other) { error = other; }`.
 *   What a parameter of an async function evaluates is in an arrow function that does the same: `async (a = b.c) => a`
 *   becomes `async (a = (() => { try { return b.c; } catch … })()) => a`.
 * - A call of an async function counts more until it has ended: `__ag_begins()` at the start of its body, and `__ag_ends()`
 *   in a `finally`.
 * - The match `exec` of a pattern answers with is measured where it is called, `__ag_matched(pattern.exec(text))`. (With
 *   `bigInts` it is `pattern.exec(__ag_asked(text))`: a match keeps the text it was found in, which is new for a BigInt.) A
 *   program that has patterns and reads the method in another way has `__ag_measureExec()` at its start instead: from
 *   there on `exec` measures every match itself. Where a key is only known at run time `__ag_named(key)` looks at it.
 * - With `bigInts`, the result of an operator that can be a BigInt passes through `__ag_made`, and a computed name of a
 *   member, where the engine makes a text of a BigInt, through `__ag_asText`. (`named`: the program says that it has
 *   them. Only then the `constructor` of patterns is measured, which slows down all of them.)
 *
 * Applied after the memory transforms and before the deadline checks, for the VM adapters only.
 *
 * @packageDocumentation
 */

import * as walk from 'acorn-walk';
import type * as acorn from 'acorn';
import { isPlainValue, namedByField } from './deadline-guard';
import { PRICES, eachNode, namesOf, readsOfArguments, variablesOf } from './handed-over';
import { LONG_TEXT, REST_SOURCE_FN } from './realm-memory';

/** The names of the program, with the function or symbol of the realm each one stands for. */
const RUNTIME = {
  __ag_members: '__safe_members',
  __ag_membersOf: '__safe_membersOf',
  __ag_rest: REST_SOURCE_FN,
  __ag_from: '__safe_from',
  __ag_source: '__safe_source',
  __ag_noted: '__safe_noted',
  __ag_none: '__safe_none',
  __ag_parts: '__safe_parts',
  __ag_values: '__safe_values',
  __ag_counted: '__safe_counted',
  __ag_given: '__safe_given',
  __ag_rested: '__safe_rested',
  __ag_started: '__safe_started',
  __ag_arguments: '__safe_arguments',
  __ag_caught: '__safe_caught',
  __ag_begins: '__safe_begins',
  __ag_ends: '__safe_ends',
  __ag_matched: '__safe_matched',
  __ag_asked: '__safe_asked',
  __ag_made: '__safe_made',
  __ag_asText: '__safe_asText',
  __ag_named: '__safe_named',
  __ag_measureExec: '__safe_measureExec',
} as const;
type RuntimeName = keyof typeof RUNTIME;

/* eslint-disable @typescript-eslint/no-explicit-any -- acorn does not export per-node types */

/** The operators whose result is a BigInt where both operands are, but for the ones that have a function of the runtime. */
const BIGINT_OPERATORS = new Set(['-', '/', '%', '&', '|', '^']);

const identifier = (name: string): any => ({ type: 'Identifier', name });
const literal = (value: string | number): any => ({ type: 'Literal', value, raw: JSON.stringify(value) });
/** (Its key is marked as one that is written here) */
const property = (key: any, value: any): any => ({
  type: 'Property',
  key: Object.assign(key, { __agKey: true }),
  value,
  kind: 'init',
  computed: true,
  method: false,
  shorthand: false,
});
/** `length: part`, in a pattern */
const lengthTo = (part: any): any => ({ ...property(identifier('length'), part), computed: false });
const objectPattern = (properties: any[]): any => ({ type: 'ObjectPattern', properties });
const block = (...body: any[]): any => ({ type: 'BlockStatement', body });
const statement = (expression: any): any => ({ type: 'ExpressionStatement', expression });
const answer = (argument: any): any => ({ type: 'ReturnStatement', argument });
const declaration = (kind: string, id: any, init: any = null): any => ({
  type: 'VariableDeclaration',
  kind,
  declarations: [{ type: 'VariableDeclarator', id, init }],
});
const arrow = (params: any[], body: any): any => ({
  type: 'ArrowFunctionExpression',
  params,
  body,
  expression: false,
  async: false,
  generator: false,
});
const callOf = (callee: any, args: any[]): any => ({
  type: 'CallExpression',
  callee,
  arguments: args,
  optional: false,
});
const NOTHING = { type: 'UnaryExpression', operator: 'void', prefix: true, argument: literal(0) };

/** Whether the text of a program says that it has BigInts. */
export function namesBigInts(program: acorn.Node): boolean {
  let found = false;
  walk.simple(program, {
    Literal: (node: any) => {
      if (typeof node.bigint === 'string') found = true;
    },
    Identifier: (node: any) => {
      if (node.name === 'BigInt') found = true;
    },
  });
  return found;
}

/**
 * Ways to the function `exec` that are no call of it, written out, and to the constructor of a pattern, which
 * makes a text of a BigInt. (__safe_named knows them as keys)
 */
const EXEC_BY_NAME = /^(exec|getOwnPropertyDescriptors?|Reflect)$/;
const EXEC_OR_CONSTRUCTOR = /^(exec|constructor|RegExp|getOwnPropertyDescriptors?|Reflect)$/;
/** The function that holds a script that was written without one */
const MAIN_FUNCTION = '__ag_main';
/** Operators whose result is no name of a member */
const NUMERIC_OPERATORS = new Set(['-', '*', '/', '%', '**', '&', '|', '^', '<<', '>>', '>>>']);

/** Whether an expression is a number or a text for certain. */
function isNoBigInt(node: any): boolean {
  return node.type === 'TemplateLiteral' || (node.type === 'Literal' && typeof node.bigint !== 'string');
}

/** The rest element of a pattern, or undefined. */
function restOf(pattern: any): any {
  const last = (pattern.type === 'ArrayPattern' ? pattern.elements : pattern.properties).at(-1);
  return last?.type === 'RestElement' ? last : undefined;
}

/** Whether a pattern collects what is left, itself or inside. */
function collects(pattern: any): boolean {
  switch (pattern?.type) {
    case 'AssignmentPattern':
      return collects(pattern.left);
    case 'RestElement':
      return collects(pattern.argument);
    case 'ArrayPattern':
      return restOf(pattern) !== undefined || pattern.elements.some(collects);
    case 'ObjectPattern':
      return restOf(pattern) !== undefined || pattern.properties.some(({ value }: any) => collects(value));
    default:
      return false;
  }
}

/**
 * What the runtime has to know of a pattern that collects what is left, itself or inside: whether it is one for a list,
 * whether it has a rest element, and the shape of what each of its parts is given to (null for a name, or a pattern
 * that collects nothing). Written into the program as a text.
 */
export interface Shape {
  list: boolean;
  rest: boolean;
  parts: Array<Shape | null>;
  /** Whether it has a default, which it takes for `undefined` */
  orElse?: boolean;
}

/** Whether an expression waits for something in the function it is in. */
function waits(expression: any): boolean {
  let found = false;
  eachNode(expression, (node) => (found ||= node.type === 'AwaitExpression' || node.type === 'YieldExpression'), true);
  return found;
}

/** Whether an expression has a long name in it, which the engine writes into the text of an error. */
function hasLongName(expression: any): boolean {
  let found = false;
  eachNode(expression, (node) => (found ||= node.name?.length > LONG_TEXT), true);
  return found;
}

/** Whether the statements of a function mean the same in a block: a function named like another or like a `var` does not. */
function fitsBlock(body: any): boolean {
  const names = body.body.flatMap((node: any) => (node.type === 'FunctionDeclaration' ? [node.id.name] : []));
  const seen = new Set<string>(names);
  if (seen.size < names.length) return false;
  let fits = true;
  const visit = (node: any): void => {
    if (node.type !== 'VariableDeclaration' || node.kind !== 'var') return;
    for (const { id } of node.declarations) if (namesOf(id).some(({ name }) => seen.has(name))) fits = false;
  };
  if (seen.size > 0) eachNode(body, visit, true);
  return fits;
}

/**
 * Hand what the syntax of a program copies to the realm's accounting (see the module text).
 *
 * @param ast The program, changed in place
 * @param options.bigInts Whether a value of the program can be a BigInt
 * @param options.patterns Whether it is taken to have patterns, whatever is written in it
 * @param options.calls Whether its functions are counted where they start (see ./deadline-guard)
 */
export function measureHandedOver(
  ast: acorn.Node,
  {
    bigInts,
    named: namesThem = bigInts,
    patterns = false,
    calls = false,
  }: { bigInts: boolean; named?: boolean; patterns?: boolean; calls?: boolean },
): void {
  const program = ast as any;
  const used = new Set<RuntimeName>();
  const named = (name: RuntimeName): any => {
    used.add(name);
    return identifier(name);
  };
  const call = (name: RuntimeName, ...args: any[]): any => callOf(named(name), args);
  /** `node`, in its place, as the argument of a function of the runtime */
  const passThrough = (name: RuntimeName, node: any): void => {
    const inner = { ...node };
    for (const key of Object.keys(node)) delete node[key];
    Object.assign(node, call(name, inner));
  };

  const taken = new Set<string>();
  // Patterns: `exec` is the one method whose results are measured by its calls
  let reads = false;
  let namesOfMain = 0;
  eachNode(program, (node) => {
    if (node.type === 'Identifier') {
      taken.add(node.name);
      if (node.name === MAIN_FUNCTION) namesOfMain++;
      // (A pattern made by `new RegExp` can have the text of a BigInt)
      if (node.name === 'RegExp') reads ||= namesThem;
      patterns ||= node.name === 'RegExp';
      reads ||= node.name === 'Reflect';
    } else if (node.type === 'Literal') patterns ||= node.regex !== undefined;
  });
  let parts = 0;
  /** A name that is not in the program */
  const newPart = (): any => {
    while (taken.has(`__ag_part${parts}`)) parts++;
    return identifier(`__ag_part${parts++}`);
  };

  const textOf = (shape: Shape): any => literal(JSON.stringify(shape));
  const isSimple = ({ parts: inside }: Shape): boolean => inside.length === 0;
  /** What a pattern of that shape is given instead of `source` */
  const from = (source: any, shape: Shape): any => {
    const given = source.callee?.name === '__ag_restOf' ? source.arguments[0] : source;
    if (!isSimple(shape)) return call('__ag_from', given, textOf(shape));
    return call(shape.list ? '__ag_rest' : '__ag_membersOf', given);
  };
  /** The pattern of a list without a name: `properties`, read from what the runtime has for them */
  const fromParts = (properties: any[], withList = true): any[] => {
    const length = withList ? undefined : newPart();
    const note = length ? lengthTo(length) : property(call('__ag_noted'), objectPattern([]));
    const parts = call(length ? '__ag_values' : '__ag_parts');
    const read = { type: 'AssignmentPattern', left: objectPattern(properties), right: parts };
    return [note, property(length ? call('__ag_counted', length) : call('__ag_none'), read)];
  };
  /** The shape of a pattern that collects, whose sources inside (its defaults, the lists of its rest elements) are counted from here on. */
  const shapeOf = (pattern: any): Shape | null => {
    if (!collects(pattern)) return null;
    if (pattern.type === 'AssignmentPattern') {
      const shape = shapeOf(pattern.left);
      if (!shape) return null;
      pattern.right = from(pattern.right, shape);
      return { ...shape, orElse: true };
    }
    const list = pattern.type === 'ArrayPattern';
    const inside: Array<Shape | null> = [];
    let used = 0;
    for (const item of list ? pattern.elements : pattern.properties) {
      if (item?.type !== 'RestElement') {
        if (inside.push(shapeOf(list ? item : item.value)) && inside.at(-1)) used = inside.length;
        continue;
      }
      const shape = shapeOf(item.argument);
      if (shape)
        item.argument = objectPattern(fromParts([property(call('__ag_rested', textOf(shape)), item.argument)]));
    }
    return { list, rest: restOf(pattern) !== undefined, parts: inside.slice(0, used) };
  };

  const inFunction = (node: any): void => {
    const { params } = node;
    if (node.type !== 'ArrowFunctionExpression') {
      for (const read of readsOfArguments(params)) passThrough('__ag_arguments', read);
    }
    if (node.async && !node.generator) params.forEach(measureParameter);
    const at = params.findIndex(collects);
    if (at >= 0 || node.generator) {
      const variables = variablesOf(node);
      const hasArguments = node.generator && readsOfArguments([...params, node.body]).length > 0;
      const rest = params.at(-1)?.type === 'RestElement' ? params.pop().argument : undefined;
      const followed = at < 0 ? [] : params.splice(at);
      const properties = followed.map((parameter: any) => {
        const part = newPart();
        // (With a default it does not count for the `length` of the function)
        params.push(parameter.type === 'AssignmentPattern' ? { ...parameter, left: part, right: NOTHING } : part);
        const shape = shapeOf(parameter);
        return property(call('__ag_given', part, ...(shape ? [textOf(shape)] : [])), parameter);
      });
      if (rest) {
        const shape = shapeOf(rest);
        properties.push(
          shape
            ? property(call('__ag_rested', textOf(shape)), rest)
            : { ...property(identifier('list'), rest), computed: false },
        );
      }
      const all = properties.length > 0 ? fromParts(properties, rest !== undefined) : [];
      if (node.generator) {
        const bytes = literal(PRICES.generator + variables * PRICES.variable);
        const lists = (all.length > 0 ? 0 : 1) + (hasArguments ? 1 : 0);
        const length = lists > 0 ? newPart() : undefined;
        const started = length ? call('__ag_started', bytes, literal(lists), length) : call('__ag_started', bytes);
        all.unshift(...(length ? [lengthTo(length)] : []), property(started, objectPattern([])));
      }
      params.push({ type: 'RestElement', argument: objectPattern(all) });
      // (Not allowed beside such a parameter. The program is strict)
      if (node.body.type === 'BlockStatement') {
        node.body.body = node.body.body.filter((line: any) => line.directive !== 'use strict');
      }
    }
    // (Not one that ends the script)
    const isMain = node.id?.name === MAIN_FUNCTION && namesOfMain === 1 && program.body.includes(node);
    if (node.async && !isMain) measureLeavingErrors(node);
  };
  /** Has `error`, a name, measured. (An error that is not has to go: see the module text) */
  const measureError = (error: any): any => {
    const other = newPart();
    const instead = { type: 'AssignmentExpression', operator: '=', left: error, right: other };
    return {
      type: 'TryStatement',
      block: block(statement(call('__ag_caught', error))),
      handler: { type: 'CatchClause', param: other, body: block(statement(instead)) },
      finalizer: null,
    };
  };
  /** The body of a function that has an error measured which leaves `body`, a block or an expression. `counted`: until it ends */
  const measureLeaving = (body: any, counted = false): any => {
    const error = newPart();
    const leaves = block(measureError(error), { type: 'ThrowStatement', argument: error });
    return block(...(counted ? [statement(call('__ag_begins'))] : []), {
      type: 'TryStatement',
      block: body.type === 'BlockStatement' ? body : block(answer(body)),
      handler: { type: 'CatchClause', param: error, body: leaves },
      finalizer: counted ? block(statement(call('__ag_ends'))) : null,
    });
  };
  /** An error that leaves an async function arrives through its promise, where nothing of the runtime sees it */
  const measureLeavingErrors = (node: any): void => {
    if (node.body.type === 'BlockStatement' && !fitsBlock(node.body)) {
      // (As variables its functions mean the same in a block)
      const isFunction = ({ type }: any): boolean => type === 'FunctionDeclaration';
      const asVariable = (one: any): any =>
        declaration('var', one.id, { ...one, type: 'FunctionExpression', id: null });
      const lines = node.body.body;
      node.body = block(...lines.filter(isFunction).map(asVariable), ...lines.filter((line: any) => !isFunction(line)));
    }
    // (A generator pays in its parameters, for good)
    node.body = measureLeaving(node.body, calls && !node.generator);
    node.expression = false;
  };
  /** So does one of what its parameters evaluate: an arrow function takes that, and has the `this` and the `arguments` it had */
  const measureParameter = (pattern: any): void => {
    const measured = (value: any, name?: any): any => {
      if (isPlainValue(value) && !hasLongName(value)) return value;
      // (A class without a name gets the one of the parameter, which means the parameter in it as well)
      const named = name?.type === 'Identifier' ? namedByField({ key: name, value, computed: false }) : value;
      return callOf(arrow([], measureLeaving(named)), []);
    };
    if (pattern?.type === 'AssignmentPattern') {
      pattern.right = measured(pattern.right, pattern.left);
      measureParameter(pattern.left);
    } else if (pattern?.type === 'RestElement') measureParameter(pattern.argument);
    else if (pattern?.type === 'ArrayPattern') pattern.elements.forEach(measureParameter);
    else if (pattern?.type === 'ObjectPattern') {
      for (const member of pattern.properties) {
        const written = member.key?.name ?? String(member.key?.value);
        if (member.computed) member.key = measured(member.key);
        // (The text of an error has no key that is computed)
        else if (written.length > LONG_TEXT) Object.assign(member, property(literal(written), member.value));
        measureParameter(member.type === 'RestElement' ? member : member.value);
      }
    }
  };
  /** (A setter has one parameter, and no other: an arrow function in it takes the pattern) */
  const inSetter = ({ kind, value: setter }: any): void => {
    if (kind !== 'set' || setter.params.length < 2) return;
    const [first] = setter.params;
    const part = newPart();
    const inner = callOf(arrow(setter.params, setter.body), [part]);
    setter.params = [first.type === 'AssignmentPattern' ? { ...first, left: part } : part];
    setter.body = block(statement(inner));
  };
  const inLoopHead = (node: any): void => {
    const declared = node.left.type === 'VariableDeclaration';
    const pattern = declared ? node.left.declarations[0].id : node.left;
    const shape = shapeOf(pattern);
    if (!shape) return;
    const part = newPart();
    const given = from(part, shape);
    const { kind } = node.left;
    const first = declared
      ? declaration(kind, pattern, given)
      : statement({ type: 'AssignmentExpression', operator: '=', left: pattern, right: given });
    node.left = declaration('const', part);
    node.body = block(first, node.body);
    // What is looped over cannot read what the head declares
    if (!declared || kind === 'var') return;
    const names = new Set(namesOf(pattern).map(({ name }) => name));
    let reads = false;
    eachNode(node.right, (inner) => (reads ||= inner.type === 'Identifier' && names.has(inner.name)));
    if (!reads || waits(node.right)) return;
    const hidden = [...names].map((name) => declaration('let', identifier(name)));
    node.right = callOf(arrow([], block(answer(node.right), ...hidden)), []);
  };
  const asText = (node: any): any => (isNoBigInt(node) ? node : call('__ag_asText', node));
  const asTextKey = (node: any): void => {
    if (bigInts && node.computed) node.key = asText(node.key);
  };
  const measureResult = (node: any): void => passThrough('__ag_made', node);
  /**
   * The calls whose match is measured where they are, by their member `exec`: the call, and what stands in its place.
   * (One in the middle of `a?.exec(b).c` cannot be)
   */
  const measuredCalls = new Map<any, [any, any]>();
  const inCall = (node: any, place: any): void => {
    const { callee } = node;
    if (!patterns || callee?.type !== 'MemberExpression' || callee.computed || callee.property.name !== 'exec') return;
    measuredCalls.set(callee, [node, place]);
  };
  const measureCall = ([node, place]: [any, any]): void => {
    const [text] = node.arguments;
    const isList = text?.type === 'SpreadElement';
    if (bigInts && text && !isList && !isNoBigInt(text)) node.arguments[0] = call('__ag_asked', text);
    passThrough('__ag_matched', place);
    if (bigInts && isList) place.arguments.push(literal(1));
  };

  walk.ancestor(program, {
    ObjectExpression: (node: any) => {
      for (const member of node.properties) {
        if (member.type === 'SpreadElement') member.argument = call('__ag_members', member.argument);
        else {
          asTextKey(member);
          inSetter(member);
        }
      }
    },
    MethodDefinition: (node: any) => {
      asTextKey(node);
      inSetter(node);
    },
    PropertyDefinition: asTextKey,
    ArrowFunctionExpression: inFunction,
    FunctionExpression: inFunction,
    FunctionDeclaration: inFunction,
    ForOfStatement: inLoopHead,
    ForInStatement: inLoopHead,
    CatchClause: (node: any) => {
      const pattern = node.param;
      const shape = pattern && shapeOf(pattern);
      if (pattern?.type !== 'Identifier') {
        node.param = newPart();
        if (pattern)
          node.body = block(declaration('let', pattern, shape ? from(node.param, shape) : node.param), node.body);
      }
      node.body.body.unshift(measureError(node.param));
    },
    VariableDeclarator: (node: any) => {
      // (Without a value it is the head of a loop)
      const shape = node.init && shapeOf(node.id);
      if (shape) node.init = from(node.init, shape);
    },
    AssignmentExpression: (node: any, _state: unknown, ancestors: any[]) => {
      if (node.operator === '=' && /Pattern$/.test(node.left.type)) {
        const shape = shapeOf(node.left);
        if (!shape) return;
        node.right = from(node.right, shape);
        if (ancestors.at(-2).type !== 'ExpressionStatement') passThrough('__ag_source', node);
      } else if (bigInts && BIGINT_OPERATORS.has(node.operator.slice(0, -1)) && !isNoBigInt(node.right)) {
        measureResult(node);
      }
    },
    CallExpression: (node: any, _state: unknown, ancestors: any[]) => {
      if (bigInts && node.callee.name === '__safe_concat' && !node.arguments.some(isNoBigInt)) measureResult(node);
      if (!ancestors.some(({ type }) => type === 'ChainExpression')) inCall(node, node);
    },
    ChainExpression: (node: any) => inCall(node.expression, node),
    ...(bigInts && {
      BinaryExpression: (node: any) => {
        if (BIGINT_OPERATORS.has(node.operator) && !isNoBigInt(node.left) && !isNoBigInt(node.right)) {
          measureResult(node);
        }
      },
      UnaryExpression: (node: any) => {
        if ((node.operator === '-' || node.operator === '~') && !isNoBigInt(node.argument)) measureResult(node);
      },
      // (`x++` answers with the value before, which is as large)
      UpdateExpression: measureResult,
    }),
  } as walk.AncestorVisitors<unknown>);

  const byName = namesThem ? EXEC_OR_CONSTRUCTOR : EXEC_BY_NAME;
  const keys: any[] = [];
  const key = (node: any): void => {
    const { computed, key: ofProperty, property = ofProperty } = node;
    const name = property.type === 'Literal' ? property.value : computed ? undefined : property.name;
    if (typeof name === 'string') reads ||= byName.test(name) && !measuredCalls.has(node);
    else if (computed && property.type !== 'Literal' && !NUMERIC_OPERATORS.has(property.operator)) keys.push(node);
  };
  if (patterns) {
    walk.full(program, (node: any) => {
      if (node.type === 'MemberExpression') key(node);
      else if (node.type === 'ObjectPattern') {
        for (const property of node.properties) if (property.type === 'Property') key(property);
      }
    });
    for (const node of keys) {
      const place = node.type === 'MemberExpression' ? 'property' : 'key';
      // (The keys written here. What a `+=` reads under one becomes a text)
      if (!node[place].__agKey) node[place] = call('__ag_named', node[place]);
    }
  }
  // (Nothing of the script runs before the start of its program, so no call of the built-in is running there)
  const start = patterns && reads ? [statement(call('__ag_measureExec'))] : [];
  if (start.length === 0) measuredCalls.forEach(measureCall);

  if (used.size === 0) return;
  program.body.unshift(
    {
      type: 'VariableDeclaration',
      kind: 'const',
      declarations: [...used].map((name) => ({
        type: 'VariableDeclarator',
        id: identifier(name),
        init: identifier(RUNTIME[name]),
      })),
    },
    ...start,
  );
}
