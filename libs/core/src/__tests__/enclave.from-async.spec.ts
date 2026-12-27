/**
 * `Array.fromAsync` in a script answers what the language says
 */

import { Enclave } from '../enclave';

const VMS = [
  ['double VM', {}],
  ['single VM', { doubleVm: { enabled: false } }],
] as const;

describe.each(VMS)('Array.fromAsync, %s', (_vm, vm) => {
  const run = async (script: string, options = {}): Promise<unknown> => {
    const enclave = new Enclave({ preset: 'permissive', toolHandler: async () => ['a', 'b'], ...vm, ...options });
    try {
      const result = await enclave.run(script);
      expect(result.error?.message).toBeUndefined();
      return result.value;
    } finally {
      enclave.dispose();
    }
  };

  it('counts each item once toward `memoryLimit`', async () => {
    // (A list of this length takes about three quarters of the limit)
    const script = `
      const items = function* () { for (let i = 0; i < 100000; i++) { yield i; } };
      const made = await Array.fromAsync(items());
      return [made.length, made[99999]];
    `;
    const limits = { memoryLimit: 1024 * 1024, maxIterations: 1e6, timeout: 20_000 };
    expect(await run(script, limits)).toEqual([100000, 99999]);
  });

  it.each([
    ['as a method of `Array`', 'Array.fromAsync(source, at)'],
    ['on its own', '(0, Array.fromAsync)(source, at)'],
  ])('counts each item of an object with a length once, called %s', async (_how, call) => {
    const script = `
      const source = { length: 100000 };
      const at = (item, index) => index;
      const made = await ${call};
      return [made.length, made[99999]];
    `;
    const limits = { memoryLimit: 1024 * 1024, maxIterations: 1e6, timeout: 20_000 };
    expect(await run(script, limits)).toEqual([100000, 99999]);
  });

  describe.each([1_000_000, 0])('memoryLimit %s', (memoryLimit) => {
    it.each<[string, string, unknown]>([
      ['a list', '[1, 2, 3]', [1, 2, 3]],
      ['a text', `'abc'`, ['a', 'b', 'c']],
      ['a set', 'new Set([1, 2])', [1, 2]],
      ['a map', 'new Map([[1, 2]])', [[1, 2]]],
      ['a generator', '(function* () { yield 1; yield 2; })()', [1, 2]],
      ['an async generator', '(async function* () { yield 1; yield 2; })()', [1, 2]],
      ['promises', '[Promise1, 2]', [1, 2]],
      ['an object with a length', `{ length: 2, 0: 'x', 1: Promise1 }`, ['x', 1]],
      ['nothing', '[]', []],
      ['the answer of a tool', `await callTool('list', {})`, ['a', 'b']],
      ['a function for each item', '[1, 2, 3], (item, index) => item * 10 + index', [10, 21, 32]],
      ['an async function for each item', '[1, 2], async (item) => item + 1', [2, 3]],
      ['a function with its own `this`', '[1, 2], function (item) { return item + this.more; }, { more: 5 }', [6, 7]],
    ])('goes through %s', async (_source, given, items) => {
      const script = `const Promise1 = (async () => 1)(); return await Array.fromAsync(${given});`;
      expect(await run(script, { memoryLimit })).toEqual(items);
    });

    it('waits for each item before it asks for the next', async () => {
      const script = `
        const steps = [];
        const source = (function* () { for (const n of [1, 2]) { steps.push('item ' + n); yield n; } steps.push('end'); })();
        await Array.fromAsync(source, async (n) => { steps.push('begin ' + n); await n; steps.push('done ' + n); return n; });
        return steps;
      `;
      expect(await run(script, { memoryLimit })).toEqual([
        'item 1',
        'begin 1',
        'done 1',
        'item 2',
        'begin 2',
        'done 2',
        'end',
      ]);
    });

    it('answers with the error of an item, and closes the source once', async () => {
      const script = `
        const steps = [];
        const source = (function* () { try { yield 1; yield 2; } finally { steps.push('closed'); } })();
        try { await Array.fromAsync(source, () => { throw new Error('of the function'); }); } catch (error) { steps.push(error.message); }
        return steps;
      `;
      expect(await run(script, { memoryLimit })).toEqual(['closed', 'of the function']);
    });

    it('answers with a rejected promise where it is called with something else', async () => {
      const script = `
        const answers = [];
        for (const given of [[undefined], [[1], 5]]) {
          const made = Array.fromAsync(...given);
          answers.push(typeof made.then);
          try { await made; } catch (error) { answers.push(error.name); }
        }
        return answers;
      `;
      expect(await run(script, { memoryLimit })).toEqual(['function', 'TypeError', 'function', 'TypeError']);
    });

    it('has the name and the length of the built-in', async () => {
      expect(await run('return [Array.fromAsync.name, Array.fromAsync.length];', { memoryLimit })).toEqual([
        'fromAsync',
        1,
      ]);
    });
  });
});
