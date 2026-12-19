import { test, expect, type Page } from '@playwright/test';
import { loadHarness, runInEnclave, runWithToolHandler, type RunOptions } from './helpers';

const LEVELS = ['STRICT', 'SECURE', 'STANDARD', 'PERMISSIVE'];

// Member names handed to the script at run time, as a tool result
const NAMES_TOOL = `return { p: 'prototype', c: 'constructor' };`;

const DATA = { data: { label: 'value', inner: { list: [1, { leaf: true }] }, list: [{ label: 'a' }, { label: 'b' }] } };

function runWithNames(page: Page, code: string, opts: RunOptions & { memoryLimit?: number } = {}) {
  return runWithToolHandler(page, code, NAMES_TOOL, { timeout: 5000, globals: DATA, ...opts } as RunOptions);
}

function runUnchecked(page: Page, code: string, opts: RunOptions = {}) {
  return runInEnclave(page, code, { validate: false, transform: false, timeout: 5000, globals: DATA, ...opts });
}

// A value of the frame that no proxy stands for has a prototype; a wrapped one reports none
const IS_PLAIN = `const isPlain = (value) => value !== null && (typeof value === 'object' || typeof value === 'function') && Object.getPrototypeOf(value) !== null;`;

test.describe('values the sandbox hands to the script', () => {
  test.beforeEach(async ({ page }) => {
    await loadHarness(page);
  });

  test('ordinary use of the built-ins and custom globals still works', async ({ page }) => {
    const result = await runWithNames(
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

  for (const securityLevel of LEVELS) {
    test.describe(`at ${securityLevel}`, () => {
      test('a member name that arrives at run time reads no prototype of a built-in', async ({ page }) => {
        const result = await runWithNames(
          page,
          `const names = await callTool('names', {});
           const read = (get) => {
             try {
               const member = get()[names.p];
               const made = member === undefined || member === null ? undefined : member[names.c];
               return made === undefined ? 'none' : typeof made;
             } catch (e) {
               return 'refused';
             }
           };
           return [read(() => Array), read(() => String), read(() => Number), read(() => Date), read(() => parallel)];`,
          { securityLevel },
        );
        expect(result.error).toBeUndefined();
        for (const outcome of result.value as string[]) {
          expect(['none', 'refused']).toContain(outcome);
        }
      });

      test('the names of a built-in leave out prototype', async ({ page }) => {
        const result = await runWithNames(
          page,
          'return [Object.getOwnPropertyNames(Array), Object.getOwnPropertyNames(Date)];',
          {
            securityLevel,
          },
        );
        expect(result.error).toBeUndefined();
        const [arrayNames, dateNames] = result.value as string[][];
        expect(arrayNames).toContain('isArray');
        expect(arrayNames).not.toContain('prototype');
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
        test(`an assignment to ${label} is refused`, async ({ page }) => {
          const result = await runWithNames(
            page,
            `let outcome;
             try { ${statement} outcome = 'changed'; } catch (e) { outcome = 'refused'; }
             return [outcome, Math.max(1, 2), Object.keys({ a: 1 }).length, Array.isArray(1), data.label, data.list[0].label];`,
            { securityLevel },
          );
          expect(result.error).toBeUndefined();
          expect(result.value).toEqual(['refused', 2, 1, false, 'value', 'a']);
        });
      }

      test('the memory limit still counts fill after the script assigned Math.max and Math.min', async ({ page }) => {
        const result = await runWithNames(
          page,
          `try { Math.max = () => 0; } catch (e) {}
           try { Math.min = () => 0; } catch (e) {}
           const items = Array.from({ length: 1000 });
           items.fill(0);
           return items.length;`,
          { securityLevel, memoryLimit: 4000 },
        );
        expect(result.success).toBe(false);
        expect(result.error?.message).toContain('memory limit');
      });

      test('Math.valueOf() returns the Math the script holds', async ({ page }) => {
        const result = await runWithNames(
          page,
          `const math = Math.valueOf();
           let outcome;
           try { math.max = () => 0; outcome = 'changed'; } catch (e) { outcome = 'refused'; }
           return [math === Math, outcome, Math.max(3, 4)];`,
          { securityLevel },
        );
        expect(result.error).toBeUndefined();
        expect(result.value).toEqual([true, 'refused', 4]);
      });

      test('the built-in constructors a literal leads to are frozen', async ({ page }) => {
        const result = await runWithNames(
          page,
          `const names = await callTool('names', {});
           const ArrayType = [][names.c];
           const ObjectType = ({})[names.c];
           const change = (apply) => { try { apply(); return 'changed'; } catch (e) { return 'refused'; } };
           return [
             change(() => { ArrayType.isArray = () => true; }),
             change(() => { ObjectType.keys = () => []; }),
             Array.isArray(1),
           ];`,
          { securityLevel },
        );
        expect(result.error).toBeUndefined();
        expect(result.value).toEqual(['refused', 'refused', false]);
      });

      test('every member read off a built-in or a custom global is a wrapped value', async ({ page }) => {
        const result = await runUnchecked(
          page,
          `async function __ag_main() {
            ${IS_PLAIN}
            const holders = { Math, JSON, Array, Object, String, Number, Date, Boolean, Error, Promise, callTool, parallel, data };
            const plain = [];
            for (const name of Object.keys(holders)) {
              const holder = holders[name];
              const keys = Object.getOwnPropertyNames(holder).concat(['prototype', 'constructor', 'valueOf', 'call', 'bind']);
              for (const key of keys) {
                let value;
                try { value = holder[key]; } catch (e) { continue; }
                if (isPlain(value)) plain.push(name + '.' + key);
              }
            }
            return plain.slice(0, 10);
          }`,
          { securityLevel },
        );
        expect(result.error).toBeUndefined();
        expect(result.value).toEqual([]);
      });

      test('a property descriptor describes the wrapped value', async ({ page }) => {
        const result = await runUnchecked(
          page,
          `async function __ag_main() {
            ${IS_PLAIN}
            if (typeof Reflect === 'undefined') return 'no Reflect';
            const plain = [];
            for (const [name, holder] of [['Math', Math], ['Array', Array], ['Promise', Promise], ['data', data]]) {
              for (const key of Reflect.ownKeys(holder)) {
                const descriptor = Reflect.getOwnPropertyDescriptor(holder, key);
                if (isPlain(descriptor.value) || isPlain(descriptor.get)) plain.push(name + '.' + String(key));
              }
            }
            return plain.slice(0, 10);
          }`,
          { securityLevel },
        );
        expect(result.error).toBeUndefined();
        // STRICT has no Reflect in the frame
        expect(result.value).toEqual(securityLevel === 'STRICT' ? 'no Reflect' : []);
      });

      test('the Object helpers copy wrapped values', async ({ page }) => {
        const result = await runUnchecked(
          page,
          `async function __ag_main() {
            ${IS_PLAIN}
            const copies = [Object.values(Math), Object.values({ ...data }), Object.values(Object.assign({}, data.inner)),
              Object.entries(data).map((entry) => entry[1])];
            return copies.map((values) => values.filter(isPlain).length);
          }`,
          { securityLevel },
        );
        expect(result.error).toBeUndefined();
        expect(result.value).toEqual([0, 0, 0, 0]);
      });
    });
  }

  test('a function that compiles code is not handed out where constructor can be read', async ({ page }) => {
    const result = await runUnchecked(
      page,
      `async function __ag_main() {
        const attempt = (make) => { try { return typeof make()('return 1'); } catch (e) { return e.message; } };
        return [attempt(() => callTool.constructor), attempt(() => Math.max.constructor), attempt(() => Promise.constructor)];
      }`,
      { securityLevel: 'PERMISSIVE' },
    );
    expect(result.error).toBeUndefined();
    expect(result.value).toEqual(Array(3).fill('Code cannot be compiled from a string in this sandbox'));
  });
});
