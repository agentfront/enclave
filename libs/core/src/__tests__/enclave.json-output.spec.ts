/**
 * JSON.stringify in the double VM and the single VM: the same text as before, and its output counted toward memoryLimit.
 */

import { Enclave } from '../enclave';
import type { CreateEnclaveOptions } from '../types';

const MODES: Array<[string, boolean]> = [
  ['double VM', true],
  ['single VM', false],
];

describe.each(MODES)('JSON.stringify output counts toward memoryLimit (%s)', (_mode, doubleVm) => {
  let warn: jest.SpyInstance;
  beforeAll(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterAll(() => warn.mockRestore());

  async function run(code: string, options: Partial<CreateEnclaveOptions> = {}) {
    const enclave = new Enclave({ timeout: 5000, doubleVm: { enabled: doubleVm }, ...options });
    try {
      return await enclave.run(code);
    } finally {
      enclave.dispose();
    }
  }

  it('writes the same text as before for ordinary values', async () => {
    const data = {
      id: 7,
      name: 'Ada "Countess" Lovelace\n',
      tags: ['math', 'poetry', null, true, -0, 1.5e21],
      nested: { when: '1970-01-01T00:00:00.000Z', empty: {}, list: [[], [{}]] },
      unicode: 'é中 😀',
    };
    const result = await run(`
      const data = ${JSON.stringify(data)};
      return [JSON.stringify(data), JSON.stringify(data, null, 2), JSON.stringify(data, ['id', 'tags']), JSON.stringify(data.tags, null, '\\t')];
    `);
    expect(result.success).toBe(true);
    expect(result.value).toEqual([
      JSON.stringify(data),
      JSON.stringify(data, null, 2),
      JSON.stringify(data, ['id', 'tags']),
      JSON.stringify(data.tags, null, '\t'),
    ]);
  });

  it('writes tool results and Dates as before', async () => {
    const result = await run(
      `
      const r = await callTool('records', {});
      return JSON.stringify({ r, list: r.items, at: new Date(0) });
    `,
      { toolHandler: async () => ({ items: [1, 'two', { three: 3 }], ok: true }) },
    );
    expect(result.success).toBe(true);
    expect(result.value).toBe(
      JSON.stringify({
        r: { items: [1, 'two', { three: 3 }], ok: true },
        list: [1, 'two', { three: 3 }],
        at: new Date(0),
      }),
    );
  });

  it('charges the text it writes to memoryUsage', async () => {
    const plain = await run(`const s = 'x'.repeat(50000); return s.length;`, { memoryLimit: 4 * 1024 * 1024 });
    const written = await run(`const s = 'x'.repeat(50000); return JSON.stringify([s, s, s]).length;`, {
      memoryLimit: 4 * 1024 * 1024,
    });
    expect(written.success).toBe(true);
    expect(written.value).toBe(150010);
    expect((written.stats.memoryUsage ?? 0) - (plain.stats.memoryUsage ?? 0)).toBeGreaterThanOrEqual(150010 * 2);
  });

  it('refuses output larger than the memory budget', async () => {
    const result = await run(
      `
      const s = 'x'.repeat(50000);
      const wide = [];
      for (let i = 0; i < 12; i++) wide.push(s);
      return JSON.stringify(wide).length;
    `,
      { memoryLimit: 1024 * 1024 },
    );
    expect(result.success).toBe(false);
    expect(result.error?.name).toBe('MemoryLimitError');
    expect(result.error?.code).toBe('MEMORY_LIMIT_EXCEEDED');
    expect(result.error?.message).toMatch(/^Memory limit exceeded/);
    expect(result.stats.memoryUsage ?? 0).toBeLessThan(2 * 1024 * 1024);
  });

  it('hands the script a refusal it catches with its code', async () => {
    const result = await run(
      `
      const s = 'x'.repeat(50000);
      const wide = [];
      for (let i = 0; i < 12; i++) wide.push(s);
      try {
        JSON.stringify(wide);
        return 'written';
      } catch (e) {
        return { name: e.name, code: e.code };
      }
    `,
      { memoryLimit: 1024 * 1024 },
    );
    expect(result.value).toEqual({ name: 'MemoryLimitError', code: 'MEMORY_LIMIT_EXCEEDED' });
  });

  it('fails with the error the script throws after it caught a refusal', async () => {
    const result = await run(
      `
      const s = 'x'.repeat(50000);
      const wide = [];
      for (let i = 0; i < 12; i++) wide.push(s);
      try {
        JSON.stringify(wide);
      } catch (e) {
        throw new Error('no report');
      }
    `,
      { memoryLimit: 1024 * 1024 },
    );
    expect(result.success).toBe(false);
    expect(result.error?.message).toBe('no report');
    expect(result.error?.code).toBe(doubleVm ? 'DOUBLE_VM_EXECUTION_ERROR' : 'VM_EXECUTION_ERROR');
  });

  it('returns what the script returns after it catches the refusal, and refuses every later counted allocation', async () => {
    const result = await run(
      `
      const s = 'x'.repeat(50000);
      const wide = [];
      for (let i = 0; i < 12; i++) wide.push(s);
      let outcome = 'written';
      try {
        JSON.stringify(wide);
      } catch (e) {
        outcome = 'caught';
      }
      const attempt = (make) => {
        try {
          make();
          return 'made';
        } catch (e) {
          return 'refused';
        }
      };
      const v = 'ab';
      return {
        outcome,
        push: attempt(() => [].push(1)),
        repeat: attempt(() => 'x'.repeat(10)),
        concat: attempt(() => v.concat(v)),
        join: attempt(() => v + v),
        replaceAll: attempt(() => 'abab'.replaceAll('a', 'xyz')),
        stringify: attempt(() => JSON.stringify({ a: 1 })),
        spread: attempt(() => [...[1, 2]]),
      };
    `,
      { memoryLimit: 1024 * 1024 },
    );
    expect(result.error).toBeUndefined();
    expect(result.value).toEqual({
      outcome: 'caught',
      push: 'refused',
      repeat: 'refused',
      concat: 'refused',
      join: 'refused',
      replaceAll: 'refused',
      stringify: 'refused',
      spread: 'refused',
    });
  });

  it('fails a run whose held-back charges pass the limit at its end', async () => {
    // 300 elements (2,400 bytes) stay below the batch the realm charges at once
    const code = `const list = []; for (let i = 0; i < 300; i++) list.push(i); return list.length;`;
    const measured = await run(code, { memoryLimit: 1024 * 1024 });
    const used = measured.stats.memoryUsage ?? 0;
    expect(used).toBeGreaterThanOrEqual(2400);
    const fits = await run(code, { memoryLimit: used });
    expect(fits.value).toBe(300);
    const over = await run(code, { memoryLimit: used - 100 });
    expect(over.success).toBe(false);
    expect(over.error?.code).toBe('MEMORY_LIMIT_EXCEEDED');
    expect(over.error?.message).toMatch(/^Memory limit exceeded/);
  });

  it('refuses a wide object whose text does not fit', async () => {
    const result = await run(
      `
      const row = 'y'.repeat(1000);
      const wide = {};
      for (let i = 0; i < 600; i++) wide['key' + i] = row;
      return JSON.stringify(wide, null, 2).length;
    `,
      { memoryLimit: 1024 * 1024 },
    );
    expect(result.success).toBe(false);
    expect(result.error?.message).toMatch(/^Memory limit exceeded/);
  });

  it('stops at the deadline while it writes', async () => {
    const started = Date.now();
    const result = await run(
      `
      const holes = [];
      holes.length = 10000000;
      return JSON.stringify(holes).length;
    `,
      { memoryLimit: 0, timeout: 100 },
    );
    expect(result.success).toBe(false);
    expect(result.error?.message).toMatch(/timed out/);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('writes up to the text limit when there is no memory limit', async () => {
    const result = await run(
      `
      const holes = [];
      holes.length = 10000000;
      return JSON.stringify(holes).length;
    `,
      { memoryLimit: 0, timeout: 20000 },
    );
    expect(result.success).toBe(false);
    expect(result.error?.message).toBe('JSON.stringify would produce more than 32MB of text');
  }, 30000);
  it.each([
    ['the default bridge', {}],
    ['the string bridge', { toolBridge: { mode: 'string' as const } }],
  ])('passes tool arguments with %s without charging their text', async (_bridge, bridge) => {
    let received = 0;
    const result = await run(
      `const big = 'x'.repeat(100000).repeat(3); const r = await callTool('echo', { big }); return r.length;`,
      {
        ...bridge,
        memoryLimit: 1024 * 1024,
        toolHandler: async (_name: string, args: Record<string, unknown>) => {
          received = String(args['big']).length;
          return { length: received };
        },
      },
    );
    expect(result.error).toBeUndefined();
    expect(received).toBe(300000);
  });
  it('counts the text written before a member throws', async () => {
    const result = await run(
      `const o = { a: 'x'.repeat(2000), get b() { throw new Error('from the getter'); } };
       let message = '';
       try { JSON.stringify(o); } catch (e) { message = e.message; }
       return message;`,
      { validate: false, memoryLimit: 1024 * 1024 },
    );
    expect(result.value).toBe('from the getter');
    // The repeat and the text written before the throw
    expect(result.stats.memoryUsage).toBeGreaterThanOrEqual(2000 * 2 + 2007 * 2);
  });
});
