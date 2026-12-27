/**
 * When a script's own deadline checks read the clock (see ../deadline-guard): every 256th check, and far more often where
 * no watchdog of the engine stands behind them. The clock of these tests is a number that a test moves on, so nothing here
 * depends on the machine.
 */

import * as vm from 'node:vm';
import {
  MAX_TICKS_WITHOUT_WATCHDOG,
  realmTickSource,
  TICKS_PER_CLOCK_CHECK,
  type RealmDeadlineChecks,
} from '../deadline-guard';
import { Enclave } from '../enclave';
import { LAST_STEPS_MS } from '../execution-deadline';

const TIMEOUT = 800;
const TIMED_OUT = `Script execution timed out after ${TIMEOUT}ms`;

/** A realm with the checks of a script that has not started */
function realmBefore() {
  const clock = { time: 1_000_000, readings: 0 };
  const context = vm.createContext({
    readClock: () => {
      clock.readings++;
      return clock.time;
    },
  });
  vm.runInContext('Date.now = readClock;', context);
  const checks = vm.runInContext(realmTickSource(TIMEOUT), context) as RealmDeadlineChecks;
  const check = vm.runInContext('__safe_tick', context) as () => void;
  /** Makes `count` checks that are `ms` apart; how many passed before one ended the script */
  const passes = (count: number, ms: number): number => {
    for (let i = 0; i < count; i++) {
      clock.time += ms;
      try {
        check();
      } catch (error) {
        expect(error).toBe(TIMED_OUT);
        return i;
      }
    }
    return count;
  };
  return { clock, checks, check, passes };
}

/** The checks of a script that has started */
function realm() {
  const made = realmBefore();
  made.checks.scriptStarts();
  return made;
}

/** The checks of a script that has started without a watchdog */
function realmAlone() {
  const made = realm();
  made.checks.goOnAlone();
  return made;
}

/** Starts a console line: what ended the script instead, or `undefined` */
function lineStarts(checks: RealmDeadlineChecks): unknown {
  try {
    checks.consoleCallStarts();
    return undefined;
  } catch (error) {
    return error;
  }
}

describe('deadline checks without a watchdog', () => {
  it('ends steps that take long at the timeout', () => {
    const { passes } = realmAlone();
    expect(passes(200, 14)).toBe(Math.floor(TIMEOUT / 14));
  });

  it('notices within a few steps that they take long after many quick ones', () => {
    const { passes } = realmAlone();
    expect(passes(10_000, 0)).toBe(10_000);
    const passed = passes(200, 14);
    expect(passed).toBeGreaterThanOrEqual(Math.floor(TIMEOUT / 14));
    expect(passed).toBeLessThan(Math.floor(TIMEOUT / 14) + MAX_TICKS_WITHOUT_WATCHDOG);
  });

  it('ends the script at the fourth step at the latest when steps longer than the timeout follow quick ones', () => {
    const { passes } = realmAlone();
    expect(passes(10_000, 0)).toBe(10_000);
    expect(passes(100, TIMEOUT)).toBeLessThan(4);
  });

  it('does so after an await as well', async () => {
    const { passes } = realmAlone();
    expect(passes(100, 0)).toBe(100);
    await new Promise((resolve) => setImmediate(resolve));
    expect(passes(10_000, 0)).toBe(10_000);
    expect(passes(100, TIMEOUT)).toBeLessThan(4);
  });

  it('reads the clock seldom while the steps are quick', () => {
    const { clock, passes } = realmAlone();
    clock.readings = 0;
    passes(16_000, 0);
    expect(clock.readings).toBeLessThan(16_000 / MAX_TICKS_WITHOUT_WATCHDOG + 10);
  });

  it('starts no console line after the timeout, whether or not the check before it has read the clock', () => {
    const { clock, checks, passes } = realmAlone();
    // (After these the next check does not read it)
    expect(passes(8, 0)).toBe(8);
    clock.time += TIMEOUT;
    expect(passes(1, 0)).toBe(1);
    expect(lineStarts(checks)).toBe(TIMED_OUT);
    expect(passes(10, 0)).toBe(0);
  });

  it('counts the time from the start of the script, not from the setup of its realm', () => {
    const { clock, checks, passes } = realmBefore();
    clock.time += 2 * TIMEOUT;
    checks.scriptStarts();
    checks.goOnAlone();
    expect(passes(200, 100)).toBe(TIMEOUT / 100 - 1);
  });
});

