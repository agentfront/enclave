/**
 * Entries of `globals` that have the name of an object of the engine
 */

import { Enclave } from '../enclave';
import type { SecurityLevel } from '../types';

describe.each([
  ['double VM', {}],
  ['single VM', { doubleVm: { enabled: false } }],
])('globals with a name of the engine, %s', (_vm, vm) => {
  const LEVELS: SecurityLevel[] = ['STRICT', 'SECURE', 'STANDARD', 'PERMISSIVE'];

  it.each(LEVELS)('a script runs beside them at the level %s', async (securityLevel) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      for (const globals of [
        { Reflect: {} },
        { Reflect: { version: 2 } },
        { Promise: { version: 2 } },
        { Symbol: 'S' },
      ]) {
        const enclave = new Enclave({ securityLevel, globals, toolHandler: async () => [1, 2, 3], ...vm });
        const result = await enclave.run(`
          const rows = await callTool('rows', {});
          const twice = async (row) => row * 2;
          const sums = [];
          for (const row of rows) { sums.push(await twice(row)); }
          return sums;
        `);
        enclave.dispose();
        expect([globals, result.error?.message ?? result.value]).toEqual([globals, [2, 4, 6]]);
      }
    } finally {
      warn.mockRestore();
    }
  });
});
