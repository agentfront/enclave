/**
 * Text methods whose result can be larger than their input, in the double VM and the single VM: results as before, and what they make counted toward memoryLimit.
 */

import { Enclave } from '../enclave';
import type { CreateEnclaveOptions } from '../types';

const MODES: Array<[string, boolean]> = [
  ['double VM', true],
  ['single VM', false],
];

describe.each(MODES)('text methods and memoryLimit (%s)', (_mode, doubleVm) => {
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

  /** memoryUsage of a run that makes the input alone, and of one that also calls the method */
  async function usage(input: string, call: string, memoryLimit = 8 * 1024 * 1024) {
    const base = await run(`const s = ${input}; return s.length;`, { memoryLimit });
    const used = await run(`const s = ${input}; const r = ${call}; return r.length;`, { memoryLimit });
    expect(base.error).toBeUndefined();
    expect(used.error).toBeUndefined();
    return { added: (used.stats.memoryUsage ?? 0) - (base.stats.memoryUsage ?? 0), length: used.value as number };
  }

  async function refused(code: string) {
    const result = await run(code, { memoryLimit: 1024 * 1024 });
    expect(result.success).toBe(false);
    expect(result.error?.message).toMatch(/^Memory limit exceeded|would exceed memory limit/);
    return result;
  }

  describe('text appended with +=', () => {
    const TARGETS: Array<[string, string]> = [
      ['a variable', 's'],
      ['a property', 'o.s'],
      ['a property further down', 'o.inner.s'],
      ['a property of what a call returns', 'pick().s'],
      ['an element under a computed key', 'list[i + 1]'],
      ['a property under a template literal', 'o[`s`]'],
    ];
    const setup = `let s = 'ab'; const o = { s, inner: { s } }; const list = [s, s]; const i = 0; const pick = () => o;`;

    it.each(TARGETS)('gives the text the operator gives when the target is %s', async (_what, target) => {
      const result = await run(`${setup} const r = (${target} += 'c' + 1); return [r, ${target}];`);
      expect(result.error).toBeUndefined();
      expect(result.value).toEqual(['abc1', 'abc1']);
    });

    it('evaluates the object and the key once, before the value, also when the value waits', async () => {
      const result = await run(
        `const log = []; const at = (name, value) => { log.push(name); return value; };
         const o = { s: 'a' };
         at('object', o)[at('key', 's')] += at('value', 'b');
         at('object', o)[at('key', 's')] += await callTool('text', {});
         return [o.s, log];`,
        { toolHandler: async () => 'c' },
      );
      expect(result.error).toBeUndefined();
      expect(result.value).toEqual(['abc', ['object', 'key', 'value', 'object', 'key']]);
    });
  });

  describe('split', () => {
    it('returns the same pieces as before', async () => {
      const result = await run(`
        return ['a,b,,c'.split(','), 'abc'.split(''), 'a,b,c'.split(',', 2), 'abc'.split(), ''.split(','), 'a,b'.split(',', 0), 'a,b'.split(',', -1)];
      `);
      expect(result.error).toBeUndefined();
      expect(result.value).toEqual([
        'a,b,,c'.split(','),
        'abc'.split(''),
        'a,b,c'.split(',', 2),
        ['abc'],
        ''.split(','),
        'a,b'.split(',', 0),
        'a,b'.split(',', -1),
      ]);
    });

    it('counts the elements it makes toward memoryLimit', async () => {
      const { added, length } = await usage(`'ab'.repeat(50000)`, `s.split('')`);
      expect(length).toBe(100000);
      expect(added).toBeGreaterThanOrEqual(100000 * 8);
    });

    it('refuses an array larger than the memory limit holds', async () => {
      await refused(`const s = 'xy'.repeat(100000); return s.split('').length;`);
    });

    it('keeps a limit the script gives', async () => {
      const result = await run(`const s = 'xy'.repeat(100000); return s.split('', 5);`, { memoryLimit: 1024 * 1024 });
      expect(result.value).toEqual(['x', 'y', 'x', 'y', 'x']);
    });
  });
  describe('replace and replaceAll', () => {
    it('return the same text as before', async () => {
      const result = await run(`
        const t = 'a-b-c';
        return [t.replace('-', '+'), t.replaceAll('-', '[$&]'), t.replace('b', '$$'), t.replaceAll('-', (m) => m + m), t.replace('x', 'y'), t.replaceAll('', '.')];
      `);
      expect(result.error).toBeUndefined();
      const t = 'a-b-c';
      expect(result.value).toEqual([
        t.replace('-', '+'),
        t.replaceAll('-', '[$&]'),
        t.replace('b', '$$'),
        t.replaceAll('-', (m) => m + m),
        t.replace('x', 'y'),
        t.replaceAll('', '.'),
      ]);
    });

    it('count the text a replacement adds toward memoryLimit', async () => {
      const { added, length } = await usage(`'ab'.repeat(50000)`, `s.replaceAll('a', 'xyz')`);
      expect(length).toBe(200000);
      expect(added).toBeGreaterThanOrEqual(100000 * 2);
    });

    it('refuse a replacement whose text would be larger than the memory limit', async () => {
      await refused(`const s = 'x'.repeat(100000); return s.replace(s, '$&'.repeat(200)).length;`);
    });

    it('count a small addition at the end of the run', async () => {
      // 200 chars added: below the amount the realm charges right away
      const { added, length } = await usage(`'ab'.repeat(100)`, `s.replaceAll('a', 'xyz')`);
      expect(length).toBe(400);
      expect(added).toBeGreaterThanOrEqual(400);
    });

    it('write a replacement as long as its match within the limit', async () => {
      const result = await run(
        `const s = 'x'.repeat(100000).repeat(4); return [s.replace(s, (m) => m).length, s.replace(s, '$&').length];`,
        { memoryLimit: 1024 * 1024 },
      );
      expect(result.error).toBeUndefined();
      expect(result.value).toEqual([400000, 400000]);
    });

    it('measure a search object by its text before the replacement is made', async () => {
      const result = await refused(
        `const s = 'x'.repeat(100000); return s.replace({ toString: () => s }, '$&'.repeat(200)).length;`,
      );
      // Refused at the check, not after a 20,000,000-char result was made and charged
      expect(result.stats.memoryUsage).toBeLessThan(4 * 1024 * 1024);
    });

    it('refuse replacement results that add up past the memory limit', async () => {
      await refused(`const big = 'y'.repeat(10000); return 'x'.repeat(1000).replaceAll('x', () => big).length;`);
    });
  });
  describe('encodeURI and encodeURIComponent', () => {
    it('return the same text as before', async () => {
      const sample = "caf\u00e9 \u4e2d \ud83d\ude00 ;/?:@&=+$,# -_.!~*'()";
      const result = await run(`
        const t = ${JSON.stringify(sample)};
        return [encodeURI(t), encodeURIComponent(t), decodeURIComponent(encodeURIComponent(t)) === t];
      `);
      expect(result.error).toBeUndefined();
      expect(result.value).toEqual([encodeURI(sample), encodeURIComponent(sample), true]);
    });

    it('count the chars they add toward memoryLimit', async () => {
      const { added, length } = await usage(`'\u4e2d'.repeat(50000)`, `encodeURIComponent(s)`);
      expect(length).toBe(450000);
      expect(added).toBeGreaterThanOrEqual(400000 * 2);
    });

    it('refuse text larger than the memory limit', async () => {
      await refused(`return encodeURI('\u4e2d'.repeat(100000)).length;`);
    });

    it('answer a surrogate without its pair with URIError, also on a long text', async () => {
      const result = await run(`return encodeURIComponent('\ud800'.repeat(100000)).length;`, {
        memoryLimit: 1024 * 1024,
      });
      expect(result.success).toBe(false);
      expect(result.error?.name).toBe('URIError');
      expect(result.error?.message).toBe('URI malformed');
    });
  });
  describe('concat, normalize and the case conversions', () => {
    it('return the same text as before', async () => {
      const result = await run(`
        const t = 'Stra\u00dfe \ufb01 caf\u0065\u0301';
        return ['a'.concat('b', 1, null, [2, 3]), t.normalize(), t.normalize('NFKD'), t.toUpperCase(), t.toLowerCase(), t.toLocaleUpperCase('en-US')];
      `);
      expect(result.error).toBeUndefined();
      const t = 'Stra\u00dfe \ufb01 caf\u0065\u0301';
      expect(result.value).toEqual([
        'a'.concat('b', '1', 'null', '2,3'),
        t.normalize(),
        t.normalize('NFKD'),
        t.toUpperCase(),
        t.toLowerCase(),
        t.toLocaleUpperCase('en-US'),
      ]);
    });

    it('concat counts the text it adds toward memoryLimit', async () => {
      const { added, length } = await usage(`'ab'.repeat(50000)`, `''.concat(s, s, s)`);
      expect(length).toBe(300000);
      expect(added).toBeGreaterThanOrEqual(300000 * 2);
    });

    it('concat refuses text larger than the memory limit', async () => {
      await refused(
        `const s = 'x'.repeat(100000); const parts = []; for (let i = 0; i < 20; i++) parts.push(s); return ''.concat(...parts).length;`,
      );
    });

    it('normalize and toUpperCase count the chars they add toward memoryLimit', async () => {
      const normalized = await usage(`'\ufdfa'.repeat(10000)`, `s.normalize('NFKD')`);
      expect(normalized.length).toBe(180000);
      expect(normalized.added).toBeGreaterThanOrEqual(170000 * 2);
      const upper = await usage(`'\u00df'.repeat(50000)`, `s.toUpperCase()`);
      expect(upper.length).toBe(100000);
      expect(upper.added).toBeGreaterThanOrEqual(50000 * 2);
    });

    it('normalize refuses a result past the memory limit', async () => {
      await refused(`return '\ufdfa'.repeat(40000).normalize('NFKD').length;`);
    });
  });
  describe('the HTML methods', () => {
    it.each([
      ['anchor', 1],
      ['big', 0],
      ['blink', 0],
      ['bold', 0],
      ['fixed', 0],
      ['fontcolor', 1],
      ['fontsize', 1],
      ['italics', 0],
      ['link', 1],
      ['small', 0],
      ['strike', 0],
      ['sub', 0],
      ['sup', 0],
    ])('%s returns the text of the language and answers for its name and its parameters', async (name, parameters) => {
      const result = await run(`
        const asked = [];
        const value = { toString: () => { asked.push('value'); return 'a "b" & c'; } };
        const method = 'x'.${name};
        return ['<x>'.${name}(value), ''.${name}(), method.name, method.length, asked.length];
      `);
      expect(result.error).toBeUndefined();
      const text = (receiver: string, ...given: unknown[]) =>
        (receiver as unknown as Record<string, (...args: unknown[]) => string>)[name](...given);
      expect(result.value).toEqual([text('<x>', 'a "b" & c'), text(''), name, parameters, parameters]);
    });
  });
});