describe('deadline checks of every other script', () => {
  it('refuse nothing before the script starts, however long the setup of its realm takes', () => {
    const { clock, checks, passes } = realmBefore();
    clock.time += 2 * TIMEOUT;
    expect(passes(1000, 0)).toBe(1000);
    expect(() => checks.builtIn(true)).not.toThrow();
    expect(() => checks.builtIn()).not.toThrow();
    checks.scriptStarts();
    expect(passes(1000, 0)).toBe(1000);
  });

  it('let the result be read when what the script left behind has used up its checks', () => {
    const { clock, checks, check, passes } = realm();
    checks.end();
    const settles = () => {
      for (let i = 0; ; i++) {
        try {
          check();
        } catch (error) {
          expect(error).toBe('Script execution has ended');
          return i;
        }
      }
    };
    expect(settles()).toBeGreaterThan(0);

    // A getter of the result has the time that is left
    checks.goesOn();
    expect(passes(1000, 0)).toBe(1000);
    expect(() => checks.builtIn(true)).not.toThrow();
    checks.end();
    expect(settles()).toBe(0);

    // And no more than that
    checks.goesOn();
    clock.time += TIMEOUT;
    expect(passes(1000, 0)).toBeLessThan(TICKS_PER_CLOCK_CHECK);
  });

  it('read the clock at every 256th check', () => {
    const { clock, passes } = realm();
    clock.time += TIMEOUT;
    expect(passes(1000, 0)).toBe(TICKS_PER_CLOCK_CHECK - 1);
  });

  it('end the script at the next check when the timeout passes in a callback of the application', () => {
    const { clock, checks, passes } = realm();
    checks.consoleCallStarts();
    clock.time += TIMEOUT;
    checks.callbackReturned();
    expect(passes(1000, 0)).toBe(0);
  });

  it('end the script at the next check when the timeout passes in a built-in that can take long', () => {
    const { clock, checks, passes } = realm();
    checks.builtIn(true);
    clock.time += TIMEOUT;
    expect(passes(1000, 0)).toBe(0);
  });

  it('start no console line after the timeout', () => {
    const { clock, checks, passes } = realm();
    expect(lineStarts(checks)).toBeUndefined();
    checks.callbackReturned();
    expect(passes(10, 0)).toBe(10);
    clock.time += TIMEOUT;
    expect(lineStarts(checks)).toBe(TIMED_OUT);
    expect(passes(1000, 0)).toBe(0);
  });

  it('end the script at the next check after a short await when the timeout passes in a callback of the application', async () => {
    const { clock, checks, passes } = realm();
    clock.time += TIMEOUT;
    checks.callbackReturned();
    await undefined;
    await undefined;
    expect(passes(1000, 0)).toBe(0);
  });
});

