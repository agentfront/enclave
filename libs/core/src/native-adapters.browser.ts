import type { SandboxAdapter } from './types';
import type { NativeSandboxAdapterOptions } from './native-adapters';

export const NODE_VM_UNAVAILABLE_MESSAGE =
  'The browser entry of @enclave-vm/core has no node:vm sandbox: pass sandboxAdapter: new InterpreterAdapter().';

/** Why an Enclave without a `sandboxAdapter` cannot run here: checked before a script is scored or reviewed. */
export const NATIVE_SANDBOX_UNAVAILABLE: string | undefined = NODE_VM_UNAVAILABLE_MESSAGE;

export async function createNativeSandboxAdapter(_options: NativeSandboxAdapterOptions): Promise<SandboxAdapter> {
  throw new Error(NODE_VM_UNAVAILABLE_MESSAGE);
}
