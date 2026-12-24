/**
 * The functions of the runtime keep their names
 *
 * The transforms write calls into a script: `__safe_concat(a, b)`, `__ag_tick()`, `__ag_args(list)`.
 * The ones that start with `__safe_` are globals of the sandbox, and the ones that start with `__ag_`
 * are bound at the top of the program. A script that declares one of the names in use does not run,
 * whatever it was validated with. (The AgentScript preset refuses every name with these prefixes.)
 *
 * The scopes are only looked at when the script contains such a prefix, or an escape a name can be
 * written with, which a script almost never does.
 *
 * @packageDocumentation
 */

import * as acorn from 'acorn';
import { analyzeScopes } from '@enclave-vm/ast';
import { ARRAY_FINISH_FN, ARRAY_SPREAD_FN, ARRAY_START_FN } from './realm-memory';

/** The functions of the runtime that a script calls by their own names after the transforms. */
const CALLED_BY_NAME: ReadonlySet<string> = new Set([
  ...['concat', 'template', 'callTool', 'parallel', 'forOf', 'for', 'while', 'doWhile'].map((name) => `__safe_${name}`),
  ARRAY_START_FN,
  ARRAY_SPREAD_FN,
  ARRAY_FINISH_FN,
]);

const MAY_NAME_THE_RUNTIME = /__(?:ag|safe)_|\\u/;

/**
 * Why a script may not run, or `undefined` if it declares no name of the runtime.
 *
 * @param script The script as it was written
 * @param code What the transforms made of it, which is what is about to run
 */
export function refuseRuntimeName(script: string, code: string): string | undefined {
  if (!MAY_NAME_THE_RUNTIME.test(script)) return undefined;
  const program = acorn.parse(code, {
    ecmaVersion: 'latest',
    sourceType: 'script',
    allowHashBang: true,
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
  });
  // (`const __ag_tick = ..., __ag_args = ...` at the top: the transforms write nothing but plain names there)
  const atTheTop = new Map<string, unknown>();
  for (const statement of program.body) {
    if (statement.type !== 'VariableDeclaration') continue;
    for (const { id } of statement.declarations) {
      if (id.type === 'Identifier' && id.name.startsWith('__ag_')) atTheTop.set(id.name, id);
    }
  }
  for (const { name, node } of analyzeScopes(program).bindings) {
    if (CALLED_BY_NAME.has(name) || (atTheTop.has(name) && atTheTop.get(name) !== node)) {
      return `"${name}" is a name of the runtime and cannot be declared in a script`;
    }
  }
  return undefined;
}
