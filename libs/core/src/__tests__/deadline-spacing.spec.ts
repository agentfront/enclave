/**
 * Where long code without a loop gets its deadline checks (see ../deadline-spacing)
 */

import * as acorn from 'acorn';
import { generate } from 'astring';
import { OPERATIONS_PER_TICK, spaceChecks } from '../deadline-spacing';
import { Enclave } from '../enclave';

const parse = (source: string): acorn.Program => acorn.parse(source, { ecmaVersion: 'latest' });

/** The program with its checks, which are calls of `check` */
function spaced(source: string): { text: string; placed: number } {
  const program = parse(source);
  const check = (): unknown => parse('check();').body[0];
  const placed = spaceChecks(program, check, (expression) => ({
    type: 'SequenceExpression',
    expressions: [(check() as acorn.ExpressionStatement).expression, expression],
  }));
  return { text: generate(program), placed };
}

const rows = (row: string, count: number): string => Array.from({ length: count }, () => row).join('\n');

describe('checks in long code without a loop', () => {
  it('leaves code with few operations as it is', () => {
    const source = `
      const total = rows.filter((row) => row.price * row.count > 10).map((row) => row.price * row.count - row.discount);
      for (const amount of total) { sum += amount; if (sum > limit) { sum = limit; break; } }
    `;
    expect(spaced(source)).toEqual({ text: generate(parse(source)), placed: 0 });
  });

  it('counts the operations of the script, and not what the enclave puts into it', () => {
    const own = rows(
      'try { __ag_tick(); x = -a; } catch (error) { __ag_costs.spent += 200; __ag_caught(error); }',
      OPERATIONS_PER_TICK - 1,
    );
    expect(spaced(own).placed).toBe(0);
    expect(spaced(`${own} ${rows('x = -a;', 3)}`).placed).toBe(1);
  });

  it.each([
    ['statements', rows('x = a / b;', 160)],
    ['the operands of one expression', `x = 0 ${rows('+ a', 160)};`],
    ['the items of a list', `x = [${rows('-a,', 160)}];`],
    ['the members of an object', `x = { ${rows('a: -a,', 160)} };`],
    ['the arguments of a call', `f(${rows('-a,', 160)});`],
    ['the fields of a class', `class A { ${rows('a = -a;', 160)} }`],
    ['the static fields of a class', `class A { ${rows('static a = -a;', 160)} }`],
  ])('has one after a number of operations: %s', (_what, source) => {
    expect(spaced(source).placed).toBeGreaterThanOrEqual(160 / OPERATIONS_PER_TICK - 1);
    expect(spaced(source).placed).toBeLessThanOrEqual(160 / OPERATIONS_PER_TICK + 1);
  });

  it('cuts no statement and no operand that has as few operations: the check comes before all of it', () => {
    const call = 'load(n - 1).catch(report)';
    for (let before = 0; before <= 2 * OPERATIONS_PER_TICK; before++) {
      const start = rows('x = -a;', before);
      expect(spaced(`${start} ${call};`).text.replace(/\s+/g, ' ')).toContain(call);
      expect(spaced(`${start} x = [${call}, ${call}, ${call}, ${call}];`).text.split(call)).toHaveLength(5);
      expect(spaced(`${start} async () => { x = yes ? await ${call} : 0; };`).text).toContain(call);
    }
  });

  it.each([
    ['a branch that does not run', `x = -a; x = -a; if (no) { ${rows('x = -a;', 20)} }`],
    ['a block that is left', `out: { x = -a; x = -a; if (yes) break out; ${rows('x = -a;', 20)} }`],
    ['an operand that is not evaluated', `x = -a; x = -a; no && (${rows('-a ||', 20)} 1);`],
    ['a statement that throws', `try { x = -a; x = -a; missing.a; ${rows('x = -a;', 20)} } catch (error) { }`],
  ])('counts on after %s', (_what, row) => {
    // The operations that run between two checks, found by running it
    let since = 0;
    let most = 0;
    const a = { valueOf: () => ((since += 1), 1) };
    const check = (): void => {
      most = Math.max(most, since);
      since = 0;
    };
    new Function('a', 'check', 'yes', 'no', 'missing', `let x; ${spaced(rows(row, 50)).text}`)(
      a,
      check,
      true,
      false,
      null,
    );
    expect(most).toBeGreaterThan(0);
    expect(most).toBeLessThanOrEqual(OPERATIONS_PER_TICK);
  });

  it('changes no place that is written to, and no name', () => {
    const source = `
      let a, b, c, d;
      ${rows('d = +1 + a;', 20)}
      [a, b = a + 1] = [1];
      ${rows('d = +1 + a;', 20)}
      ({ a, ['b' + '']: { c = a + b }, ...d } = { a: 2, b: {}, e: 5 });
      ${rows('b = +1 + a;', 20)}
      const named = [{ f: () => 1, g: class {} }].map(({ f, g }) => f.name + g.name);
      return [a, b, c, d, named];
    `;
    const run = (text: string): unknown => new Function('check', text)(() => undefined);
    const { text, placed } = spaced(`(function () { ${source} })`);
    expect(placed).toBeGreaterThan(0);
    expect(run(`return ${text.replace(/;\s*$/, '')}()`)).toEqual(run(source));
  });

  it('gives a script the results it has without them', async () => {
    const enclave = new Enclave({ preset: 'permissive' });
    const result = await enclave.run(`let x = 1; ${rows('x = (x * 7 + 3) % 1009;', 400)} return x;`);
    enclave.dispose();
    let x = 1;
    for (let i = 0; i < 400; i++) x = (x * 7 + 3) % 1009;
    expect(result.value).toBe(x);
  });
});
