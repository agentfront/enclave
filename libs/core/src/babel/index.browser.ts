export { transformMultiple } from './multi-file-transform';

export const BABEL_UNAVAILABLE_MESSAGE =
  'The babel preset needs the Node.js entry of @enclave-vm/core (it runs Babel in node:vm).';

export function createRestrictedBabel(_config?: unknown): never {
  throw new Error(BABEL_UNAVAILABLE_MESSAGE);
}
