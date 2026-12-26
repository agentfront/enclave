/**
 * Computed Member Guard Transform (runtime property-key sanitizer)
 *
 * Static analysis cannot resolve every runtime-built property name — e.g.
 * `const c = String.fromCharCode(99,111,110,115,116,114,117,99,116,111,114); obj[c]`
 * launders the string `"constructor"` through a variable, so no static rule sees it. This
 * transform closes that gap the way n8n's expression sandbox does: it rewrites every DYNAMIC
 * computed member access `obj[expr]` into `obj[__ag_guardKey(expr)]`, and `__ag_guardKey`
 * checks the RESOLVED key at runtime, refusing the dangerous prototype-chain properties.
 *
 * Design notes:
 * - Applied AFTER validation, so it neither masks the static rules nor trips `no-user-functions`
 *   / reserved-prefix on its injected helper.
 * - The helper is injected at PROGRAM scope (before `__ag_main`), so its `String` and `Symbol`
 *   references resolve outside any user scope. The helper is a constant, so user code cannot
 *   reassign it. Its `__ag_` name is reserved: whoever applies the transform refuses a
 *   program that declares it (`ReservedPrefixRule`, or `@enclave-vm/core` with every preset).
 * - The guard returns the ALREADY-COERCED string, so the subsequent property read cannot
 *   re-coerce a crafted `toString`/`Symbol.toPrimitive` to a different (dangerous) value (TOCTOU).
 *   A number stays one, for an index of a list needs no text, unless a refused name is the text of a number.
 * - The blocked-key set and throw-vs-undefined behaviour MIRROR the runtime membrane for the
 *   active security level (constructor only when `blockConstructor`). When `throwOnBlocked` is false,
 *   a refused read gives undefined and a refused write is a `TypeError`, as on an object behind the
 *   membrane, so the guard never contradicts the configured policy.
 * - Before throwing, it reports through `__ag_reportViolation__` when present (STRICT/SECURE
 *   only), so a refused access is FAIL-CLOSED: the run fails afterwards even if sandbox code
 *   catches the thrown error, matching the existing code-generation defense.
 * - Only NON-literal keys are wrapped; literals (`obj['x']`, `arr[0]`) are already covered by the
 *   static rules and the runtime membrane, so wrapping them would only add overhead.
 * - A `+=` that `transformConcatenation` rewrote to a function reads and writes one member under one
 *   key, its parameter `__ag_key`. That key is guarded once, where it is given to the function:
 *   the read and the write both use what the guard returned (see `keyArguments`).
 *
 * This is defense-in-depth: the runtime membrane already refuses these keys on host-facing
 * objects. The guard additionally protects plain in-realm objects and fails fast with a clear
 * error regardless of how the key was constructed.
 *
 * @packageDocumentation
 */

import * as walk from 'acorn-walk';
import type * as acorn from 'acorn';

import { isAppendKeyName } from './concat.transform';
import { insertAfterDirectives } from './runtime-bindings';

/** Name of the injected runtime guard helper, with a reserved prefix (see the module text). */
export const GUARD_KEY_FN = '__ag_guardKey';

/** Name of the captured `String` intrinsic used by the guard for coercion. */
const GUARD_COERCE_INTRINSIC = '__ag_guardCoerce';

/** Name of the captured policy-violation reporter used to fail closed at STRICT/SECURE. */
const GUARD_REPORT_INTRINSIC = '__ag_guardReport';

/**
 * Name of the captured function that makes the key of a refused read when the guard does not throw: a new symbol
 * each time, so no object has a property under it. The read gives `undefined`, and a `delete` removes nothing.
 */
const GUARD_REFUSED_KEY = '__ag_guardRefused';

/** The function a runtime provides for that where its programs have no `Symbol` */
const RUNTIME_REFUSED_KEY = '__safe_refusedKey';

/**
 * Options controlling the guard's blocked-key set and behaviour so it mirrors the runtime
 * membrane for the active security level.
 */
export interface ComputedMemberGuardOptions {
  /** Property names to refuse (already resolved from the security level's proxy config). */
  blockedKeys: string[];
  /**
   * When true, refusing a key throws. When false, a read under it yields `undefined` and a write under it throws
   * a `TypeError` (mirrors the membrane).
   */
  throwOnBlocked: boolean;
}

/** Default blocked keys — every prototype-chain / Function-constructor unlocking property. */
export const DEFAULT_GUARD_BLOCKED_KEYS = [
  'constructor',
  '__proto__',
  'prototype',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
];

/**
 * Result of the computed-member guard transform.
 */
export interface ComputedMemberGuardResult {
  /** Number of keys wrapped with the runtime guard. */
  guardedCount: number;
}

