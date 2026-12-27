/**
 * The promise jobs of a script, and the engine's watchdog
 *
 * `vm`'s `timeout` ends whatever runs in the call it is given to, also a built-in that calls other
 * built-ins and none of the script's own functions. A script is an async function: what follows its
 * first `await` is a promise job, and promise jobs normally run on the queue of the host, in no
 * call of `vm`. So the realm of a script can have a queue of its own (`microtaskMode: 'afterEvaluate'`),
 * whose jobs run at the end of a call of `vm` into the realm, within the `timeout` of that call: the call that
 * starts the script, and one for what the host has settled for it, a tool result for example
 * ({@link ScriptJobs.settle}). Reading what the script returned or threw can run getters of it, and has the
 * watchdog too ({@link ScriptJobs.read}). Once the run is over no job is left ({@link ScriptJobs.close}).
 *
 * The watchdog ends all JavaScript it finds in the call and runs no `finally` block of it. So it is only for calls in
 * which no code of the application runs, and no job around which Node.js enters an async scope. A realm gets its own
 * queue where
 *
 * - the script cannot call the application synchronously (`ExecutionContext.runsAlone`). A tool handler is no such
 *   call: it starts in a job of the host's own queue, once the jobs of the script are done;
 * - Node.js enters no scope around promise jobs ({@link jobsHaveScopes}). Where that changes while a script is waiting, it
 *   goes on without the watchdog if it has all checks ({@link ScriptJobs.hasAllChecks}), and does not go on otherwise
 *   ({@link ScriptJobs.refusal}).
 *
 * Any other script has its jobs on the queue of the host, without a watchdog. What ends it are the checks in its code
 * (./deadline-guard) and in the built-ins of its realm (./realm-checked-built-ins).
 *
 * @packageDocumentation
 */

import { AsyncLocalStorage, executionAsyncId } from 'async_hooks';
import { types as utilTypes } from 'util';
import * as vm from 'vm';
import { ExecutionAbortedError, IDLE_GRACE_MS, LAST_STEPS_MS } from './execution-deadline';
import { ReusableSandboxScript } from './sandbox-script';
import type { RealmDeadlineChecks } from './deadline-guard';
import type { ExecutionContext } from './types';

/**
 * How much later than the checks of the script the engine's watchdog comes. A check throws, and the script goes the way of
 * an error; the watchdog drops the jobs that wait, also those that would have handled a promise that is rejected by then.
 * So it is only for what passes no check.
 */
const AFTER_THE_CHECKS_MS = 100;

const HOOK_WHILE_WAITING =
  'Execution aborted: an async hook of the application became active while the script was waiting';

/**
 * Whether the first use of an `AsyncLocalStorage` makes an async hook, as on Node.js 22. (Seen by the method that does.
 * Using one to find out would make the hook, and it stays.)
 */
const STORES_MAKE_HOOKS = typeof AsyncLocalStorage === 'function' && '_enable' in AsyncLocalStorage.prototype;

const { nextTick } = process;

/**
 * The start of a text that calls the async function written after it, and has its promise as its value. `)` ends the text.
 *
 * The promise is waited for right where it is made. Where the time of a call of `vm` is over just when the script has
 * ended, `vm` throws and nobody gets the promise, whose rejection would be reported as one that nothing handles. (An
 * `await`, as in {@link Answers}: it needs no call, where the engine could end the evaluation.)
 *
 * This makes such a report rare, and does not rule it out: Node.js keeps its list of rejections in JavaScript that runs
 * within the same call, and its time can be over there too. What is reported then is answered in ./sandbox-rejections.
 */
export const START_OF_MAIN =
  '(function (main) { "use strict"; var started, failure; ' +
  '(async function () { try { started = main(); } catch (error) { failure = { error: error }; return; } ' +
  'try { await started; } catch (error) {} })(); ' +
  'if (failure !== undefined) throw failure.error; return started; })(';

type ChecksOfRun = Pick<
  RealmDeadlineChecks,
  'scriptStarts' | 'goOnAlone' | 'resultArrives' | 'stepsAreDone' | 'isTimeOver' | 'end' | 'goesOn' | 'refusedForTime'
>;

