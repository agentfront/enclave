import { test, expect, type Page } from '@playwright/test';
import { loadHarness, runInEnclave, type RunOptions } from './helpers';

const LEVELS = ['STRICT', 'SECURE', 'STANDARD', 'PERMISSIVE'];

const DATA = { data: { label: 'value', inner: { list: [1, { leaf: true }] }, list: [{ label: 'a' }, { label: 'b' }] } };

function run(page: Page, code: string, opts: RunOptions = {}) {
  return runInEnclave(page, code, { timeout: 5000, globals: DATA, ...opts });
}

test.describe('built-ins and custom globals in the script', () => {
  test.beforeEach(async ({ page }) => {
    await loadHarness(page);
  });

  test('ordinary use of the built-ins and custom globals works', async ({ page }) => {
    const result = await run(
      page,
      `const labels = [];
       for (const item of data.list) labels.push(item.label);
       let caught = '';
       try { throw new Error('boom'); } catch (e) { caught = e.message + ' ' + (e instanceof Error); }
       return {
         labels,
         mapped: data.list.map((item) => item.label).join(''),
         copy: [...data.inner.list].length,
         keys: Object.keys(data),
         json: JSON.stringify(data.inner),
         isArray: Array.isArray(data.list),
         from: Array.from({ length: 3 }, (_, i) => i),
         max: Math.max(1, 5, 3),
         text: String.fromCharCode(104, 105),
         parsed: Number.parseInt('42', 10),
         year: new Date(0).getUTCFullYear(),
         now: typeof Date.now(),
         caught,
       };`,
      { securityLevel: 'SECURE' },
    );
    expect(result.error).toBeUndefined();
    expect(result.value).toEqual({
      labels: ['a', 'b'],
      mapped: 'ab',
      copy: 2,
      keys: ['label', 'inner', 'list'],
      json: '{"list":[1,{"leaf":true}]}',
      isArray: true,
      from: [0, 1, 2],
      max: 5,
      text: 'hi',
      parsed: 42,
      year: 1970,
      now: 'number',
      caught: 'boom true',
    });
  });

  test('a custom global key named __proto__ stays a plain key', async ({ page }) => {
    const result = await page.evaluate(async (code) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const EB = (window as any).EnclaveBrowser;
      const globals = { data: JSON.parse('{"__proto__":{"items":[1,2]},"label":"x"}') };
      const enclave = new EB.BrowserEnclave({ timeout: 5000, securityLevel: 'SECURE', globals });
      try {
        return await enclave.run(code);
      } finally {
        enclave.dispose();
      }
    }, 'return [typeof data.items, data.label];');
    expect(result.error).toBeUndefined();
    expect(result.value).toEqual(['undefined', 'x']);
  });

  for (const securityLevel of LEVELS) {
    test.describe(`at ${securityLevel}`, () => {
      test('Object.getOwnPropertyNames(Array) lists the static members of Array', async ({ page }) => {
        const result = await run(
          page,
          'return [Object.getOwnPropertyNames(Array), Object.getOwnPropertyNames(Date)];',
          {
            securityLevel,
          },
        );
        expect(result.error).toBeUndefined();
        const [arrayNames, dateNames] = result.value as string[][];
        expect(arrayNames).toEqual(expect.arrayContaining(['isArray', 'from', 'of', 'length', 'name']));
        expect(arrayNames).not.toContain('prototype');
        expect(dateNames).toEqual(expect.arrayContaining(['now', 'parse', 'UTC']));
        expect(dateNames).not.toContain('prototype');
      });

      const assignments: Array<[string, string]> = [
        ['Math.max', 'Math.max = () => 0;'],
        ['Object.keys', 'Object.keys = () => [];'],
        ['Array.isArray', 'Array.isArray = () => true;'],
        ['a member of a custom global', "data.label = 'changed';"],
        ['an element of a custom global', 'data.list[0] = 1;'],
      ];
      for (const [label, statement] of assignments) {
        test(`assigning to ${label} throws and leaves it as it was`, async ({ page }) => {
          const result = await run(
            page,
            `let outcome;
             try { ${statement} outcome = 'changed'; } catch (e) { outcome = 'threw'; }
             return [outcome, Math.max(1, 2), Object.keys({ a: 1 }).length, Array.isArray(1), data.label, data.list[0].label];`,
            { securityLevel },
          );
          expect(result.error).toBeUndefined();
          expect(result.value).toEqual(['threw', 2, 1, false, 'value', 'a']);
        });
      }

      const changingCalls: Array<[string, string]> = [
        ['push on a custom global array', 'data.list.push({ label: "c" });'],
        ['sort on a custom global array', 'data.list.sort();'],
        ['push on a nested array', 'data.inner.list.push(3);'],
        ['setting a member of an element in a forEach callback', 'data.list.forEach((item) => { item.extra = 1; });'],
      ];
      for (const [label, statement] of changingCalls) {
        test(`${label} throws, and the global reads as before`, async ({ page }) => {
          const result = await run(
            page,
            `let outcome;
             try { ${statement} outcome = 'changed'; } catch (e) { outcome = 'threw'; }
             return [outcome, data.list.length, data.list.map((item) => item.label).join(''), data.inner.list.length,
               JSON.stringify(data.list[0])];`,
            { securityLevel },
          );
          expect(result.error).toBeUndefined();
          expect(result.value).toEqual(['threw', 2, 'ab', 2, '{"label":"a"}']);
        });
      }

      test('a member read twice is the same function, and each array method acts on its own array', async ({
        page,
      }) => {
        const result = await run(
          page,
          `const first = data.list.map;
           const second = data.inner.list.map;
           return {
             max: Math.max === Math.max,
             keys: Object.keys === Object.keys,
             map: data.list.map === data.list.map,
             distinct: first !== second,
             labels: first((item) => item.label),
             inner: second((item) => typeof item),
           };`,
          { securityLevel },
        );
        expect(result.error).toBeUndefined();
        expect(result.value).toEqual({
          max: true,
          keys: true,
          map: true,
          distinct: true,
          labels: ['a', 'b'],
          inner: ['number', 'object'],
        });
      });

      test('Object.values, entries, assign and spread give the same values as reading the members', async ({
        page,
      }) => {
        const result = await run(
          page,
          `const copy = { ...data };
           return [
             Object.values(data)[1] === data.inner,
             Object.entries(data)[2][1] === data.list,
             Object.assign({}, data).inner === data.inner,
             copy.list === data.list,
           ];`,
          { securityLevel },
        );
        expect(result.error).toBeUndefined();
        expect(result.value).toEqual([true, true, true, true]);
      });

      test('a property descriptor describes the value a read returns', async ({ page }) => {
        const result = await runInEnclave(
          page,
          `async function __ag_main() {
            if (typeof Reflect === 'undefined') return 'no Reflect';
            const same = [];
            for (const [holder, key] of [[Math, 'max'], [Array, 'isArray'], [data, 'inner'], [data.list, '0']]) {
              same.push(Reflect.getOwnPropertyDescriptor(holder, key).value === holder[key]);
            }
            const length = Reflect.getOwnPropertyDescriptor(data.list, 'length');
            return { same, length: length.value };
          }`,
          { validate: false, transform: false, timeout: 5000, globals: DATA, securityLevel },
        );
        expect(result.error).toBeUndefined();
        // STRICT has no Reflect in the frame
        expect(result.value).toEqual(
          securityLevel === 'STRICT' ? 'no Reflect' : { same: [true, true, true, true], length: 2 },
        );
      });
    });
  }
});