/** Build the injected guard helper source for a given blocked-key set and behaviour. */
function buildGuardHelperSource(blockedKeys: string[], throwOnBlocked: boolean): string {
  const condition = blockedKeys.map((key) => `__s === ${JSON.stringify(key)}`).join(' || ');
  // Message includes the resolved key so callers (and tests) can see what was refused. Built with
  // `+` at runtime; this transform runs after the concatenation transform so it is not rewritten.
  const onBlocked = throwOnBlocked
    ? `if (${GUARD_REPORT_INTRINSIC}) { try { ${GUARD_REPORT_INTRINSIC}('COMPUTED_PROPERTY_ACCESS'); } catch (__e) {} }
       throw new Error("Security violation: computed access to '" + __s + "' is blocked. " +
       "This property can be used for sandbox escape attacks.");`
    : `if (__write) throw new TypeError("Cannot write the property '" + __s + "'");
       return ${GUARD_REFUSED_KEY}('refused key');`;
  // `__ag_reportViolation__` exists only at STRICT/SECURE. Reporting through it makes a refused
  // access FAIL-CLOSED (the run fails even if user code catches the throw). `typeof` on an
  // undeclared global is safe (no ReferenceError), matching the code-generation detector.
  // A number is handed on as it is, unless a refused key is the text of one
  const handedOn = blockedKeys.some((key) => String(Number(key)) === key)
    ? `typeof __k === 'symbol'`
    : `typeof __k === 'symbol' || typeof __k === 'number'`;
  const refusedKey = `const ${GUARD_REFUSED_KEY} = (typeof ${RUNTIME_REFUSED_KEY} === 'function') ? ${RUNTIME_REFUSED_KEY} : Symbol;`;
  return `
const ${GUARD_COERCE_INTRINSIC} = String;
const ${GUARD_REPORT_INTRINSIC} = (typeof __ag_reportViolation__ === 'function') ? __ag_reportViolation__ : null;
${throwOnBlocked ? '' : refusedKey}
const ${GUARD_KEY_FN} = (__k${throwOnBlocked ? '' : ', __write'}) => {
  if (${handedOn}) return __k;
  const __s = typeof __k === 'string' ? __k : ${GUARD_COERCE_INTRINSIC}(__k);
  if (${condition}) {
    ${onBlocked}
  }
  return __s;
};
`;
}

/** The keys that are guarded where a function called in place is given them. */
interface KeyArguments {
  /** The calls, and which of their arguments is the key */
  calls: Array<{ call: any; index: number }>;
  /** The members that read or write under such a parameter */
  members: Set<any>;
}

/**
 * Find the functions a rewritten `+=` calls in place, `((object, key) => ...)(OBJECT, KEY)`, whose
 * key can be guarded as an argument instead of at each use.
 *
 * That is the same check only if the parameter holds what it was given wherever it is used. So a
 * name is taken only if, in the whole program, it is nothing but a plain parameter of such a
 * function and the key of members inside one: never read as a value, assigned or declared again.
 * With an `eval` or a `with` in the program, which can give a name another value unseen, none is
 * taken. A key that is not taken is guarded at each use, like any other.
 */
function keyArguments(ast: acorn.Node): KeyArguments {
  const calls = new Map<string, KeyArguments['calls']>();
  const members = new Map<string, any[]>();
  const refused = new Set<string>();
  /** How many functions with this parameter the walk is inside of */
  const inside = new Map<string, number>();
  let opaque = false;

  const enter = (name: string, change: number): void => {
    inside.set(name, (inside.get(name) ?? 0) + change);
  };
  const add = <T>(to: Map<string, T[]>, name: string, item: T): void => {
    const list = to.get(name);
    if (list) list.push(item);
    else to.set(name, [item]);
  };
  const otherUse = (node: any): void => {
    refused.add(node.name);
    if (node.name === 'eval') opaque = true;
  };

  walk.recursive(ast, undefined, {
    Identifier: otherUse,
    VariablePattern: otherUse,
    WithStatement: () => {
      opaque = true;
    },
    MemberExpression: (node: any, state: unknown, visit: any) => {
      visit(node.object, state, 'Expression');
      if (!node.computed) return;
      const key = node.property;
      if (key.type === 'Identifier' && inside.get(key.name)) add(members, key.name, node);
      else visit(key, state, 'Expression');
    },
    CallExpression: (node: any, state: unknown, visit: any) => {
      const { callee, arguments: args } = node;
      for (const argument of args) visit(argument, state, 'Expression');

      const params: any[] = callee.type === 'ArrowFunctionExpression' ? callee.params : [];
      const index = params.findIndex((param) => param.type === 'Identifier' && isAppendKeyName(param.name));
      const given: any[] = args.slice(0, index + 1);
      if (index < 0 || given.length <= index || given.some((argument) => argument.type === 'SpreadElement')) {
        visit(callee, state, 'Expression');
        return;
      }
      const { name } = params[index];
      add(calls, name, { call: node, index });
      params.forEach((param, at) => {
        if (at !== index) visit(param, state, 'Pattern');
      });
      enter(name, 1);
      visit(callee.body, state, callee.expression ? 'Expression' : 'Statement');
      enter(name, -1);
    },
  } as walk.RecursiveVisitors<unknown>);

  const found: KeyArguments = { calls: [], members: new Set() };
  if (opaque) return found;
  for (const [name, all] of calls) {
    if (refused.has(name)) continue;
    for (const call of all) found.calls.push(call);
    for (const member of members.get(name) ?? []) found.members.add(member);
  }
  return found;
}

