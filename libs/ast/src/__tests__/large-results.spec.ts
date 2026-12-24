import * as acorn from 'acorn';
import { generate } from 'astring';
import { guardArrayWrites, transformConcatenation, transformLargeResults } from '../transforms';

const parse = (code: string): acorn.Program => acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'script' });

/** The output for `code` on one line, without the statement that binds the runtime functions, and the count */
function transform(code: string): { output: string; bindings: string; count: number } {
  const ast = parse(code);
  const { transformedCount } = transformLargeResults(ast);
  const lines = generate(ast).trim().split('\n');
  const bindings = lines[0]?.startsWith('const __ag_') ? (lines.shift() as string) : '';
  return { output: lines.map((line) => line.trim()).join(' '), bindings, count: transformedCount };
}

describe('Large Results Transform', () => {
  it.each([
    ['one list', 'f(...b);', 'f(...__ag_args(b));'],
    ['one list, last', 'f(x, y, ...b);', 'f(x, y, ...__ag_args(b, 2));'],
    ['a constructor', 'new F(...b);', 'new F(...__ag_args(b));'],
    ['a method', 'o.f(...b);', 'o.f(...__ag_args(b));'],
    ['an optional call', 'o?.f?.(...b);', 'o?.f?.(...__ag_args(b));'],
    [
      'two lists',
      'f(...a, ...b);',
      'f(...__ag_argList(__safe_arrayStart(), [...__safe_spread(a), ...__safe_spread(b)]));',
    ],
    ['a list before an argument', 'f(...a, 1);', 'f(...__ag_argList(__safe_arrayStart(), [...__safe_spread(a), 1]));'],
  ])('hands the lists that are spread into a call to the runtime: %s', (_name, code, expected) => {
    expect(transform(code)).toMatchObject({ output: expected, count: 1 });
  });

  it.each([
    ['a declaration', 'const [a, ...rest] = items;', 'const [a, ...rest] = __ag_restOf(items);'],
    ['an assignment', '[a, ...rest] = items;', '[a, ...rest] = __ag_restOf(items);'],
  ])('hands the source of a rest element to the runtime: %s', (_name, code, expected) => {
    expect(transform(code)).toMatchObject({ output: expected, count: 1 });
  });

  it.each([
    ['a * b;', '__ag_times(a, b);'],
    ['a ** b;', '__ag_power(a, b);'],
    ['a << b;', '__ag_shiftLeft(a, b);'],
    ['a >> b;', '__ag_shiftRight(a, b);'],
    ['10n ** b;', '__ag_power(10n, b);'],
    ['a *= b;', 'a = __ag_times(a, b);'],
    ['a <<= f();', 'a = __ag_shiftLeft(a, f());'],
  ])('hands an operator that can lengthen a BigInt to the runtime: %s', (code, expected) => {
    expect(transform(code)).toMatchObject({ output: expected, count: 1 });
  });

  it.each([
    ['a call without a spread', 'f(a, b);'],
    ['a pattern without a rest element', 'const [a, b] = items;'],
    ['a rest element of an object', 'const {a, ...rest} = item;'],
    ['a number on either side', 'i * 2;'],
    ['a number on either side of a compound assignment', 'n *= 10;'],
    ['a number inside an operand', 'a * (b - 1);'],
    ['a text as an operand', 'a * `1`;'],
    ['the other operators', 'a / b % c - d;'],
  ])('leaves %s as it is', (_name, code) => {
    expect(transform(code)).toEqual({ output: transform(code).output, bindings: '', count: 0 });
    expect(transform(code).output).toBe(generate(parse(code)).trim());
  });

  it.each([
    ['a key that is a name is used once', 'o[key] *= b;', '(o, key);'],
    [
      'a fixed key is written out',
      'o.key *= b; o[0] *= b;',
      'o.key = __ag_times(o.key, b); o[0] = __ag_times(o[0], b);',
    ],
  ])('%s', (_name, code, expected) => {
    const { output } = transform(code);

    expect(output).toContain(expected);
    expect(output.split('[key]')).toHaveLength(1);
  });

  it('binds each runtime function once, after the directives', () => {
    const ast = parse("'use strict'; f(...a); g(...b); c * d;");
    expect(transformLargeResults(ast)).toEqual({ transformedCount: 3 });
    expect(generate(ast).trim().split('\n').slice(0, 2)).toEqual([
      "'use strict';",
      'const __ag_args = __safe_args, __ag_times = __safe_times;',
    ]);
  });

  it('leaves a program without any of this as it is', () => {
    expect(transform('let n = 1; n = n + 1;')).toEqual({ output: 'let n = 1; n = n + 1;', bindings: '', count: 0 });
  });

  it('evaluates the operands and the target of an assignment once and in order', () => {
    const code = `
      const log = [];
      const note = (name, value) => { log.push(name); return value; };
      const o = { list: [2, 3], rest: null };
      const max = Math.max(...note('first', [1, 5]), note('middle', 4), ...note('last', [2]));
      note('object', o.list)[note('key', 1)] *= note('value', 7);
      const [head, ...tail] = note('items', [1, 2, 3]);
      const power = note('base', 2) ** note('exponent', 10);
      return JSON.stringify({ max, list: o.list, head, tail, power, log });
    `;
    const run = (body: string): unknown =>
      new Function(
        '__safe_args',
        '__safe_argList',
        '__safe_arrayStart',
        '__safe_spread',
        '__safe_restOf',
        '__safe_times',
        '__safe_power',
        '__safe_concat',
        '__safe_array',
        '__safe_set',
        '__safe_slot',
        body,
      )(
        (list: unknown) => list,
        (_start: unknown, list: unknown) => list,
        () => 0,
        (list: unknown) => list,
        (list: unknown) => list,
        (a: number, b: number) => a * b,
        (a: number, b: number) => a ** b,
        (a: number, b: number) => a + b,
        (_start: unknown, list: unknown) => list,
        (target: Record<string, unknown>, key: string, value: unknown) => (target[key] = value),
        (_target: unknown, key: unknown) => key,
      );
    const ast = acorn.parse(code, { ecmaVersion: 'latest', allowReturnOutsideFunction: true });
    transformConcatenation(ast);
    transformLargeResults(ast);
    guardArrayWrites(ast);
    const output = generate(ast);

    expect(output).toContain('__ag_argList');
    expect(output).toContain('__ag_times');
    expect(output).toContain('__ag_restOf');
    expect(run(output)).toBe(run(code));
  });
});
