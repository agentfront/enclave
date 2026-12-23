/**
 * What the interpreter counts toward `memoryLimit`: a char of a text is 2 bytes, a slot of an
 * array 8, a member of an object 16.
 */
import * as acorn from 'acorn';
import type * as ESTree from 'estree';
import { Enclave } from '../enclave';
import { InterpreterAdapter } from '../adapters/interpreter-adapter';
import { Interpreter } from '../interpreter/interpreter';
import { createSafeGlobals } from '../interpreter/safe-globals';
import { PortableEnclave } from '../portable-enclave';

const CHAR = 2;
const SLOT = 8;
const MEMBER = 16;

const SETUP = `
  const record = { a: 1, b: 2, c: 3, d: 4 };
  const list = [1, 2, 3, 4, 5];
  const key = 'k'.repeat(500);
  const target = { a: 0 };
  const array = [1];`;

/** The bytes charged while `statements` run, and what they return. */
async function charged(statements: string): Promise<{ bytes: number; value: unknown }> {
  let total = 0;
  let before = 0;
  const charge = (bytes: number): void => {
    total += bytes;
  };
  const safe = createSafeGlobals({ charge, call: () => undefined });
  const program = acorn.parse(
    `async function __ag_main() { ${SETUP}\n const run = async () => { ${statements} };\n start();\n return await run(); }`,
    { ecmaVersion: 'latest', sourceType: 'script' },
  ) as unknown as ESTree.Program;
  const interpreter = new Interpreter({
    globals: { ...safe.globals, start: () => void (before = total) },
    constructors: safe.constructors,
    instanceChecks: safe.instanceChecks,
    maxSteps: 100_000,
    maxCallDepth: 64,
    charge,
  });
  const value = await interpreter.run(program);
  return { bytes: total - before, value };
}

describe('the memory accounting of the interpreter', () => {
  it.each<[string, string, number, unknown]>([
    ['a member an assignment changes', `target.a = 1; target.a += 1; return target.a;`, 0, 2],
    ['a slot of an array', `array[1] = 2; array[0] = 1; return array.length;`, SLOT, 2],
    ['an array literal', `return [1, , ...list].length;`, 7 * SLOT, 7],
    ['an object literal', `return { ...record, a: 5, e: 6 }.a;`, 6 * MEMBER, 5],
    ['the result of map', `return list.map((item) => item + 1).length;`, 5 * SLOT, 5],
    ['the result of filter', `return list.filter((item) => item > 3).length;`, 2 * SLOT, 2],
    ['the result of flatMap', `return list.flatMap((item) => (item > 3 ? list : item)).length;`, 13 * SLOT, 13],
    ['a template literal', 'return `${key}, ${list}`.length;', 511 * CHAR, 511],
    ['a sum of texts', `return (1 + 2 + key + list + 4).length;`, 511 * CHAR, 511],
    ['nothing for a callback', `let sum = 0; list.forEach((item) => { sum += item; }); return sum;`, 0, 15],
    ['nothing for a function called where it is written', `return ((a, b = 1) => a + b)(list.length);`, 0, 6],
    [
      'nothing for a function such a function returns to a call',
      `return ((a) => { const b = a * 2; return (c) => b + c; })(1)(2) + ((a) => (b) => a + b)(1)(2);`,
      0,
      7,
    ],
  ])('should count %s', async (_what, statements, bytes, value) => {
    expect(await charged(statements)).toEqual({ bytes, value });
  });

  it.each([
    [
      'InterpreterAdapter',
      (memoryLimit: number) => new Enclave({ sandboxAdapter: new InterpreterAdapter(), memoryLimit }),
    ],
    ['PortableEnclave', (memoryLimit: number) => new PortableEnclave({ memoryLimit })],
  ])('should run callbacks, helpers and recursion within a small memoryLimit (%s)', async (_name, create) => {
    const enclave = create(64 * 1024);
    try {
      const result = await enclave.run(`
        const square = (n) => n * n;
        const fib = (n) => (n < 2 ? n : fib(n - 1) + fib(n - 2));
        const handlers = { double: (n) => n * 2, half: (n) => n / 2 };
        let sum = 0;
        for (let i = 0; i < 200; i++) { sum += [1, 2, 3].map((n) => square(n) + i).reduce((a, b) => a + b, 0); }
        return [sum, fib(12), handlers.half(handlers.double(21))];`);

      expect(result.error).toBeUndefined();
      expect(result.value).toEqual([62500, 144, 21]);
    } finally {
      enclave.dispose();
    }
  });

  it.each([
    ['InterpreterAdapter', () => new Enclave({ sandboxAdapter: new InterpreterAdapter() })],
    ['PortableEnclave', () => new PortableEnclave()],
  ])(
    'should run a loop that makes a helper in each of 10,000 passes with the default options (%s)',
    async (_name, create) => {
      const enclave = create();
      try {
        const result = await enclave.run(`
        let total = 0;
        for (let i = 0; i < 10000; i++) { const twice = (x) => x * 2 + i; total += twice(1); }
        return total;`);

        expect(result.error).toBeUndefined();
        expect(result.value).toBe(50015000);
      } finally {
        enclave.dispose();
      }
    },
  );

  it.each(
    [
      { what: 'a number', body: 'counts[types[i % 2]] += 1;', value: 10_000 },
      { what: 'what a call returns', body: 'totals[types[i % 2]].sum += price(i);', value: 99_990_000 },
      {
        what: 'two values',
        body: 'const type = types[i % 2]; totals[type].sum += price(i); totals[type].count += price(1);',
        value: 100_010_000,
      },
    ].flatMap((loop) => [
      { ...loop, name: 'InterpreterAdapter', create: () => new Enclave({ sandboxAdapter: new InterpreterAdapter() }) },
      { ...loop, name: 'a sidecar', create: () => new PortableEnclave({ sidecar: { enabled: true } }) },
    ]),
  )(
    'should run a loop that adds $what to a total in each of 10,000 passes with the default options ($name)',
    async ({ body, value, create }) => {
      const enclave = create();
      try {
        const result = await enclave.run(`
        const types = ['a', 'b'];
        const counts = { a: 0, b: 0 };
        const totals = { a: { sum: 0, count: 0 }, b: { sum: 0, count: 0 } };
        const price = (n) => n * 2;
        for (let i = 0; i < 10000; i++) { ${body} }
        return counts.a + counts.b + totals.a.sum + totals.b.sum + totals.a.count + totals.b.count;`);

        expect(result.error).toBeUndefined();
        expect(result.value).toBe(value);
      } finally {
        enclave.dispose();
      }
    },
    30_000,
  );
});