/** `key` as the guard returns it. `write`: tell the guard that the member is written, not only read. */
function guarded(key: any, write: boolean): any {
  return {
    type: 'CallExpression',
    callee: { type: 'Identifier', name: GUARD_KEY_FN },
    arguments: write ? [key, { type: 'Literal', value: true, raw: 'true' }] : [key],
    optional: false,
  };
}

/**
 * Wrap every dynamic computed member key with a runtime guard call and inject the guard helper.
 *
 * Mutates the AST in place. Must be given a Program node (the top-level parse result).
 *
 * @param ast Program AST to transform
 * @param parse Acorn parse function, used to build the injected helper statements
 * @param options Blocked-key set and behaviour (mirrors the membrane for the security level)
 * @returns Number of guarded keys
 */
export function guardComputedMemberKeys(
  ast: acorn.Node,
  parse: (source: string) => acorn.Node,
  options: ComputedMemberGuardOptions = { blockedKeys: DEFAULT_GUARD_BLOCKED_KEYS, throwOnBlocked: true },
): ComputedMemberGuardResult {
  const blockedKeys = options.blockedKeys ?? DEFAULT_GUARD_BLOCKED_KEYS;
  // Nothing to enforce (e.g. a level that blocks no keys) — leave the code untouched.
  if (blockedKeys.length === 0) {
    return { guardedCount: 0 };
  }

  // The helper can only be injected into a Program body. Fail loudly BEFORE walking so we never
  // rewrite `obj[expr]` into `obj[__ag_guardKey(expr)]` without a matching helper (which would
  // produce a ReferenceError at runtime instead of a real guard).
  const program = ast as unknown as { type?: string; body?: unknown };
  if (program.type !== 'Program' || !Array.isArray(program.body)) {
    throw new Error('guardComputedMemberKeys requires a Program AST node to inject its runtime helper');
  }

  const members: any[] = [];
  /** The members that are assigned to, also in a pattern, by `++` and `--` and as the target of a loop */
  const written = new Set<any>();
  let appends = false;
  walk.simple(
    ast as unknown as acorn.Node,
    {
      MemberExpression: (node: any) => {
        if (!node.computed || !node.property || node.__agGuarded) {
          return;
        }
        // Literals (string/number) are statically analysable and already covered elsewhere.
        if (node.property.type === 'Literal') {
          return;
        }
        members.push(node);
        if (node.property.type === 'Identifier' && isAppendKeyName(node.property.name)) appends = true;
      },
      MemberPattern: (node: any) => written.add(node),
      UpdateExpression: (node: any) => written.add(node.argument),
      ForInStatement: (node: any) => written.add(node.left),
      ForOfStatement: (node: any) => written.add(node.left),
    } as walk.SimpleVisitors<unknown>,
  );

  // A guard that throws treats a read and a write alike
  const tellWrites = !options.throwOnBlocked;
  let guardedCount = 0;
  const once = appends ? keyArguments(ast) : undefined;
  for (const { call, index } of once?.calls ?? []) {
    call.arguments[index] = guarded(call.arguments[index], tellWrites);
    guardedCount++;
  }
  for (const node of members) {
    node.__agGuarded = true;
    if (once?.members.has(node)) continue;
    node.property = guarded(node.property, tellWrites && written.has(node));
    guardedCount++;
  }

  if (guardedCount > 0) {
    injectGuardHelper(ast, parse, blockedKeys, options.throwOnBlocked);
  }

  return { guardedCount };
}

/**
 * Inject the guard helper statements at the top of the Program body, after its directives and before
 * any user statement (and before the `__ag_main` wrapper), so the helper is defined before it is ever
 * called and resolves its intrinsics outside any user-shadowable scope.
 */
function injectGuardHelper(
  ast: any,
  parse: (source: string) => acorn.Node,
  blockedKeys: string[],
  throwOnBlocked: boolean,
): void {
  if (ast.type !== 'Program' || !Array.isArray(ast.body)) {
    return;
  }
  const helperProgram = parse(buildGuardHelperSource(blockedKeys, throwOnBlocked)) as any;
  insertAfterDirectives(ast.body, helperProgram.body);
}
