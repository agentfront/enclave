/**
 * Disposal: what a run still does once its enclave has been disposed
 *
 * A run waits for the host before its script starts (validation, the scoring gate, the `pre`
 * review hook, the adapter being created, a free worker), and `dispose()` can come during any of
 * these waits. A script that has not started by then does not start: every wait is followed by a
 * check, the last one directly in front of the adapter, whichever adapter it is, and the worker
 * pool checks again when it has a worker. Such a run ends with `EXECUTION_ABORTED`.
 *
 * A script that is already running is not interrupted by `dispose()` (a worker of the enclave's
 * own pool is ended with it), but it has no more tools: a call that reaches the host afterwards
 * is refused in front of the host's handler, which is where the calls of every bridge and every
 * adapter arrive, and one that waits for a review hook is refused behind the hook. A call the
 * handler already has may finish.
 *
 * @packageDocumentation
 */

import { ExecutionAbortedError } from './execution-deadline';
import type { ExecutionError } from './types';

const NOT_STARTED = 'Execution aborted: the enclave was disposed before the script started';

/** The error of a run whose enclave was disposed before its script started */
export function disposedBeforeStart(): ExecutionError {
  return { name: 'AbortError', message: NOT_STARTED, code: 'EXECUTION_ABORTED' };
}

/** How an adapter that lets scripts wait says that this one was not started (see {@link disposedBeforeStart}) */
export class DisposedBeforeStartError extends Error {
  override readonly name = 'AbortError';
  readonly code = 'EXECUTION_ABORTED';
  constructor() {
    super(NOT_STARTED);
  }
}

/** `handler`, with every call refused once `isDisposed` holds */
export function refuseWhenDisposed<Call extends unknown[]>(
  handler: (...call: Call) => Promise<unknown>,
  isDisposed: () => boolean,
): (...call: Call) => Promise<unknown> {
  return (...call) =>
    isDisposed()
      ? Promise.reject(new ExecutionAbortedError('Execution aborted: the enclave was disposed'))
      : handler(...call);
}
