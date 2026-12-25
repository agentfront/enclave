/**
 * When a script's own deadline checks read the clock (see ../deadline-guard): every 256th check, and
 * more often until the first `await` of a script that is started without the `timeout` of `vm`. The
 * clock of these tests is a number that a test moves on, so nothing here depends on the machine.
 */

import * as vm from 'node:vm';
import {
  MAX_TICKS_PER_CLOCK_CHECK_AT_START,
  realmTickSource,
  TICKS_PER_CLOCK_CHECK,
  type RealmDeadlineChecks,
} from '../deadline-guard';
import { Enclave } from '../enclave';

const TIMEOUT = 800;
const TIMED_OUT = `Script execution timed out after ${TIMEOUT}ms`;

function realm() {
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
  return { clock, checks, passes };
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

describe('deadline checks until the first await, without the timeout of vm', () => {
  it('ends steps that take long at the timeout', () => {
    const { checks, passes } = realm();
    checks.scriptStarts();
    expect(passes(200, 14)).toBe(Math.floor(TIMEOUT / 14));
  });

  it('notices within a few steps that they take long after many quick ones', () => {
    const { checks, passes } = realm();
    checks.scriptStarts();
    expect(passes(10_000, 0)).toBe(10_000);
    const passed = passes(200, 14);
    expect(passed).toBeGreaterThanOrEqual(Math.floor(TIMEOUT / 14));
    expect(passed).toBeLessThan(Math.floor(TIMEOUT / 14) + MAX_TICKS_PER_CLOCK_CHECK_AT_START);
  });

  it('ends the script at the fourth step at the latest when steps longer than the timeout follow quick ones', () => {
    const { checks, passes } = realm();
    checks.scriptStarts();
    expect(passes(10_000, 0)).toBe(10_000);
    expect(passes(100, TIMEOUT)).toBeLessThan(4);
  });

  it('reads the clock seldom while the steps are quick', () => {
    const { clock, checks, passes } = realm();
    checks.scriptStarts();
    clock.readings = 0;
    passes(16_000, 0);
    expect(clock.readings).toBeLessThan(16_000 / MAX_TICKS_PER_CLOCK_CHECK_AT_START + 10);
  });

  it('starts no console line after the timeout, whether or not the check before it has read the clock', () => {
    const { clock, checks, passes } = realm();
    checks.scriptStarts();
    // (After these the next check does not read it)
    expect(passes(8, 0)).toBe(8);
    clock.time += TIMEOUT;
    expect(passes(1, 0)).toBe(1);
    expect(lineStarts(checks)).toBe(TIMED_OUT);
    expect(passes(10, 0)).toBe(0);
  });

  it('counts the time from the start of the script, not from the setup of its realm', () => {
    const { clock, checks, passes } = realm();
    clock.time += 2 * TIMEOUT;
    checks.scriptStarts();
    expect(passes(200, 100)).toBe(TIMEOUT / 100 - 1);
  });

  it('goes back to every 256th check when the start is over', () => {
    const { clock, checks, passes } = realm();
    checks.scriptStarts();
    passes(3, 10);
    checks.startIsOver();
    clock.time += TIMEOUT;
    expect(passes(1000, 0)).toBe(TICKS_PER_CLOCK_CHECK - 1);
  });
});

describe('deadline checks of every other script', () => {
  it('read the clock at every 256th check', () => {
    const { clock, passes } = realm();
    clock.time += TIMEOUT;
    expect(passes(1000, 0)).toBe(TICKS_PER_CLOCK_CHECK - 1);
  });

  it('end the script at the next check when the timeout passes in a console call', () => {
    const { clock, checks, passes } = realm();
    checks.consoleCallStarts();
    clock.time += TIMEOUT;
    checks.consoleCallReturned();
    expect(passes(1000, 0)).toBe(0);
  });

  it('end the script at the next check when the timeout passes after a console call, and it keeps the thread', () => {
    const { clock, checks, passes } = realm();
    checks.consoleCallStarts();
    checks.consoleCallReturned();
    expect(passes(10, 0)).toBe(10);
    checks.consoleCallStarts();
    checks.consoleCallReturned();
    clock.time += TIMEOUT;
    // (Another line is not started)
    expect(lineStarts(checks)).toBe(TIMED_OUT);
    expect(passes(1000, 0)).toBe(0);
  });

  it('end the script at the next check after a short await when the timeout passes in a console call', async () => {
    const { clock, checks, passes } = realm();
    checks.consoleCallStarts();
    clock.time += TIMEOUT;
    checks.consoleCallReturned();
    await undefined;
    await undefined;
    expect(passes(1000, 0)).toBe(0);
  });

  it('count on when it waited in between, and after a console call that started late', async () => {
    const { clock, checks, passes } = realm();
    const writeLine = (ms: number) => {
      checks.consoleCallStarts();
      clock.time += ms;
      checks.consoleCallReturned();
    };
    writeLine(TIMEOUT / 4);
    writeLine(TIMEOUT / 4);
    await new Promise((resolve) => setImmediate(resolve));
    clock.time += TIMEOUT;
    writeLine(TIMEOUT / 4);
    expect(passes(1000, 0)).toBe(TICKS_PER_CLOCK_CHECK - 1);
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
