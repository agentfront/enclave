import type { AsyncContexts } from './async-context';

const PLAIN: AsyncContexts = {
  inHostContext: (fn) => fn(),
  inScriptContext: (fn) => fn(),
};

export function separateAsyncContexts(): AsyncContexts {
  return PLAIN;
}