export interface ScriptJobs {
  /** For `vm.createContext`: the queue of the script's realm */
  readonly contextOptions: Pick<vm.CreateContextOptions, 'microtaskMode'>;
  /**
   * Whether all built-ins of the realm need the deadline check, not only the few a script with a watchdog has: there is no
   * watchdog, or the script goes on without it once the application uses its first `AsyncLocalStorage`.
   */
  readonly hasAllChecks: boolean;
  /** Why the script did not go on although it had time: the watchdog it was started for cannot be used any more */
  readonly refusal: ExecutionAbortedError | undefined;
  /** The time limit of the call of `vm` in which the script starts, to be asked for right before it */
  startTimeout(): number | undefined;
  /** The realm of the script, before the script starts. The time it has counts from here. */
  open(realm: vm.Context): void;
  /**
   * Starts the script. What it answers with comes in an object: a promise that settled with the value itself would read
   * its `then`.
   *
   * @param run Evaluates the script, with this time limit, and answers with its promise, which no code of the script has seen
   * @param checks The checks of its realm: they learn when the script starts, when a result comes, and whether a watchdog
   *   stands behind them. They end when the script has answered, and go on while the result is read
   */
  start(run: (timeout: number | undefined) => unknown, checks: ChecksOfRun): Promise<{ readonly value: unknown }>;
  /** Calls `settle`, which settles a promise of the script's realm, and has the script go on. Several that are ready go together. */
  settle(settle: () => void): void;
  /** Does `work`, which reads `value` of the script; throws the message of the timeout where that takes too long */
  read<T>(value: unknown, work: () => T): T;
  /** What `describe` makes of what the script threw, or of the timeout where reading that takes too long */
  readFailure<T>(failure: unknown, describe: (failure: unknown) => T): T;
  /** The run is over: nothing of the script goes on, and no job of it is left */
  close(): void;
}

// Captured at load: what runs here runs after scripts have run
const HostPromise = Promise;
const now = performance.now.bind(performance);

/**
 * What a run does once all promise jobs that are ready are done, `undefined` from its end on.
 *
 * Node.js calls nothing given to `nextTick` while promise jobs keep coming, as in a loop that awaits one run after the
 * other. So what waits there holds only this object: with a function of the run it would keep the realm of a run that is
 * over in memory.
 */
interface AfterJobs {
  work: (() => void) | undefined;
}
const doAfterJobs = (after: AfterJobs): void => after.work?.();

/**
 * Reads the answer of a script, in its realm. `then` would make a promise with the constructor it finds, which the
 * script can have replaced and which gets a function of the host then. (An own `constructor` of the promise would keep it
 * from that, and costs the promises of the whole process the fast path of the engine.) An `await` asks for the
 * constructor only to compare it.
 */
interface Answers {
  /** Makes `job` the next job of the realm */
  next(job: () => void): void;
  tell(started: unknown, answered: (value: unknown) => void, failed: (error: unknown) => void): Promise<void>;
}
const ANSWERS = new ReusableSandboxScript(
  `(function () {
    'use strict';
    var ready = Promise.resolve();
    var then = ready.then;
    var apply = Reflect.apply;
    return {
      __proto__: null,
      next: function (job) { apply(then, ready, [function () { job(); }]); },
      tell: async function (started, answered, failed) {
        var value;
        try {
          value = await started;
        } catch (error) {
          failed(error);
          return;
        }
        answered(value);
      }
    };
  })()`,
  { filename: 'script-answers.js' },
);

/** An evaluation that does nothing but run the jobs that are waiting */
const RUN_JOBS = new ReusableSandboxScript('0', { filename: 'script-jobs.js' });

/**
 * The jobs of one run
 *
 * @param timeoutMs How long the script may run
 * @param run What the script can call, whether it checks the deadline itself, and whether it starts without a watchdog
 *   (see `ExecutionContext`)
 */
