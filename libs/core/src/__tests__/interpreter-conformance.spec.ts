/**
 * Interpreter Conformance Tests
 *
 * The interpreter adapter runs the same language as the VM adapters: a script the validator
 * accepts has to behave the same on both. Each case here is run twice, through an `Enclave` with
 * its default sandbox (the double VM) and through an `Enclave` whose `sandboxAdapter` is the
 * `InterpreterAdapter`, and the two outcomes are compared: the same value, or a failure with the
 * same name and message.
 *
 * The default sandbox is the reference. A difference means the interpreter is wrong, or that the
 * language grew a construct the interpreter does not have yet: both are caught here rather than
 * by a host that picked the interpreter for a runtime without `node:vm`.
 *
 * The cases in which a script runs into a limit or names a blocked key are compared the same way
 * in the private suite `security-tests/specs/core/interpreter-conformance.security.spec.ts`.
 *
 * @packageDocumentation
 */

import { transformAgentScript } from '@enclave-vm/ast';

import { InterpreterAdapter } from '../adapters/interpreter-adapter';
import { Enclave } from '../enclave';
import { AgentScriptRunner } from '../portable-enclave';
import type { ExecutionContext, ExecutionResult, ToolHandler } from '../types';

const CORPUS: Array<[string, string]> = [
  [
    'string concatenation and addition',
    `let t = 0; t = t + 2; const s = 'n=' + t; return [t, s, 1 + '2', 'a' + null];`,
  ],
  ['template literals', 'const n = 2; return `v ${n} and ${n + 1} ${[1, 2]} ${null}`;'],
  ['for...of over an array', `let s = 0; for (const x of [1, 2, 3]) { s = s + x; } return s;`],
  ['for...of over a string', `let out = ''; for (const ch of 'abc') { out = ch + out; } return out;`],
  ['for with i++', `let s = 0; for (let i = 0; i < 4; i++) { s += i; } return s;`],
  [
    'closures made in the passes of a for (let …) loop',
    `const readers = []; for (let i = 0, first = () => i; i < 4; i++) { if (i === 1) continue; readers.push(() => i); readers.push(first); } const late = []; for (let j = 0; j < 2; j++) { late.push(() => j); j += 0; } return [readers.map((read) => read()), late.map((read) => read())];`,
  ],
  [
    'break and continue',
    `let s = 0; for (let i = 0; i < 10; i++) { if (i === 2) continue; if (i === 5) break; s += i; } return s;`,
  ],
  [
    'update expressions',
    `let a = 1; const b = a++; const c = ++a; let d = 5; d--; --d; const o = { n: 1 }; o.n++; ++o.n; return [a, b, c, d, o.n];`,
  ],
  [
    'member assignment',
    `const o = { a: 1, list: [1, 2] }; o.a = 2; o.b = 'x'; o.list[0] = 5; o.list[2] = 7; return o;`,
  ],
  ['computed keys', `const o = { a: 1 }; const k = 'b'; o[k] = 2; const r = o['a'] + o[k]; return [r, o];`],
  [
    'compound assignment',
    `let a = 10; a -= 3; a *= 2; a /= 7; a %= 5; a **= 3; let b = null; b ??= 4; let c = 0; c ||= 9; let d = 1; d &&= 6; let e = 6; e |= 1; e &= 5; e ^= 2; e <<= 2; e >>= 1; return [a, b, c, d, e];`,
  ],
  [
    'compound assignment to a member',
    `const o = { s: 'a', n: 1, inner: { s: 'b' }, list: ['c', 2] }; const pick = () => o; o.s += 1; o.inner.s += o.s; pick().n += pick().n; o.list[o.n - 1] += 3; o.list[0] += (o.inner.s += '!'); return o;`,
  ],
  [
    'a function that calls itself in the value of a compound assignment',
    `const o = { inner: { n: 0 }, list: [0, 0] }; const chain = (n) => { if (n === 0) return 0; o.inner.n += chain(n - 1); return 1; }; const pairs = (n) => { if (n === 0) return 0; o.list[n % 2] += pairs(n - 1); return 1; }; return [chain(200), pairs(200), o];`,
  ],
  [
    'optional chaining and nullish coalescing',
    `const o = { a: { b: 1 }, f: null }; return [o?.a?.b, o.x?.y, o.f?.(), o.a?.['b'], o.x ?? 'dflt'];`,
  ],
  [
    'switch',
    `const pick = (v) => { switch (v) { case 1: return 'one'; case 2: case 3: return 'few'; default: return 'many'; } }; return [pick(1), pick(3), pick(9)];`,
  ],
  [
    'switch fall-through and break',
    `let out = []; for (const v of [1, 2, 3]) { switch (v) { case 1: out.push('a'); case 2: out.push('b'); break; default: out.push('c'); } } return out;`,
  ],
  ['catching a thrown string', `try { throw 'boom'; } catch (e) { return 'caught ' + e; }`],
  ['catching a thrown object', `try { throw { code: 7 }; } catch (e) { return e.code; }`],
  [
    'finally runs after return',
    `const log = []; const f = () => { try { log.push('t'); return 1; } finally { log.push('f'); } }; const r = f(); return [r, log];`,
  ],
  ['catching a runtime error', `try { const x = null; return x.y; } catch (e) { return typeof e.message; }`],
  ['rethrowing from a catch', `try { try { throw 'inner'; } catch (e) { throw e + '!'; } } catch (e2) { return e2; }`],
  ['an uncaught thrown string', `throw 'the script gave up';`],
  ['a tool call', `const r = await callTool('math:add', { a: 2, b: 3 }); return r;`],
  [
    'catching a tool failure',
    `try { await callTool('always:fails', {}); return 'no'; } catch (e) { return [typeof e.message, e.message.includes('tool failed')]; }`,
  ],
  [
    'a tool failure as a result',
    `const r = await callTool('always:fails', {}, { throwOnError: false }); return [r.success, typeof r.error.message];`,
  ],
  [
    'a tool success as a result',
    `const r = await callTool('math:add', { a: 1, b: 1 }, { throwOnError: false }); return [r.success, r.data];`,
  ],
  [
    'tool arguments arrive as data',
    `const r = await callTool('echo:args', { list: [1, { x: 2 }], s: 'v', n: null }); return r;`,
  ],
  [
    'parallel',
    `const out = await parallel([1, 2, 3], async (n) => { const r = await callTool('math:add', { a: n, b: 10 }); return r; }); return out;`,
  ],
  [
    'the pairs of a Map and of entries()',
    `const m = new Map([['a', 1], ['b', 2]]); const list = ['x', 'y']; const kept = []; for (const pair of m) { kept.push(pair); } for (const pair of list.entries()) { kept.push(pair); } return [[...m], Array.from(m), Array.from(m, ([k, v]) => k + v), [...list.entries()], [...new Set(list).entries()], new Set(m).size, new Map(m).get('b'), Object.fromEntries(m), Math.max(...m.values()), JSON.stringify(m), kept];`,
  ],
  [
    'an iterator read one item at a time',
    `const turns = ['x', 'y', 'z'].entries(); const first = turns.next(); const rest = [...turns]; return [first.value, first.done, rest, turns.next().done];`,
  ],
  [
    'patterns that take a part of an iterable',
    `const items = [1, 2, 3, 4].values(); const [a, b] = items; const [, ...others] = [5, 6, 7]; const [c] = items; const [first, , third = 'none'] = new Map([['k', 1]]); const [] = 'text'; let x = 1; let y = 2; [x, y] = [y, x]; return [a, b, c, others, first, third, x, y];`,
  ],
  [
    'spread in arguments, literals and nested calls',
    `const list = [1, 2, 3]; const all = (...args) => args; const down = (n) => n > 0 ? [...list, ...down(n - 1)] : []; const o = { ...{ a: 1 }, a: 2, b: 3 }; const out = []; out.push(...list, 4); return [all(0, ...list, ...'ab'), down(2), o, out, [, 1].length];`,
  ],
  [
    'reduce and reduceRight with and without a start',
    `const l = [1, 2, 3]; const at = []; const r = l.reduceRight((acc, v, i) => { at.push(i); return acc + v; }); return [r, at, l.reduce((a, v, i, all) => a + v * i + all.length, 0), l.reduceRight((acc, v) => acc + v, 'x'), l.reduce((acc, v) => acc + v)];`,
  ],
  [
    'a function called where it is written',
    `const kept = []; const sum = ((a, b = 1) => a + b)(1); const add = ((a) => (b) => a + b)(1); const both = ((a) => { const c = a * 2; return (b) => { kept.push(() => b + c); return b + c; }; })(3)(4); let thrown = ''; try { ((a) => { throw new Error('no ' + a); })('way'); } catch (e) { thrown = e.message; } const waited = await (async (a) => { const r = await callTool('math:add', { a, b: 1 }); return r; })(2); for (let i = 0; i < 3; i++) { ((n) => { kept.push(() => n + i); })(i * 10); } return [sum, add(2), both, thrown, waited, kept.map((read) => read())];`,
  ],
  [
    'an array as the name of a member',
    `const o = { [['a', 'b']]: 1 }; o[['c', 'd']] = 2; return [o, o[['a', 'b']], Object.fromEntries([[['e', 1], 3]])];`,
  ],
  [
    'destructuring with defaults and rest',
    `const { a, b: { c }, d = 4, ...rest } = { a: 1, b: { c: 2 }, e: 5, f: 6 }; const [x, , y = 9, ...tail] = [1, 2, undefined, 4, 5]; return [a, c, d, rest, x, y, tail];`,
  ],
  [
    'spread',
    `const a = [1, 2]; const b = [...a, 3]; const o = { ...{ x: 1 }, y: 2 }; const m = Math.max(...b); return [b, o, m];`,
  ],
  [
    'closures',
    `const counter = () => { let n = 0; return () => { n += 1; return n; }; }; const c = counter(); c(); c(); return c();`,
  ],
  ['recursion', `const fib = (n) => (n < 2 ? n : fib(n - 1) + fib(n - 2)); return fib(12);`],
  [
    'default and rest parameters',
    `const f = (a, b = a * 2, ...more) => [a, b, more.length]; return [f(1), f(1, 5, 6, 7)];`,
  ],
  [
    'function declarations',
    `function add(a, b) { return a + b; } function twice(f, v) { return f(f(v, 1), 1); } return twice(add, 3);`,
  ],
  [
    'array methods',
    `const xs = [3, 1, 2]; const m = xs.map((x) => x * 2); const f = m.filter((x) => x > 2); const r = xs.reduce((acc, x) => acc + x, 0); const sorted = [...xs].sort((p, q) => p - q); return [m, f, r, sorted, xs.includes(2), xs.indexOf(1), xs.slice(1), xs.join('-'), xs.find((x) => x > 1), xs.some((x) => x > 2), xs.every((x) => x > 0)];`,
  ],
  [
    'sort with a comparator: stable, undefined last, holes dropped, the result converted to a number',
    `const rows = [{ k: 2, i: 0 }, { k: 1, i: 1 }, undefined, { k: 2, i: 2 }, { k: 1, i: 3 }, { k: 0, i: 4 }]; const byKey = rows.toSorted((a, b) => a.k - b.k).map((row) => (row ? row.i : 'u')); const asText = [3, 1, 2].sort((a, b) => String(a - b)); const kept = [3, 1, 2].sort(() => 0); const gaps = [5]; gaps[3] = 1; gaps[5] = 3; gaps.sort((a, b) => a - b); return [byKey, rows.length, asText, kept, gaps, gaps.length, 3 in gaps, 5 in gaps];`,
  ],
  [
    'array mutation',
    `const xs = [1]; xs.push(2, 3); const p = xs.pop(); xs.unshift(0); const sh = xs.shift(); xs.reverse(); return [xs, p, sh, xs.length];`,
  ],
  [
    'string methods',
    `const s = '  Hello World  '; return [s.trim(), s.toUpperCase().trim(), s.split(' ').filter((w) => w).length, s.includes('World'), s.trim().slice(0, 5), 'a-b'.replace('-', '+'), '7'.padStart(3, '0'), 'abc'.charAt(1), 'abc'.length, 'a,b'.split(',')];`,
  ],
  [
    'Object and Array helpers',
    `const o = { a: 1, b: 2 }; return [Object.keys(o), Object.values(o), Object.entries(o), Array.isArray([]), Array.isArray(o)];`,
  ],
  [
    'Number, String, Math and JSON',
    `return [Number('42'), String(12), Math.round(2.6), Math.min(3, 1), JSON.stringify({ a: [1, 2] }), JSON.parse('{"x": [1, 2]}').x[1], Number.isInteger(5), (3.14159).toFixed(2), typeof Date.now(), NaN !== NaN, 1 / 0 === Infinity];`,
  ],
  [
    'operators',
    `const a = 7; return [a % 3, a ** 2, -a, +'3', !a, typeof a, typeof undefined, a > 3 && a < 9, a === 7 ? 'y' : 'n', (1, 2), void 0, 5 & 3, 5 | 3, 5 ^ 3, ~5, 1 << 3, -8 >> 1, 'a' in { a: 1 }, null ?? 'd', 0 || 'e'];`,
  ],
  [
    'nested data',
    `const data = { users: [{ name: 'a', tags: ['x'] }, { name: 'b', tags: [] }] }; const names = data.users.filter((u) => u.tags.length > 0).map((u) => u.name); data.users[1].tags.push('y'); return [names, data.users[1].tags.length];`,
  ],
  ['a Date', `const d = new Date(86400000); return [d.getTime(), d.toISOString()];`],
  [
    'a Set',
    `const s = new Set(['a', 'b', 'a']); s.add('c'); s.delete('b'); const seen = []; s.forEach((v) => { seen.push(v); }); return [s.size, s.has('a'), [...s], seen, String(s), JSON.stringify(s), s];`,
  ],
  [
    'a Map',
    `const m = new Map([['a', 1]]); m.set(2, 'b').set('a', 3); const seen = []; m.forEach((v, k) => { seen.push([k, v]); }); return [m.size, m.get('a'), [...m.keys()], m.entries().next().value, seen, Object.fromEntries(m), m];`,
  ],
  [
    'a Set and a Map as tool arguments',
    `return await callTool('echo:args', { ids: new Set([1, 2]), byId: new Map([['k', 'v']]) });`,
  ],
  [
    'errors',
    `const e = new TypeError('bad'); let caught; try { throw new RangeError('out'); } catch (x) { caught = [x.name, x.message, x instanceof RangeError, x instanceof Error]; } return [String(e), e.stack === undefined, e instanceof Error, String(new Error()), caught, JSON.stringify(new Error('j')), new Error('r')];`,
  ],
  ['an uncaught error', `throw new Error('no overdue invoices');`],
  [
    'what a forEach callback throws',
    `const caught = []; try { new Set([1]).forEach(() => { throw 'stop'; }); } catch (e) { caught.push(e); } try { new Map([[1, 2]]).forEach(() => { throw { code: 7 }; }); } catch (e) { caught.push(e.code); } return caught;`,
  ],
  ['returning a function', `return { label: 'x', run: () => 1 };`],
  ['returning nothing', `const x = 1;`],
  [
    'Array.from with a function: value and index only',
    `return Array.from({ length: 2.7 }, (v, i, more) => [v, i, more]);`,
  ],
  [
    'Array.from with a function: every kind of source',
    `return [Array.from('abc', (c) => c + c), Array.from(new Set([1, 1, 2]), (v) => v * 2), Array.from(new Map([['a', 1]]), ([k, v]) => k + v), Array.from([1.5, 2.5], Math.floor), Array.from(5, (v) => v), Array.from({ length: '2' }, (v, i) => i), Array.from({ length: -1 }, (v, i) => i)];`,
  ],
  [
    'Array.from with a function that calls a tool',
    `const calls = Array.from([1, 2], (n) => callTool('math:add', { a: n, b: 1 })); const out = []; for (const call of calls) { out.push(await call); } return out;`,
  ],
  ['Array.from with a function that throws', `return Array.from([1], () => { throw 'stop'; });`],
  ['Array.from with something else than a function', `return Array.from([1], 5);`],
  ['Array.from without a source', `return Array.from(null);`],
  [
    'replace with a function',
    `let calls = 0; const count = () => { calls++; return 'y'; }; return ['a-b-a'.replaceAll('a', (match, at, whole) => match + at + whole.length), 'abc'.replace('b', () => '$&$&'), 'ab'.replaceAll('', (match, at) => at), 'abc'.replace('b', () => undefined), 'abc'.replace('b', String), 'abc'.replace('x', count), calls];`,
  ],
  [
    'replace with a value that is not a text',
    `return ['abc'.replace('b'), 'abc'.replace('b', null), 'abc'.replace('b', {}), 'abc'.replace('b', [1, 2])];`,
  ],
  ['apply with an object that has a length', `return Math.max.apply(null, { length: 2, 0: 3, 1: 4 });`],
  ['apply with something else', `return Math.max.apply(null, 5);`],
  ['the name of a function', `const named = () => 1; function declared() {} return [named.name, declared.name];`],
  ['a name that is not declared', `return missingName;`],
  ['a write to a name that is not declared', `missingName = 1; return 1;`],
  ['a write to a constant', `const total = 1; const change = () => { total = 2; }; change(); return total;`],
  [
    'a constant read before its declaration',
    `const early = () => later; const seen = early(); const later = 1; return seen;`,
  ],
  [
    'an inner constant read before its declaration, where an outer one has the name',
    `const rate = 1; const read = () => { const seen = rate; const rate = 2; return seen; }; return read();`,
  ],
  ['typeof a constant before its declaration', `const kind = typeof later; const later = 1; return kind;`],
  ['a member of undefined', `const order = {}; return order.customer.name;`],
  ['a member of null by a computed key', `const order = null; const key = 'id'; return order[key];`],
  ['a write to a member of undefined', `const order = {}; order.customer.name = 'x'; return order;`],
  [
    'a write to a member of undefined works out the value first',
    `const seen = []; const order = {}; const value = () => { seen.push('value'); return 1; }; try { order.customer.name = value(); } catch (e) { seen.push(e.message); } return seen;`,
  ],
  ['a compound write to a member of undefined', `const order = {}; order.total.net += 1; return order;`],
  ['a write to an index of a text', `const text = 'abc'; text[0] = 'x'; return text;`],
  ['a write to a member of a number', `const count = 5; count.unit = 'kg'; return count;`],
  ['a call of a missing method', `const order = {}; return order.cancel();`],
  ['a call of a missing method of a result', `const load = () => ({}); return load().cancel();`],
  ['a call of a result that is not a function', `const load = () => 5; return load()();`],
  ['a call of an item', `const list = [1]; return list[0]();`],
  ['a call of a missing method of a text', `return 'abc'.nope();`],
  ['a call of a missing method of an awaited value', `return (await callTool('math:add', { a: 1, b: 1 })).nope();`],
  ['an array method without a function', `return [1].map({});`],
  ['new of a function of the script', `const Order = () => 1; return new Order();`],
  ['instanceof a value that is not a function', `return {} instanceof 5;`],
  ['in of a text', `const text = 'abc'; return 'a' in text;`],
  ['destructuring null', `const order = null; const { id, name } = order; return id;`],
  ['destructuring a missing member', `const order = {}; const { name } = order.customer; return name;`],
  ['destructuring the result of a call', `const load = () => undefined; const { id } = load(); return id;`],
  ['destructuring a missing argument', `const read = ({ id }) => id; return read();`],
  ['destructuring a missing member twice', `const order = {}; const { customer: { name } } = order; return name;`],
  ['destructuring null in a loop', `for (const { id } of [null]) { return id; } return 1;`],
  ['destructuring an object as an array', `const order = {}; const [first] = order; return first;`],
  ['destructuring a missing array argument', `const read = ([first]) => first; return read();`],
  ['reduce of nothing', `return [].reduce((sum, n) => sum + n);`],
  ['an array length that is not one', `const list = []; list.length = -1; return list;`],
  ['a function that never stops calling itself', `const again = () => again(); return again();`],
  [
    'mistakes as the script catches them',
    `const seen = []; const note = (e) => { seen.push([e.name, e.message, e instanceof Error]); }; try { missingName; } catch (e) { note(e); } try { const none = null; none.x; } catch (e) { note(e); } try { [].reduce((a, b) => a); } catch (e) { note(e); } return seen;`,
  ],
  ['a thrown number', `throw 5;`],
  ['a thrown null', `throw null;`],
  ['a thrown array', `throw [1, 2];`],
  ['a thrown function', `throw () => 1;`],
  ['a thrown object without a name', `throw { message: 'no overdue invoices' };`],
  ['a thrown object with a name', `throw { name: 'NoInvoices', message: 'none' };`],
  [
    'parallel: the first failure as it was thrown',
    `return await parallel([1, 2], async (n) => { throw 'failed ' + n; });`,
  ],
  [
    'parallel: a failed tool as the script catches it',
    `try { await parallel([1, 2], (n) => callTool('always:fails', { n })); } catch (e) { return [e.name, e.message]; } return 'no';`,
  ],
  [
    'parallel: which items start when one fails',
    `const run = async (fail) => { const seen = []; try { await parallel([1, 2, 3], (n) => { seen.push(n); return n === 2 ? fail() : n; }); } catch (e) { seen.push(e); } return seen; }; return [await run(() => { throw 'now'; }), await run(async () => { throw 'later'; })];`,
  ],
  ['parallel: without an array', `return await parallel(5, (n) => n);`],
  ['parallel: without a function', `return await parallel([1, 2]);`],
  [
    'parallel: the order the calls run in',
    `const seen = []; await parallel([1, 2], async (n) => { for (const step of [1, 2, 3]) { seen.push([n, step]); } await parallel([1, 2], async (m) => { seen.push([n, 'inner', m]); await callTool('math:add', { a: n, b: m }); seen.push([n, 'added', m]); }); seen.push([n, 'done']); }); return seen;`,
  ],
];

