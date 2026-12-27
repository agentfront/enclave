/**
 * A promise of a class that a script derives from the class of its promises
 */

import { Enclave } from '../enclave';

const VMS = [
  ['double VM', {}],
  ['single VM', { doubleVm: { enabled: false } }],
] as const;

/** (The class of a script's promises has no name there) */
const HEAD = `
  const Kind = (async () => 1)().constructor;
  class Named extends Kind { constructor(run) { super(run); this.name = 'named'; } }
`;

describe.each(VMS)('A promise of a subclass, %s', (_vm, vm) => {
  const run = async (script: string, memoryLimit: number): Promise<unknown> => {
    const enclave = new Enclave({ preset: 'permissive', ...vm, memoryLimit });
    try {
      const result = await enclave.run(`${HEAD} ${script}`);
      expect(result.error?.message).toBeUndefined();
      return result.value;
    } finally {
      enclave.dispose();
    }
  };

  describe.each([1_000_000, 0])('memoryLimit %s', (memoryLimit) => {
    it.each<[string, string, unknown]>([
      ['then', 'Named.resolve(1).then((value) => value + 1)', 2],
      ['then without a function', 'Named.resolve(1).then()', 1],
      ['catch', 'Named.reject(3).catch((reason) => reason + 1)', 4],
      ['finally', 'Named.resolve(5).finally(() => 6)', 5],
      ['all', 'Named.all([1, Named.resolve(2)])', [1, 2]],
    ])('%s answers with a promise of the class', async (_method, made, value) => {
      const script = `const made = ${made}; return [made instanceof Named, made.name, await made];`;
      expect(await run(script, memoryLimit)).toEqual([true, 'named', value]);
    });

    it('settles in its turn', async () => {
      const script = `
        const order = [];
        Named.resolve().then(() => order.push(1)).then(() => order.push(4));
        (async () => 1)().then(() => order.push(2)).then(() => order.push(5));
        Named.resolve().then(() => order.push(3)).then(() => order.push(6));
        for (let i = 0; i < 5; i++) { await 1; }
        return order;
      `;
      expect(await run(script, memoryLimit)).toEqual([1, 2, 3, 4, 5, 6]);
    });

    it('answers with the error of a function', async () => {
      const script = `
        const made = Named.resolve(1).then(() => { throw new Error('of the function'); });
        try { await made; } catch (error) { return [made instanceof Named, error.message]; }
      `;
      expect(await run(script, memoryLimit)).toEqual([true, 'of the function']);
    });

    it('is left as it was', async () => {
      const script = `
        const made = Named.resolve(1);
        made.then((value) => value);
        return [Object.keys(made), Object.isExtensible(made), await Object.freeze(made).then((value) => value)];
      `;
      expect(await run(script, memoryLimit)).toEqual([['name'], true, 1]);
    });
  });
});
