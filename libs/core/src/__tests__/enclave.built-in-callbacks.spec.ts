/**
 * Functions of the engine that a script hands to a built-in method, or binds: they give the engine's answers, look
 * like the engine's functions, and end with the script at its timeout.
 */

import { setFlagsFromString } from 'node:v8';

import { Enclave } from '../enclave';
import type { CreateEnclaveOptions } from '../types';

describe.each<[string, CreateEnclaveOptions]>([
  ['double VM', {}],
  ['single VM', { doubleVm: { enabled: false } }],
])('built-in functions as callbacks and bound, %s', (_vm, given) => {
  // (With a `consoleHandler` and a line of the script, the checks alone end it)
  const run = async (code: string, more: CreateEnclaveOptions = {}) => {
    const enclave = new Enclave({
      preset: 'permissive',
      timeout: 20000,
      consoleHandler: () => undefined,
      ...given,
      ...more,
    });
    try {
      return await enclave.run(`console.log('starts'); ${code}`);
    } finally {
      enclave.dispose();
    }
  };

  it.each<[string, unknown]>([
    [`['1', '2', 'x'].map(Number).join()`, '1,2,NaN'],
    [`[1, null, 'a'].map(String).join()`, '1,null,a'],
    [`['10', '9', '8'].map(parseInt).join()`, '10,NaN,NaN'],
    [`['1.5', '2'].map(parseFloat).join()`, '1.5,2'],
    [`Array.from(['3', '4'], Number).join()`, '3,4'],
    [`'a1b22'.replace(/[0-9]+/g, String)`, 'a1b22'],
    [`const parts = []; new Map([['a', 1]]).forEach(parts.push, parts); parts.length`, 3],
  ])('gives what the engine gives: %s', async (code, value) => {
    const [last, ...first] = code.split('; ').reverse();
    expect(await run(`${first.reverse().join('; ')}; return ${last};`)).toMatchObject({ success: true, value });
  });

  it('gives a method a long list of arguments', async () => {
    const result = await run(
      `
      const rows = Array.from({ length: 30001 }, (_, i) => (i * 7) % 4501 + 33);
      const some = rows.slice(0, 25000);
      const few = rows.slice(0, 15000);
      const all = [1];
      const count = all.push(...rows);
      const isInOrder = rows.every((row, i) => row === all[i + 1]);
      const text = String.fromCharCode(...few);
      const between = [1, 2, 3];
      const gone = between.splice(-2, 1, ...some);
      const before = [1, 2];
      const length = before.unshift(...some);
      const joined = [1].concat(...some, [2, [3]]);
      const isInPlace = some.every((row, i) => row === between[i + 1] && row === before[i] && row === joined[i + 1]);
      return [count, isInOrder, Math.max(...few), Math.min(...few), Math.max(...few, NaN), text.length,
        text === few.map((code) => String.fromCharCode(code)).join(''),
        gone, between.length, between.at(-1), length, before.slice(-2), joined.length, joined.slice(-2), isInPlace];
    `,
      { maxIterations: 1e9, memoryLimit: 8 * 1024 * 1024 },
    );
    expect(result.error).toBeUndefined();
    const lists = [[2], 25002, 3, 25002, [1, 2], 25003, [2, [3]], true];
    expect(result.value).toEqual([30002, true, 4527, 33, NaN, 15000, true, ...lists]);
  });

  it('has no FinalizationRegistry but one from `globals`', async () => {
    const code = 'async function __ag_main() { return typeof FinalizationRegistry; }';
    const options: CreateEnclaveOptions = { validate: false, transform: false, securityLevel: 'PERMISSIVE' };
    const plain = async (globals: Record<string, unknown>) => {
      const enclave = new Enclave({ ...given, ...options, globals });
      try {
        return (await enclave.run(code)).value;
      } finally {
        enclave.dispose();
      }
    };
    expect(await plain({})).toBe('undefined');
    expect(await plain({ FinalizationRegistry: 'a text' })).toBe('string');
  });

  it('calls the callbacks of promises in the order of the engine, with what the engine gives them', async () => {
    const code = `
      const log = [];
      const say = (text) => { log.push(text); };
      const one = (async () => 1)();
      const fails = async () => { throw new Error('no'); };
      const own = { then(resolve) { say('own ' + (this === own)); resolve('from own'); } };
      const odd = { then: 5 };
      const all = [
        one.then((value) => say('value ' + value)),
        one.then(() => own).then(say),
        one.then(() => one).then(() => say('a promise')),
        one.then(() => odd).then((value) => say('odd ' + (value === odd))),
        one.then().then(say),
        one.then(5, 5).then((value) => say('no callback ' + value)),
        fails().then(say, (error) => { say('second ' + error.message); return own; }).then(say),
        fails().catch(() => fails()).catch((error) => say('caught ' + error.message)),
        one.finally((...given) => { say('finally ' + given.length); return own; }).then((value) => say('kept ' + value)),
        fails().finally(() => { throw new Error('other'); }).catch((error) => say(error.message)),
        (async () => { for (let i = 0; i < 9; i++) { await i; say('step ' + i); } })(),
      ];
      for (const promise of all) await promise;
      return log.join();`;
    const inTheEngine = await new Function(`return (async () => { ${code} })()`)();
    for (const memoryLimit of [0, 1024 * 1024]) {
      expect((await run(code, { memoryLimit })).value).toBe(inTheEngine);
    }
    const enclave = new Enclave({ preset: 'permissive', ...given });
    expect((await enclave.run(code)).value).toBe(inTheEngine);
    enclave.dispose();
  });

  it('has neither `Temporal` nor `toTemporalInstant` of a date', async () => {
    const result = await run(`return [typeof Temporal, 'toTemporalInstant' in new Date(0)];`);
    expect(result.value).toEqual(['undefined', false]);
  });

  it('leaves a bound function what it is', async () => {
    const result = await run(`
      class Point { constructor(x, y) { this.x = x; this.y = y; } }
      const five = Number.bind(null, '5');
      const point = new (Point.bind(null, 1))(2);
      const slice = [1, 2, 3].slice.bind([1, 2, 3], 1);
      return [five(), five.name, five.length, 'prototype' in five, point.x + point.y, point instanceof Point,
        slice().join(), slice.name, slice.length];
    `);
    expect(result.value).toEqual([5, 'bound Number', 0, false, 3, true, '2,3', 'bound slice', 1]);
  });

  it('runs in a process with the V8 flag `--expose-gc`, whose function a script does not get', async () => {
    setFlagsFromString('--expose-gc');
    const enclave = new Enclave({ preset: 'permissive', validate: false, transform: false, timeout: 20000, ...given });
    try {
      const result = await enclave.run(`async function __ag_main() { return [typeof gc, parseInt('7')].join(); }`);
      expect(result.value ?? result.error).toBe('undefined,7');
    } finally {
      enclave.dispose();
      setFlagsFromString('--no-expose-gc');
    }
  });

  it.each([
    ['promise of `then`', 'one.then(next)'],
    ['call of an async function', 'step(1)'],
  ])('lets a loop go on that awaits each %s before it makes the next one', async (_what, promise) => {
    const enclave = new Enclave({
      preset: 'permissive',
      memoryLimit: 64 * 1024,
      maxIterations: 1e5,
      timeout: 60000,
      ...given,
    });
    const result = await enclave.run(`
      const one = (async () => 1)();
      const next = (value) => value;
      const step = async (value) => value;
      let sum = 0;
      for (let i = 0; i < 60000; i++) { sum = sum + await ${promise}; }
      return sum;`);
    enclave.dispose();
    expect(result.value ?? result.error).toBe(60000);
  });

  it('has one function where the engine has one under two names', async () => {
    const enclave = new Enclave({ preset: 'permissive', validate: false, transform: false, timeout: 20000, ...given });
    const result = await enclave.run(`async function __ag_main() {
      const map = new Map([[1, 2]]);
      const set = new Set([1]);
      const bytes = new Uint8Array(1);
      return [map.entries === map[Symbol.iterator], set.values === set[Symbol.iterator], set.keys === set.values,
        bytes.values === bytes[Symbol.iterator], [...map.entries(), ...set.keys(), ...bytes.values()].join()];
    }`);
    enclave.dispose();
    expect(result.value).toEqual([true, true, true, true, '1,2,1,0']);
  });

  it.each([
    ['deleted', 'delete globalThis[name]'],
    ['replaced', 'globalThis[name] = null'],
  ])('gives the same answers when the script has %s the global names', async (_how, change) => {
    // (The transform gives a script names of its own)
    const enclave = new Enclave({ preset: 'permissive', validate: false, transform: false, timeout: 20000, ...given });
    const result = await enclave.run(`async function __ag_main() {
      const list = Array;
      const uses = [
        () => list.from('ab').join(),
        () => 'abc'.replace(/b/, 'x'),
        () => 'a,b'.split(/,/).length,
        () => 'abcb'.match(/b/g).length,
        () => list.fromAsync([1], 1).catch((error) => error.name),
        () => ((a, b) => a + b).apply(null, [1, 2]),
        () => ((a, b) => a + b).bind(null, 1)(2),
      ];
      const answers = async () => { const all = []; for (const use of uses) all.push(await use()); return all.join(); };
      const before = await answers();
      for (const name of ['Array', 'Function', 'Map', 'Object', 'Reflect', 'String', 'Symbol', 'WeakSet']) {
        try { ${change}; } catch { /* some cannot be changed */ }
      }
      return [before, await answers(), typeof Symbol];
    }`);
    enclave.dispose();
    const answers = 'a,b,axc,2,2,TypeError,3,3';
    expect(result.value).toEqual([answers, answers, change.startsWith('delete') ? 'undefined' : 'object']);
  });

  it.each([
    [
      'converts values with bound functions',
      `const five = Number.bind(null, '5'); for (let i = 0; i < 1e9; i++) { sum += five(); }`,
    ],
    [
      'converts lists with a function of the engine',
      `const texts = ['1', '2', '3']; for (let i = 0; i < 1e9; i++) { sum += texts.map(Number).length; }`,
    ],
    ['sorts lists', `for (let i = 0; i < 1e9; i++) { sum += ['c', 'a', 'b'].sort().length; }`],
  ])('ends a script at its timeout that %s in a loop', async (_what, loop) => {
    const start = Date.now();
    const result = await run(`let sum = 0; await 0; ${loop} return sum;`, {
      timeout: 200,
      maxIterations: 1e9,
      memoryLimit: 0,
    });
    expect(result.error?.message).toMatch(/timed out after 200ms|Execution aborted$/);
    // (Real time: a busy machine gets some room)
    expect(Date.now() - start).toBeLessThan(5000);
  });
});
