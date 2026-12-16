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

  // The run's first refusal, caught: a text of 1.2 MB that is too long for the limit
  const FIRST_REFUSAL = `
    const part = 'x'.repeat(50000);
    const wide = [];
    for (let i = 0; i < 12; i++) wide.push(part);
    let caught = 0;
    try {
      JSON.stringify(wide);
    } catch (e) {
      caught++;
    }
  `;
  // Less than one batch of 4,096 bytes: at most 511 elements of 8 bytes
  const ONE_BATCH = 511;

  it('returns a small value made after the refusal the script caught', async () => {
    const result = await run(
      `
      const part = 'x'.repeat(50000);
      const wide = [];
      for (let i = 0; i < 12; i++) wide.push(part);
      try {
        JSON.stringify(wide);
        return ['written'];
      } catch (e) {
        return ['blocked', e.code];
      }
    `,
      { memoryLimit: 1024 * 1024 },
    );
    expect(result.error).toBeUndefined();
    expect(result.value).toEqual(['blocked', 'MEMORY_LIMIT_EXCEEDED']);
  });

  it.each([
    ['push', 'list.push(i)'],
    ['unshift', 'list.unshift(i)'],
    ['splice', 'list.splice(0, 0, i)'],
    ['an index write', 'list[list.length] = i'],
    ['a length write', 'list.length = list.length + 1'],
  ])('lets a loop that catches each refusal add at most one batch to an array through %s', async (_how, add) => {
    const result = await run(
      `
      const list = [0];
      ${FIRST_REFUSAL}
      for (let i = 0; i < 2000; i++) {
        try {
          ${add};
        } catch (e) {
          caught++;
        }
      }
      return { grew: list.length - 1, caught };
    `,
      { memoryLimit: 1024 * 1024 },
    );
    expect(result.error).toBeUndefined();
    const { grew, caught } = result.value as { grew: number; caught: number };
    expect(grew).toBeGreaterThan(0);
    expect(grew).toBeLessThanOrEqual(ONE_BATCH);
    expect(caught).toBe(1 + 2000 - grew);
  });

  it('lets that loop add at most one batch over several arrays made before the refusal', async () => {
    const result = await run(
      `
      const lists = [[0], [0], [0], [0]];
      ${FIRST_REFUSAL}
      for (let i = 0; i < 2000; i++) {
        try {
          lists[i % 4].push(i);
        } catch (e) {
          caught++;
        }
      }
      return lists.reduce((total, list) => total + list.length - 1, 0);
    `,
      { memoryLimit: 1024 * 1024 },
    );
    expect(result.error).toBeUndefined();
    expect(result.value).toBeGreaterThan(0);
    expect(result.value).toBeLessThanOrEqual(ONE_BATCH);
  });

  it('lets a loop that catches each refusal keep less than one batch of text', async () => {
    const result = await run(
      `
      let text = 'ab';
      ${FIRST_REFUSAL}
      for (let i = 0; i < 2000; i++) {
        try {
          text = text.concat('cd') + '';
        } catch (e) {
          caught++;
        }
      }
      return text.length - 2;
    `,
      { memoryLimit: 1024 * 1024 },
    );
    expect(result.error).toBeUndefined();
    expect(result.value).toBeLessThan(2048);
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

  it('stops at the deadline while it measures long texts of surrogate pairs', async () => {
    const started = Date.now();
    // After an await only the realm's own checks hold the deadline
    const result = await run(
      `
      const text = '\\ud83d\\ude00'.repeat(Number('8000000')) + '"';
      await 0;
      let total = 0;
      for (let i = 0; i < 20; i++) total += JSON.stringify(text).length;
      return total;
    `,
      { memoryLimit: 0, timeout: 100 },
    );
    expect(result.success).toBe(false);
    expect(result.error?.message).toMatch(/timed out/);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  describe('a result read by the host', () => {
    // Getters are written by scripts that run without validation and transformation
    const RUNTIME_ONLY = { memoryLimit: 1024 * 1024, validate: false, transform: false };
    const wrap = (body: string) => `async function __ag_main() { ${body} }`;
    const WIDE = `const part = 'x'.repeat(50000); const wide = []; for (let i = 0; i < 12; i++) wide.push(part);`;

    it('is returned when its getters stay within the limit', async () => {
      const result = await run(wrap(`return { get made() { return [1, 2, 3]; } };`), RUNTIME_ONLY);
      expect(result.error).toBeUndefined();
      expect(result.value).toEqual({ made: [1, 2, 3] });
    });

    it('fails the run where a getter catches a refusal', async () => {
      const result = await run(
        wrap(
          `${WIDE} return { get made() { try { return JSON.stringify(wide); } catch (e) { return ['blocked', e.code]; } } };`,
        ),
        RUNTIME_ONLY,
      );
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('MEMORY_LIMIT_EXCEEDED');
    });

    it('fails the run where a getter does not catch a refusal', async () => {
      const result = await run(
        wrap(`${WIDE} return { ok: 1, get made() { return JSON.stringify(wide).length; } };`),
        RUNTIME_ONLY,
      );
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('MEMORY_LIMIT_EXCEEDED');
    });

    it('charges what its getters hold back', async () => {
      const code = wrap(
        `const kept = []; return { get made() { for (let i = 0; i < 300; i++) kept.push(i); return 'made'; } };`,
      );
      const measured = await run(code, RUNTIME_ONLY);
      expect(measured.value).toEqual({ made: 'made' });
      const used = measured.stats.memoryUsage ?? 0;
      expect(used).toBeGreaterThanOrEqual(2400);
      const over = await run(code, { ...RUNTIME_ONLY, memoryLimit: used - 100 });
      expect(over.success).toBe(false);
      expect(over.error?.code).toBe('MEMORY_LIMIT_EXCEEDED');
    });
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
