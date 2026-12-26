import type * as acorn from 'acorn';

/**
 * Insert statements at the top of a program, after its directive prologue: a statement in front of
 * `'use strict'` would make it an ordinary expression, and the program would no longer be strict.
 */
export function insertAfterDirectives(body: any[], statements: readonly any[]): void {
  let at = 0;
  while (body[at]?.type === 'ExpressionStatement' && typeof body[at].directive === 'string') at++;
  body.splice(at, 0, ...statements);
}

/**
 * Bind runtime functions to names of the program, in one statement at its top:
 * `const local = runtime, ...`. A name of the program is found at once; a name of the sandbox's
 * global object is looked up on every call.
 *
 * @param ast The program, changed in place. Anything else is left as it is
 * @param bindings Each local name with the runtime function it stands for
 */
export function bindRuntimeFunctions(ast: acorn.Node, bindings: readonly (readonly [string, string])[]): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- acorn does not export per-node types
  const program = ast as any;
  if (bindings.length === 0 || program.type !== 'Program' || !Array.isArray(program.body)) return;
  insertAfterDirectives(program.body, [
    {
      type: 'VariableDeclaration',
      kind: 'const',
      declarations: bindings.map(([local, runtime]) => ({
        type: 'VariableDeclarator',
        id: { type: 'Identifier', name: local },
        init: { type: 'Identifier', name: runtime },
      })),
    },
  ]);
}