describe.each([
  ['with a watchdog', realm],
  ['without one', realmAlone],
])('the end of the time of a script (%s)', (_kind, make) => {
  /** The next check reads the clock */
  const passesOne = ({ checks, passes }: ReturnType<typeof realm>): boolean => {
    checks.callbackReturned();
    return passes(1, 0) === 1;
  };

  it('is noticed when the script has answered, also between two checks', () => {
    const { clock, checks } = make();
    clock.time += TIMEOUT - 1;
    expect(checks.isTimeOver()).toBe(false);
    clock.time += 1;
    expect(checks.isTimeOver()).toBe(true);
  });

  it('is not taken back when the script catches what a check threw', () => {
    const made = make();
    made.clock.time += TIMEOUT;
    expect(passesOne(made)).toBe(false);
    expect(made.checks.resultArrives()).toBe(false);
    expect(passesOne(made)).toBe(false);
    expect(made.checks.isTimeOver()).toBe(true);
  });

  it('leaves some time to finish with a result that arrives later', () => {
    const made = make();
    made.clock.time += 2 * TIMEOUT;
    made.checks.resultArrives();
    made.clock.time += LAST_STEPS_MS - 1;
    expect(passesOne(made)).toBe(true);
    expect(lineStarts(made.checks)).toBeUndefined();
    expect(made.checks.isTimeOver()).toBe(false);
    made.clock.time += 1;
    expect(passesOne(made)).toBe(false);
  });

  it('leaves that time once for all results, however long the script waits for them', () => {
    const made = make();
    made.clock.time += TIMEOUT;
    for (let i = 0; i < 2; i++) {
      expect(made.checks.resultArrives()).toBe(true);
      expect(passesOne(made)).toBe(true);
      // (No check follows this step)
      made.clock.time += LAST_STEPS_MS / 2 - 1;
      made.checks.stepsAreDone();
      made.clock.time += TIMEOUT;
    }
    expect(made.checks.resultArrives()).toBe(true);
    made.clock.time += 1;
    expect(passesOne(made)).toBe(true);
    made.clock.time += 1;
    expect(passesOne(made)).toBe(false);
  });

  it('delivers no result when that time is used up', () => {
    const made = make();
    made.clock.time += TIMEOUT;
    expect(made.checks.resultArrives()).toBe(true);
    // (Another one that comes while the script goes on with the first)
    expect(made.checks.resultArrives()).toBe(true);
    made.clock.time += LAST_STEPS_MS;
    made.checks.stepsAreDone();
    expect(made.checks.resultArrives()).toBe(false);
  });

  it('is no matter of a result that arrives in time', () => {
    const made = make();
    made.clock.time += TIMEOUT - 1;
    made.checks.resultArrives();
    made.clock.time += 1;
    expect(passesOne(made)).toBe(false);
  });
});

describe.each([
  ['double VM', {}],
  ['single VM', { doubleVm: { enabled: false } }],
])('timeout with a consoleHandler (%s)', (_sandbox, options) => {
  it('ends a loop whose passes each take long, before the first await', async () => {
    const enclave = new Enclave({ timeout: 400, memoryLimit: 0, consoleHandler: () => undefined, ...options });
    try {
      // 250 passes, each a sort of some milliseconds: seconds in all, and less than 256 checks
      const result = await enclave.run(`
        let word = 'xxxxxxxxxxxxxxxxxxxx';
        ${'word = word + word; '.repeat(9)}
        let words = [word + '3', word + '1', word + '2', word + '9', word + '5', word + '7', word + '8', word + '4'];
        ${'words = words.concat(words); '.repeat(11)}
        let sorted = 0;
        for (let i = 0; i < 250; i++) { sorted += words.slice().sort().length; }
        return sorted;
      `);
      expect(result.error?.message).toBe('Script execution timed out after 400ms');
    } finally {
      enclave.dispose();
    }
  }, 60_000);

  // (Without a check in front of it, each takes twenty seconds: a call sorts a list and makes two more, thirteen deep)
  const work = 'words.slice().sort(), f(n - 1).catch(String), f(n - 1).catch(String)';
  it.each([
    ['extends something', `class extends (n > 0 ? (${work}, null.x) : null.x) {}`],
    ['has a computed key', `class { static [n > 0 ? (${work}, null.x) : null.x] = 1; }`],
    ['extends another class', `class extends (n > 0 ? (${work}, Set) : Set) {}`],
  ])(
    'ends calls whose parameter `__proto__` has a class as its default that %s',
    async (_what, written) => {
      const enclave = new Enclave({ preset: 'permissive', memoryLimit: 0, timeout: 100, ...options });
      const started = Date.now();
      const result = await enclave.run(`
      let word = 'xxxxxxxxxxxxxxxxxxxx';
      ${'word = word + word; '.repeat(9)}
      let words = [word + '3', word + '1', word + '2', word + '9', word + '5', word + '7', word + '8', word + '4'];
      ${'words = words.concat(words); '.repeat(7)}
      const f = async (n, __proto__ = ${written}) => 1;
      await 0;
      await f(13).catch(String);
      return 1;
    `);
      enclave.dispose();

      // (No other error: with the calls ended, the script itself can still come to its last statement)
      expect(result.error?.message ?? 'Script execution timed out after 100ms').toBe(
        'Script execution timed out after 100ms',
      );
      expect(Date.now() - started).toBeLessThan(5000);
    },
    60_000,
  );
});