export function createScriptJobs(
  timeoutMs: number,
  run: Pick<
    ExecutionContext,
    'runsAlone' | 'checksItself' | 'withoutVmTimeout' | 'deadline' | 'scriptStarts' | 'refusedForTime'
  >,
): ScriptJobs {
  const hasQueue = run.runsAlone === true && !jobsHaveScopes();
  const hasAllChecks = !hasQueue || (STORES_MAKE_HOOKS && run.checksItself === true);
  let realm: vm.Context | undefined;
  let answers: Answers;
  let latest: number;
  let isOver = false;
  // Whether there can be jobs in the queue
  let isLeft = hasQueue;
  let ready: Array<() => void> = [];
  let over: (reason: unknown) => void = () => undefined;
  let checks: ChecksOfRun | undefined;
  const afterJobs: AfterJobs = { work: undefined };
  let refusal: ExecutionAbortedError | undefined;
  // (The same text as from the checks and from `vm`)
  const message = `Script execution timed out after ${timeoutMs}ms`;
  const timeLeft = (atLeast: number): number => Math.max(Math.ceil(latest - now()), atLeast);

  // `breakOnSigint` only where nothing around this call ends it: Node.js takes the SIGINT listeners of the application away
  // for such an evaluation, and puts them back in a `finally`, which does not run where the engine ends it from outside
  const runJobs = (timeout?: number, breakOnSigint = false): void => {
    try {
      RUN_JOBS.runInContext(realm as vm.Context, { timeout, breakOnSigint });
    } catch (error: unknown) {
      throw isTimeout(error) ? message : error;
    }
    isLeft = false;
  };

  /**
   * Whether the next call can have the watchdog. Asked before each one: the application can have made an async hook while
   * the script was waiting. (It cannot during the call, as none of its code runs in there.) A script with the few checks
   * of one that has a watchdog does not go on then. The next run has a realm with all checks. (On the queue of the host
   * only the start of a script is asked about, which is no promise job.)
   */
  const hasWatchdog = (): boolean => {
    if (!hasQueue || !jobsHaveScopes()) return true;
    if (hasAllChecks) {
      checks?.goOnAlone();
      return false;
    }
    throw (refusal ??= new ExecutionAbortedError(HOOK_WHILE_WAITING));
  };

  /** Does `work`, which can run code of the script, and the jobs it leaves; throws the message of the timeout where that takes too long */
  const enter = <T>(work: () => T, timeout: number): T => {
    // (Before the script has a realm nothing of it can run: the time can be over while that is made)
    if (!hasQueue || realm === undefined) return work();
    const isWatched = hasWatchdog();
    isLeft = true;
    const workAndJobs = (): T => {
      const made = work();
      runJobs();
      return made;
    };
    return isWatched ? watched(workAndJobs, timeout, message) : workAndJobs();
  };

  const goOn = (): void => {
    const settled = ready;
    ready = [];
    if (isOver) return;
    try {
      if (checks?.resultArrives() === false) throw message;
      enter(
        () => {
          for (const settle of settled) settle();
        },
        timeLeft(LAST_STEPS_MS + AFTER_THE_CHECKS_MS),
      );
      checks?.stepsAreDone();
    } catch (error: unknown) {
      isOver = true;
      over(error);
    }
  };

  if (hasQueue) afterJobs.work = goOn;

  const jobs: ScriptJobs = {
    contextOptions: hasQueue ? { microtaskMode: 'afterEvaluate' } : {},
    hasAllChecks,
    get refusal() {
      return refusal;
    },
    startTimeout() {
      if (run.withoutVmTimeout || !hasWatchdog()) return undefined;
      return timeoutMs + AFTER_THE_CHECKS_MS;
    },
    open(context) {
      realm = context;
      answers = ANSWERS.runInContext(context) as Answers;
      latest = now() + timeoutMs + AFTER_THE_CHECKS_MS;
    },
    start(evaluate, ofRealm) {
      checks = ofRealm;
      if (!hasQueue) afterJobs.work = ofRealm.stepsAreDone;
      run.refusedForTime = ofRealm.refusedForTime;
      return new HostPromise((resolve, reject) => {
        over = reject;
        const timeout = jobs.startTimeout();
        const answered = (value: unknown): void => {
          // (The last reading of the clock: the script can have come to its end between two of its checks)
          const isLate = ofRealm.isTimeOver();
          ofRealm.end();
          if (isLate) reject(message);
          else resolve({ value });
        };
        const failed = (error: unknown): void => {
          ofRealm.end();
          reject(error);
        };
        const begin = (limit?: number): void => {
          latest = now() + timeoutMs + AFTER_THE_CHECKS_MS;
          run.scriptStarts?.();
          ofRealm.scriptStarts(run.deadline);
          if (timeout === undefined) ofRealm.goOnAlone();
          const started = evaluate(limit);
          if (!hasQueue) ofRealm.goOnAlone();
          void answers.tell(started, answered, failed);
        };
        if (!hasQueue) {
          try {
            begin(timeout);
          } catch (error: unknown) {
            // (`vm` names its own limit, which is the later one)
            throw isTimeout(error) ? message : error;
          }
          return;
        }
        // As a job of the script's queue: `vm` runs the others at the end of an evaluation, but not of one that a job makes.
        // So the answer is waited for before they run, and what the script leaves behind ends when it has answered
        let failure: { error: unknown } | undefined;
        answers.next(() => {
          try {
            begin();
          } catch (error: unknown) {
            failure = { error };
          }
        });
        runJobs(timeout, timeout !== undefined);
        if (failure !== undefined) throw failure.error;
      });
    },
    settle(settle) {
      if (hasQueue) {
        // (The jobs of the host that are ready may settle more for the script)
        if (ready.push(settle) === 1) nextTick(doAfterJobs, afterJobs);
        return;
      }
      if (checks?.resultArrives() === false) {
        over(message);
        return;
      }
      // (Runs when the promise jobs that are ready now are done, those of the script among them)
      nextTick(doAfterJobs, afterJobs);
      settle();
    },
    read<T>(value: unknown, work: () => T): T {
      if ((typeof value !== 'object' || value === null) && typeof value !== 'function') return work();
      const isRead = (): T => {
        checks?.goesOn();
        const made = work();
        // (What the script left behind does not go on with it)
        checks?.end();
        return made;
      };
      try {
        return enter(isRead, timeLeft(IDLE_GRACE_MS));
      } finally {
        checks?.end();
      }
    },
    readFailure(failure, describe) {
      // An error of the host runs no code of the script, but maybe one of the application: `Error.prepareStackTrace`
      if (utilTypes.isNativeError(failure) && failure instanceof Error) return describe(failure);
      try {
        return jobs.read(failure, () => describe(failure));
      } catch (error: unknown) {
        return describe(error);
      }
    },
    close() {
      isOver = true;
      afterJobs.work = undefined;
      if (!isLeft) return;
      // A job that waits in the queue would keep the whole realm in memory. What the script still does ends at its next
      // check, as the run is over, and if all of it takes too long the engine drops what is left.
      try {
        enter(() => undefined, LAST_STEPS_MS);
      } catch {
        // Dropped
      }
    },
  };
  return jobs;
}

