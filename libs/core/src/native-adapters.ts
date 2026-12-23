import type { DoubleVmConfig, EnclaveConfig, SandboxAdapter, SecurityLevel } from './types';
import type { WorkerPoolConfig } from './adapters/worker-pool';
import { DisposedBeforeStartError } from './disposal';
import { assertNodeVmAvailable } from './node-vm';

export interface NativeSandboxAdapterOptions {
  adapter: EnclaveConfig['adapter'];
  workerPoolConfig?: Partial<WorkerPoolConfig>;
  securityLevel: SecurityLevel;
  doubleVmConfig: DoubleVmConfig;
  /** Whether the enclave was disposed since it asked for the adapter: a pool then starts no worker */
  isDisposed?: () => boolean;
}

/** Why an Enclave without a `sandboxAdapter` cannot run here (see native-adapters.browser.ts); in Node.js it can. */
export const NATIVE_SANDBOX_UNAVAILABLE: string | undefined = undefined;

/** The node:vm sandbox an Enclave without a `sandboxAdapter` runs in (see native-adapters.browser.ts). */
export async function createNativeSandboxAdapter({
  adapter,
  workerPoolConfig,
  securityLevel,
  doubleVmConfig,
  isDisposed,
}: NativeSandboxAdapterOptions): Promise<SandboxAdapter> {
  if (doubleVmConfig.enabled || adapter === 'vm') {
    assertNodeVmAvailable();
  }

  // Worker threads compose with the double VM: the pool runs each script in a worker, and
  // inside the worker in the sandbox this enclave is configured for (the double VM by default,
  // a single VM when it is disabled). The worker adds a heap limit and a hard stop; it is not a
  // sandbox by itself.
  if (adapter === 'worker_threads') {
    const [{ WorkerPoolAdapter }, { wrapWithDoubleVm }] = await Promise.all([
      import('./adapters/worker-pool/index.js'),
      import('./double-vm/index.js'),
    ]);
    if (isDisposed?.()) throw new DisposedBeforeStartError();
    const pool = new WorkerPoolAdapter(workerPoolConfig, securityLevel, doubleVmConfig);
    try {
      await pool.initialize();
    } catch (error) {
      // The pool is not kept, so dispose() of this enclave would never reach it
      pool.dispose();
      throw error;
    }
    // With the double VM disabled this logs the same security warning as for the in-process
    // single VM, and returns the pool unchanged.
    return doubleVmConfig.enabled ? pool : wrapWithDoubleVm(pool, doubleVmConfig, securityLevel);
  }

  // If double VM is enabled, use the double VM wrapper directly
  // The double VM wrapper creates its own VM structure
  if (doubleVmConfig.enabled) {
    const { wrapWithDoubleVm } = await import('./double-vm/index.js');
    // Pass undefined as base adapter since DoubleVmWrapper creates its own VMs
    return wrapWithDoubleVm(undefined, doubleVmConfig, securityLevel);
  }

  // Double VM disabled - use base adapter with security warning
  // (warning is logged by wrapWithDoubleVm when enabled=false)
  const { wrapWithDoubleVm } = await import('./double-vm/index.js');

  let baseAdapter: SandboxAdapter;

  // Lazy-load adapter based on configuration
  switch (adapter) {
    case 'vm': {
      const { VmAdapter } = await import('./adapters/vm-adapter.js');
      baseAdapter = new VmAdapter(securityLevel);
      break;
    }

    case 'isolated-vm':
      throw new Error('isolated-vm adapter not yet implemented');

    default:
      throw new Error(`Unknown adapter: ${adapter}`);
  }

  // This will log a security warning and return the base adapter unchanged
  return wrapWithDoubleVm(baseAdapter, doubleVmConfig, securityLevel);
}