const toolHandler: ToolHandler = async (name, args) => {
  if (name === 'math:add') return (args['a'] as number) + (args['b'] as number);
  if (name === 'echo:args') return { got: args, keys: Object.keys(args) };
  throw new Error(`tool failed: ${name}`);
};

const OPTIONS = { toolHandler, maxToolCalls: 20, maxIterations: 5000, timeout: 5000 };

/** What an execution came to: its value, or the name and the first line of its error. */
function outcome(result: ExecutionResult<unknown>): { value: unknown } | { failure: string; name?: string } {
  if (result.success) return { value: result.value };
  return { failure: (result.error?.message ?? '').split('\n')[0], name: result.error?.name };
}

describe('Interpreter Conformance: the interpreter adapter runs AgentScript like the default sandbox', () => {
  it.each(CORPUS)('%s', async (_name, code) => {
    const reference = new Enclave(OPTIONS);
    const interpreted = new Enclave({ ...OPTIONS, sandboxAdapter: new InterpreterAdapter() });
    try {
      const expected = outcome(await reference.run(code));
      const actual = outcome(await interpreted.run(code));

      expect(actual).toEqual(expected);
    } finally {
      reference.dispose();
      interpreted.dispose();
    }
  });

  it('gives each pass of a for (let …) loop its own variable on the double VM, the interpreter and the portable runner', async () => {
    const code = `const readers = []; for (let index = 0; index < 3; index++) { readers.push(() => index); } return readers.map((read) => read());`;
    const doubleVm = new Enclave(OPTIONS);
    const interpreted = new Enclave({ ...OPTIONS, sandboxAdapter: new InterpreterAdapter() });
    const portable = new AgentScriptRunner({ hostFunctions: {}, maxHostFunctionCalls: 1 });
    try {
      const values = [
        (await doubleVm.run(code)).value,
        (await interpreted.run(code)).value,
        (await portable.run(code)).value,
      ];

      expect(values).toEqual([
        [0, 1, 2],
        [0, 1, 2],
        [0, 1, 2],
      ]);
    } finally {
      doubleVm.dispose();
      interpreted.dispose();
      portable.dispose();
    }
  });

  describe('what an execution is given', () => {
    /** Run a script on both sandboxes with the same options; report outcome and console lines. */
    async function onBoth(code: string, options: Record<string, unknown>) {
      const runs: Array<{ outcome: ReturnType<typeof outcome>; lines: string[] }> = [];
      for (const adapter of [undefined, new InterpreterAdapter()]) {
        const lines: string[] = [];
        const enclave = new Enclave({
          ...options,
          toolHandler: async (tool: string, args: Record<string, unknown>) => ({ tool, args }),
          consoleHandler: (level, text) => {
            lines.push(`${level}|${text}`);
          },
          ...(adapter ? { sandboxAdapter: adapter } : {}),
        });
        try {
          runs.push({ outcome: outcome(await enclave.run(code)), lines });
        } finally {
          enclave.dispose();
        }
      }
      return { reference: runs[0], interpreted: runs[1] };
    }

    it('console calls reach the handler as the same lines', async () => {
      const { reference, interpreted } = await onBoth(
        `console.log('a', { b: 1 }, [1, 2], null, undefined, 3.5, true); console.warn('w'); console.error({ e: 'x' }); console.info('i', 'j'); return 1;`,
        {},
      );

      expect(reference.lines).toHaveLength(4);
      expect(interpreted).toEqual(reference);
    });

    it('custom globals can be read the same way', async () => {
      const { reference, interpreted } = await onBoth(`return [settings.region, settings.list.length, limit];`, {
        globals: { settings: { region: 'eu', list: [1, 2] }, limit: 5 },
      });

      expect(reference.outcome).toEqual({ value: ['eu', 2, 5] });
      expect(interpreted).toEqual(reference);
    });

    it('custom globals cannot be changed on either, and the host object stays as it was', async () => {
      const settings = { region: 'eu' };
      const { reference, interpreted } = await onBoth(`settings.region = 'us'; return settings.region;`, {
        globals: { settings },
      });

      expect('failure' in reference.outcome).toBe(true);
      expect('failure' in interpreted.outcome).toBe(true);
      expect(settings).toEqual({ region: 'eu' });
    });

    it('tool namespaces call the same tools', async () => {
      const { reference, interpreted } = await onBoth(`const r = await mail.send({ to: 'x' }); return r;`, {
        toolNamespaces: { mail: ['send'] },
      });

      expect(reference.outcome).toEqual({ value: { tool: 'mail.send', args: { to: 'x' } } });
      expect(interpreted).toEqual(reference);
    });
  });

  describe('the calls of a batch', () => {
    it('reach the host in the same order, whatever leads up to each', async () => {
      const code = `
        await parallel([3, 1, 2], async (n) => {
          let sum = 0;
          for (let i = 0; i < n * 20; i++) { sum += i; }
          await callTool('first', { n });
          for (let i = 0; i < n * 20; i++) { sum += i; }
          await callTool('second', { n });
        });
        return 1;`;
      const callsOf = async (sandboxAdapter?: InterpreterAdapter): Promise<unknown[]> => {
        const calls: unknown[] = [];
        const recorder: ToolHandler = async (name, args) => {
          calls.push([name, args['n']]);
          return calls.length;
        };
        const enclave = new Enclave({ ...OPTIONS, toolHandler: recorder, ...(sandboxAdapter && { sandboxAdapter }) });
        await enclave.run(code);
        enclave.dispose();
        return calls;
      };

      const reference = await callsOf();

      expect(reference.slice(0, 3)).toEqual([
        ['first', 3],
        ['first', 1],
        ['first', 2],
      ]);
      expect(await callsOf(new InterpreterAdapter())).toEqual(reference);
    });
  });

  describe('once the deadline has passed', () => {
    // The answer comes after the deadline, and long before the grace period is over: it takes longer than the
    // timeout, counted from the call. A script that did not get to its call before the deadline (setting the
    // sandbox up counts toward the timeout, and the two runs share the thread) is run again with a longer one.
    const TIMEOUTS = [600, 2_400, 9_600];
    const GRACE = 30_000;
    const after = <T>(ms: number, value: T): Promise<T> =>
      new Promise((resolve) => setTimeout(() => resolve(value), ms));

    it.each([
      [
        'a tool call in progress delivers its result',
        `const rows = await callTool('slow', {}); return rows.length;`,
        3,
      ],
      ['a host function in progress delivers its result', `const rows = await report('q3'); return rows.length;`, 2],
      [
        'the script can finish with the result',
        `const rows = await callTool('slow', {}); return rows.map((n) => n * 2);`,
        [2, 4, 6],
      ],
      ['a further tool call is refused', `await callTool('slow', {}); return await callTool('slow', {});`, undefined],
      ['a further host function is refused', `await callTool('slow', {}); return report('q4');`, undefined],
    ])(
      '%s',
      async (_name, code, value) => {
        const runBoth = async (timeout: number) => {
          let calls = 0;
          const later = <T>(answer: T): Promise<T> => {
            calls++;
            return after(timeout + 100, answer);
          };
          const options = {
            ...OPTIONS,
            timeout,
            toolCallGraceMs: GRACE,
            allowFunctionsInGlobals: true,
            globals: { report: () => later([1, 2]) },
            toolHandler: () => later([1, 2, 3]),
          };
          const reference = new Enclave(options);
          const interpreted = new Enclave({ ...options, sandboxAdapter: new InterpreterAdapter() });
          try {
            const [expected, actual] = await Promise.all([reference.run(code), interpreted.run(code)]);
            return { calls, expected, actual };
          } finally {
            reference.dispose();
            interpreted.dispose();
          }
        };

        let both = await runBoth(TIMEOUTS[0]);
        for (const timeout of TIMEOUTS.slice(1)) if (both.calls < 2) both = await runBoth(timeout);
        const { calls, expected, actual } = both;

        // (One call of each run: none after the deadline)
        expect(calls).toBe(2);
        expect(expected.success).toBe(value !== undefined);
        expect(expected.value).toEqual(value);
        expect(outcome(actual)).toEqual(outcome(expected));
        expect(actual.error?.data).toEqual(expected.error?.data);
      },
      120_000,
    );

    it('a tool call that never ends is given up with the same message, as EXECUTION_TIMEOUT', async () => {
      const options = { ...OPTIONS, timeout: 300, toolHandler: () => new Promise(() => undefined) };
      const reference = new Enclave(options);
      const interpreted = new Enclave({ ...options, sandboxAdapter: new InterpreterAdapter() });
      const code = `return await callTool('hangs', {});`;

      const [expected, actual] = await Promise.all([reference.run(code), interpreted.run(code)]);
      reference.dispose();
      interpreted.dispose();

      expect(actual.error).toEqual({ ...expected.error, name: 'TimeoutError', code: 'EXECUTION_TIMEOUT' });
      expect(actual.error?.data).toEqual({ pendingHostCalls: 1 });
    });

    it('a script that keeps computing is ended with the same message', async () => {
      const code = `const rows = await callTool('slow', {}); let sum = 0;
        for (let i = 0; i < 4000; i++) { for (let j = 0; j < 4000; j++) { sum += j; } } return sum + rows.length;`;
      const enclave = new Enclave({
        ...OPTIONS,
        timeout: 300,
        toolCallGraceMs: GRACE,
        toolHandler: () => after(400, [1]),
        sandboxAdapter: new InterpreterAdapter(),
      });

      const result = await enclave.run(code);
      enclave.dispose();

      expect(result.error).toMatchObject({
        code: 'EXECUTION_TIMEOUT',
        message: 'Script execution timed out after 300ms',
      });
      // (Not because a call was still running)
      expect(result.error?.data).toBeUndefined();
    });
  });

  describe('without an Enclave (transform + adapter, as on a runtime without node:vm)', () => {
    function context(): ExecutionContext {
      return {
        config: { maxToolCalls: 20, timeout: 5000 },
        stats: { duration: 0, toolCallCount: 0, iterationCount: 0, startTime: 0 },
        abortController: new AbortController(),
        aborted: false,
        toolHandler,
      } as unknown as ExecutionContext;
    }

    it.each([{ transformLoops: false }, {}])(
      'the same corpus gives the same values with transform options %j',
      async (options) => {
        const differences: string[] = [];
        for (const [name, code] of CORPUS) {
          // The limits of the Enclave do not exist on this path, and `parallel` is its global.
          if (name.endsWith('limit') || name.startsWith('parallel')) continue;
          const reference = new Enclave(OPTIONS);
          const expected = outcome(await reference.run(code));
          reference.dispose();
          // There is no validator on this path: a script the validator refuses is not comparable.
          if ('failure' in expected && expected.failure.startsWith('AgentScript validation failed')) continue;

          const actual = outcome(
            await new InterpreterAdapter().execute(transformAgentScript(code, options), context()),
          );
          if (JSON.stringify(actual) !== JSON.stringify(expected)) {
            differences.push(`${name}: ${JSON.stringify(actual)} instead of ${JSON.stringify(expected)}`);
          }
        }

        expect(differences).toEqual([]);
      },
    );
  });
});