const probe: { job?: () => void } = Object.create(null);
let probeRealm: vm.Context | undefined;
const RUN_PROBE = new ReusableSandboxScript('Promise.resolve().then(() => job())', { filename: 'jobs-have-scopes.js' });

/** Whether Node.js enters an async scope around each promise job, which it does while an async hook is active */
export function jobsHaveScopes(): boolean {
  if (typeof executionAsyncId !== 'function') return false;
  const outside = executionAsyncId();
  let inside = outside;
  probe.job = () => (inside = executionAsyncId());
  RUN_PROBE.runInContext((probeRealm ??= vm.createContext(probe, { microtaskMode: 'afterEvaluate' })));
  return inside !== outside;
}

const isTimeout = (error: unknown): boolean =>
  (error as { code?: unknown } | null)?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT';

const gate: { run?: () => void } = Object.create(null);
const GATE_REALM = vm.createContext(gate);
const RUN = new ReusableSandboxScript('run()', { filename: 'watched.js' });

/** Does `work` under the watchdog of the engine, and throws `message` where that ends it */
function watched<T>(work: () => T, timeout: number, message: string): T {
  let outcome: { value: T } | { error: unknown } | undefined;
  const outer = gate.run;
  gate.run = () => {
    try {
      outcome = { value: work() };
    } catch (error: unknown) {
      outcome = { error };
    }
  };
  try {
    RUN.runInContext(GATE_REALM, { timeout, displayErrors: false });
  } catch (error: unknown) {
    throw isTimeout(error) ? message : error;
  } finally {
    gate.run = outer;
  }
  // (Narrowed by hand: the compiler does not see that the evaluation has called `run`)
  const done = outcome as unknown as { value: T } | { error: unknown };
  if ('error' in done) throw done.error;
  return done.value;
}
