import { Enclave } from '../enclave';
import type { CreateEnclaveOptions } from '../types';

jest.setTimeout(60000);

const VMS: Array<[string, CreateEnclaveOptions]> = [
  ['double VM', {}],
  ['single VM', { doubleVm: { enabled: false } }],
];

/** Programs whose copies, objects and functions are counted: each answers what the engine answers for the same text */
const PROGRAMS: Array<[string, string]> = [
  [
    'rest elements in every place',
    `const iter = () => [1, 2, 3].values(); const out = [];
     const f = ([a, ...rest], { b, ...others } = { b: 2, c: 3 }, [[c, ...inner]] = [[4, 5]]) => [a, rest, b, others, c, inner];
     out.push(f([1, 2, 3]), f(iter(), { b: 9 }), f('xyz'), f.length);
     for (const [k, ...v] of [[1, 2, 3], new Set([4, 5])]) { out.push(k, v); }
     for (const { p, ...q } of [{ p: 1, q: 2 }]) out.push(p, q);
     try { throw [7, 8, 9]; } catch ([a, ...rest]) { out.push(a, rest); }
     let x, y; const value = ([x, ...y] = [1, 2]); out.push(x, y, value); let z = {}; ({ x, ...z.w } = { x: 5, v: 6 }); out.push(x, z);
     [{ x, ...y }] = [{ x: 1, t: 2 }]; out.push(x, y); const { m: [n, ...o], ...rem } = { m: 'ab', r: 1 }; out.push(n, o, rem);
     return out;`,
  ],
  [
    'rest elements in patterns in patterns',
    `const out = []; const q = { list: [] }; const row = () => ({ id: 1, tags: ['a', 'b', 'c'], more: { x: 1, y: 2 }, z: 3 });
     const { id, tags: [first, ...tags], more: { x = 0, ...others }, none: [head = id, ...tail] = [], ...left } = row(); out.push([id, first, tags, x, others, head, tail, left]);
     const f = function ({ tags: [t, ...ts], id: n = t }, [u, ...us] = ts, last = us.length, ...all) { return [t, ts, n, u, us, last, all, arguments.length]; }; out.push(f(row()), f({ tags: 'xy' }, undefined, undefined, 4, 5), f.length);
     const g = async ([a, [b, ...bs] = [a]], { ['t' + 'ags']: [c, ...cs], ...rest }) => { await null; return [a, b, bs, c, cs, rest]; }; out.push(await g([1], row()), await g([1, 'de'], row()));
     for (const { tags: [t, ...ts], ...r } of [row(), row()]) { const t2 = t; { let r = 1; ts.push(r); } if (out.length > 8) { continue; } out.push([t2, ts, r]); }
     for ([q.a, { x: q.x, ...q.more }, ...q.list[0]] of []) { out.push('never'); } for ([q.a, { x: q.x, ...q.more }, ...q.rest] of [[1, { x: 2, y: 3 }, 4, 5]]) { out.push({ ...q }); }
     let a, b, c; const assign = () => [a, { b, ...c } = { b: a }, ...q.list] = [7, undefined, 8, 9]; out.push(assign(), a, b, c, q.list); const swap = [1, 2, 3]; [swap[2], ...q.list] = swap; out.push(swap, q.list);
     const o = { set s([h, ...t]) { this.kept = [h, t]; }, m({ k, ...r }, ...z) { return [k, r, z]; } }; o.s = [1, 2, 3]; out.push(o.kept, o.m({ k: 1, l: 2 }, 3)); try { throw { list: [1, 2, 3], code: 5 }; } catch ({ list: [h, ...t], ...e }) { out.push([h, t, e]); }
     return out;`,
  ],
  [
    'defaults and keys that use or change what is around a pattern with a rest element',
    `const out = []; let s = { a: [undefined, 2], b: 3 }; const { a: [p = (s = { b: 99 }), ...q], b } = s; out.push(p, q, b);
     let x, y = 1, z; [[z = y, ...x], y] = [[undefined], 5]; out.push(x, y, z); const { k, [k]: [v, ...vs], ...others } = { k: 'm', m: [1, 2, 3], n: 4 }; out.push(k, v, vs, others);
     const { list: [f = () => 1, g = class {}, ...none] } = { list: [] }; out.push(f.name, g.name, none); const name = ([a, ...r], h = () => 1) => h.name; out.push(name([]));
     let held; class Tree { constructor(n) { this.n = n; this.next = n > 0 ? new Tree(n - 1) : null; } all = ([held, ...this.rest] = [1, 2, 3]); }
     const tree = new Tree(3); out.push(tree.all, tree.next.next.rest); const down = (n, m = ([held, ...s.rest] = [n, n > 0 ? down(n - 1) : 0])) => m; out.push(down(3));
     const early = (run) => { try { return run(); } catch (error) { return error.name; } }; out.push(early(() => { const [a, ...r] = [r]; return a; }), early(() => { for (const [a, ...r] of [a]) { return r; } }), early(() => { const { a, ...r } = r; return a; }));
     return out;`,
  ],
  [
    'functions and classes in the fields of a class, also of one whose base gives the same object each time',
    `const same = {}; const k = 'named'; class Same { constructor() { return same; } } class Sum { constructor(a, b) { this.sum = a + b; } }
     class A extends Same { __proto__ = () => 1; } class B extends Same { [k] = () => 2; } class C extends Sum { [k] = async () => 3; } class D { [k] = () => 4; constructor() { this.held = Object.keys(this); } }
     class E extends Sum { [k + 's'] = class { static own = this.name; }; __proto__ = class extends Sum {}; } class F { __proto__ = () => 5; [k] = () => 6; } const out = [A, B, C, D, E, F].map((c) => [c.name, c.length]);
     for (const make of [() => new A(), () => new B(), () => new C(1, 2), () => new D(), () => new E(3, 4), () => new F()]) {
       make(); const made = make(); out.push([made === same, Object.keys(made), Object.values(made).map((value) => (typeof value === 'function' ? [value.name, value.own, value.length] : value))]); }
     return out;`,
  ],
  [
    'classes that are the default of a parameter of an async function',
    `const from = { base: class {} }; const key = () => 'at'; const out = [];
     const read = async (a = class extends from.base { static m() { return typeof a; } }) => { const kept = a; a = 5; return [kept.m(), kept.name]; };
     const write = async (a = class extends from.base { static m() { a = 7; } }) => { a.m(); return a; };
     const inside = async ({ [key()]: b = class extends from.base { m() { return typeof b; } } }, [c = class extends b { static own = () => c; }] = []) => { const kept = [b, c]; b = c = 5; return [new kept[1]().m(), kept[1].own(), kept.map((item) => item.name)]; };
     const named = async (a = class Own extends from.base { static m() { return [Own.name, typeof a]; } }, b = class extends from.base { static name = 'mine'; }) => { const kept = a; a = 5; return [kept.m(), b.name]; };
     const early = async (a = class extends from.base { static at = typeof a; }) => a; out.push(await read(), await write(), await inside({}), await named());
     try { await early(); } catch (error) { out.push(error.name); } return out;`,
  ],
  [
    'a source that is read by a pattern with a rest element',
    `const log = []; const list = (name, items) => ({ [Object.getOwnPropertySymbols(Object.getPrototypeOf([])).find((s) => s.description === 'Symbol.iterator')]() { return { next() { log.push(name); return { done: items.length === 0, value: items.shift() }; }, return() { log.push(name + ' ends'); return {}; } }; } });
     const source = { get b() { log.push('b'); return list('list', [1, 2, 3]); }, get a() { log.push('a'); return { get c() { log.push('c'); return 4; }, d: 5 }; }, e: 6 };
     const { a: { c, ...inner }, b: [first = log.push('default'), ...items], ...left } = source; const [[one, ...ones], two] = list('outer', [list('inner', [7, 8]), 9, 10]);
     return [c, inner, first, items, left, one, ones, two, log.join()];`,
  ],
  [
    'the value of an assignment to a pattern with a rest element, whatever its source is',
    `let a, b, c, d; const out = []; const seen = (value) => out.push([typeof value, String(value), a, b, c, d]);
     seen({ q: [a, ...b] = [1, 2], ...c } = 0); seen({ q: [a, ...b] = [3, 4], ...c } = -0); seen({ q: [a, ...b] = 'xy', ...c } = NaN); seen({ q: [a, ...b] = [5], ...c } = false);
     seen({ q: [a, ...b] = [6, 7], ...c } = ''); seen([[a, ...b] = [8, 9], ...d] = ''); seen([{ length: a, ...b } = [1], ...d] = ''); seen({ q: [a, ...b] = [1, 2], ...c } = true); seen({ q: [a, ...b] = [1, 2], ...c } = 5);
     const kept = {}; seen(kept.x = { q: [a, ...b] = [1, 2], ...c } = 0); out.push(kept, Object.is(({ q: [a, ...b] = [1], ...c } = -0), -0)); return out;`,
  ],
  [
    'errors of patterns',
    `const messages = []; for (const f of [() => { const [a, ...b] = null; }, () => (([a, ...b]) => b)(5), () => (({ a, ...b }) => b)(null)]) {
       try { f(); messages.push('none'); } catch (error) { messages.push(error.name); } } return messages;`,
  ],
  [
    'a spread of anything into an object',
    `const get = { get a() { return 1; }, b: 2 }; return [{ ...null, ...undefined, ...5, ...'ab', ...[7], ...get, c: 3 }, { b: 1, ...{ b: 2 } }];`,
  ],
  [
    'generators',
    `function* g(a, b = 2, ...c) { 'use ' + 'x'; const got = yield [a, b, c]; yield got; return arguments.length; }
     const it = g(1, undefined, 3, 4); const h = function* named(...{ length }) { yield length; }; class K { *m(x) { yield* g(x); } }
     return [g.length, g.name, it.next().value, it.next('in').value, it.next(), [...h(1, 2)], h.name, [...new K().m(9)].length];`,
  ],
  [
    'iterators that are not read to their end',
    `const log = []; function* g(name, last) { try { yield [1, 2]; yield [3]; yield [4]; } finally { log.push(name); if (last) { throw new Error(last); } } }
     const attempt = (run) => { try { run(); } catch (error) { log.push(error.message); } }; attempt(() => { for (const x of g('break')) { break; } }); attempt(() => { for (const [x, ...r] of g('throw')) { throw new Error('t'); } });
     attempt(() => { const [x] = g('pattern'); }); attempt(() => { const [x, ...r] = g('rest'); log.push(r.length); }); attempt(() => { (([[x, ...r]]) => log.push(r))(g('parameter')); }); attempt(() => { const [[x, ...r], ...s] = g('both'); log.push(r, s); });
     attempt(() => { let q = {}; [[...q.r]] = g('assignment'); log.push(q); }); attempt(() => { for (const x of g('a', 'b')) { break; } }); attempt(() => { const [[x, ...r]] = g('c', 'd'); }); attempt(() => { Array.from(g('from'), () => { throw new Error('e'); }); }); try { (([a, [b, ...c]]) => c)([1, 5]); } catch (error) { log.push(error.name); }
     return log.map(String);`,
  ],
  [
    'names of functions',
    `let a; a ??= () => 1; let b = null; b ||= function () {}; let c = 1; c &&= class {}; class F { f = () => 1; ['g'] = 2; #p = () => 3; p() { return this.#p.name; } }
     const o = { k: () => 1 }; return [a.name, b.name, c.name, new F().f.name, new F().p(), o.k.name];`,
  ],
  [
    'the order of evaluation',
    `const log = []; const l = (x) => { log.push(x); return x; }; const o = { [l('k')]: l(1), ...(l('s') && { t: 1 }), [l('m')]: l(2) };
     l(0) || l('or'); l(1) ? l('yes') : l('no'); switch (l(2)) { case l(1): l('one'); case l(2): l('two'); default: l('rest'); }
     label: for (const x of [1, 2, 3]) { for (const y of [1, 2]) { if (y === 2) continue label; if (x === 3) break label; log.push(x * 10 + y); } }
     const early = (x) => { if (x) return hoisted(); const later = { x }; function hoisted() { return 'h'; } return [later, hoisted()]; };
     return [log.join(), Object.keys(o).join(), early(1), early(0)];`,
  ],
  [
    'operators on BigInts',
    `let a = 7n; const o = { v: 9n }; let i = 5n; const before = i++; ++i; a -= 2n; o.v %= 5n; const list = [8n]; list[0] /= 3n; let n = 5; n -= 2; n++;
     const made = [new Array(5n)[0], new Array(3n, 4n).length, new Set([6n]).has(6n), new Map([[7n, 8n]]).get(7n), new (class { constructor(v) { this.v = v; } })(9n).v].map((v) => typeof v + v).join();
     return [made, new String(5n).length, a, o.v, before, i, list[0], -a, ~a, 6n & 3n, 6n | 3n, 6n ^ 3n, 7n / 2n, 2n + 3n, n, -n, 7 % 4, 7 - 2, typeof (1n - 1n), 'x' + 1n].map(String).join();`,
  ],
  [
    'exec and the methods that take a pattern',
    `const re = /(a)(b)?/g; const first = re.exec('xab'); const { exec } = re; re.lastIndex = 0; const second = exec.call(re, 'xa'); const name = 'ex' + 'ec'; re.lastIndex = 0;
     const third = re[name]('ab'); return [first.index, first[1], re.lastIndex, second.index, second[2] ?? 'none', third[0], 'abab'.replace(/b/g, 'c'), 'abab'.match(/a/g), 'a-b'.split(/-/),
       [...'abab'.matchAll(/a(b)/g)].map((m) => m[1]), /b/.test('ab'), { exec: 1, then: 2 }[name]];`,
  ],
  [
    'promises',
    `const p = (async () => 1)(); const thenable = { then(resolve) { resolve(5); } };
     return [await p.then((x) => x + 1), await p.then(), await (async () => { throw new Error('no'); })().catch((e) => e.message), await p.finally(() => 3), await thenable, p.then.name, p.then.length];`,
  ],
  [
    'keys of every type',
    `const o = {}; const m = Object.create(null); const words = ['then', 'exec', 'catch', 'then']; for (const w of words) { m[w] = (m[w] || 0) + 1; o[w] = (o[w] ?? 0) + 1; }
     const key = { toString() { return 'k'; } }; o[key] = 1; o[1.5] = 2; o[-1] = 3; const l = [1, 2]; const i = 1; const { [i]: second, [key]: none } = l;
     const same = Object.getOwnPropertySymbols(Object.getPrototypeOf([]))[0]; return [{ ...m }, o, l[i], l['length'], second, none === undefined, typeof l[same], /x/.source];`,
  ],
];

/** What a program does with the rows of a tool or a file, with the default options */
const ORDINARY: Array<[string, string]> = [
  [
    'copies made in a loop',
    `const rows = Array.from({ length: 1000 }, (_, i) => ({ id: i, team: 't' + (i % 7), price: i % 13 }));
     const all = rows.reduce((list, row) => [...list, row.id], []); const byId = rows.reduce((map, row) => ({ ...map, [row.id]: row.price }), {});
     let state = { count: 0, items: [] }; for (const row of rows.slice(0, 300)) { state = { ...state, count: state.count + 1, items: [...state.items, row] }; }
     return [all.length, Object.keys(byId).length, state.count, state.items.length];`,
  ],
  [
    'groups, joins and sorted lists',
    `const rows = Array.from({ length: 5000 }, (_, i) => ({ id: i, team: 't' + (i % 40), price: (i * 7919) % 1000, tags: ['a' + (i % 3), 'b' + (i % 5)] }));
     const teams = Array.from({ length: 40 }, (_, i) => ({ key: 't' + i, name: 'Team ' + i }));
     const groups = {}; for (const row of rows) { (groups[row.team] ??= []).push(row); }
     const joined = rows.map((row) => ({ ...row, team: teams.find((team) => team.key === row.team).name }));
     const totals = Object.entries(groups).map(([team, list]) => ({ team, total: list.reduce((sum, { price }) => sum + price, 0) }));
     const top = totals.toSorted((a, b) => b.total - a.total || (a.team < b.team ? -1 : 1)).slice(0, 5);
     const words = joined.slice(0, 500).map(({ id, team, tags: [first, ...others] }) => [id, team, first, others.join('+')].join(';')).join('\\n');
     return [top, joined[41], words.length, words.split('\\n').map((line) => line.split(';')).length, new Set(rows.flatMap((row) => row.tags)).size];`,
  ],
  [
    'texts and JSON',
    `const pages = []; for (let page = 0; page < 50; page++) { pages.push(JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ page, i, ok: i % 2 === 0 })))); }
     const all = pages.flatMap((text) => JSON.parse(text)); const copy = JSON.parse(JSON.stringify(all.filter((row) => row.ok)));
     const text = Array.from({ length: 2000 }, (_, i) => 'word' + (i % 90)).join(' '); const counts = new Map();
     for (const word of text.split(' ')) { counts.set(word, (counts.get(word) ?? 0) + 1); }
     return [all.length, copy.length, [...counts].slice(0, 3), text.toUpperCase().replaceAll('WORD', 'w').length];`,
  ],
  [
    'functions made for each item',
    `const add = (a) => (b) => a + b; const compose = (...all) => (x) => all.reduce((value, f) => f(value), x);
     let sum = 0; for (let i = 0; i < 9000; i++) { sum += compose(add(i), (x) => x * 2, (x) => x - 1)(1); }
     const memo = {}; const fib = (n) => (n < 2 ? n : (memo[n] ??= fib(n - 1) + fib(n - 2)));
     const wait = async (x) => x; const waited = []; for (let i = 0; i < 500; i++) { waited.push(await wait(i)); };
     return [sum, fib(70), waited.length];`,
  ],
];

/** Ways to go through a list, each with the names of its rows */
const ITERATIONS: Array<[string, (list: string) => string]> = [
  ['for...of', (list) => `const names = []; for (const row of ${list}) { names.push(row.name); } return names;`],
  ['a spread', (list) => `return [...${list}].map((row) => row.name);`],
  ['a spread into a call', (list) => `return ((...rows) => rows.map((row) => row.name))(...${list});`],
  ['Array.from', (list) => `return Array.from(${list}, (row) => row.name);`],
  ['a rest element', (list) => `const [first, ...rows] = ${list}; return [first.name, rows.map((row) => row.name)];`],
  ['a parameter', (list) => `return (([first, ...rows]) => [first.name, rows.map((row) => row.name)])(${list});`],
  ['a pattern', (list) => `const [first, { name }] = ${list}; return [first.name, name];`],
  ['a Set', (list) => `return [...new Set(${list})].map((row) => row.name);`],
  [
    'entries',
    (list) => `const all = []; for (const [i, row] of ${list}.entries()) { all.push(i, row.name); } return all;`,
  ],
  ['values', (list) => `return [...${list}.values()].map((row) => row.name);`],
  ['its keys', (list) => `return [...${list}.keys()];`],
  ['a method', (list) => `return ${list}.map((row) => row.name);`],
];

const frozen = <T>(value: T): T => {
  const inside = value instanceof Map || value instanceof Set ? [...value.values()] : Object.values(value as object);
  for (const item of inside) if (typeof item === 'object' && item !== null) frozen(item);
  return Object.freeze(value);
};

const ofEngine = (code: string, globals: Record<string, unknown> = {}): Promise<unknown> =>
  (
    new Function(...Object.keys(globals), `return (async () => { ${code} })();`) as (
      ...all: unknown[]
    ) => Promise<unknown>
  )(...Object.values(globals));

describe('many steps', () => {
  describe.each(VMS)('%s', (_vm, vm) => {
    const run = async (code: string, options: CreateEnclaveOptions = {}) => {
      const enclave = new Enclave({ ...vm, ...options });
      try {
        return await enclave.run(code);
      } finally {
        enclave.dispose();
      }
    };

    it.each(PROGRAMS)('%s', async (_name, code) => {
      const expected = JSON.stringify(await ofEngine(code));

      for (const memoryLimit of [64 * 1024, 0]) {
        const result = await run(code, { preset: 'permissive', validate: false, memoryLimit });

        expect(result.error?.message).toBeUndefined();
        expect(JSON.stringify(result.value)).toBe(expected);
      }
    });

    it.each(ORDINARY)('with the default options: %s', async (_name, code) => {
      const result = await run(code, { maxSanitizeProperties: 100000 });

      expect(result.error?.message).toBeUndefined();
      expect(JSON.stringify(result.value)).toBe(JSON.stringify(await ofEngine(code)));
    });

    it('goes through a Map, a Set and bytes of the host like through its own', async () => {
      const ann = { id: 1 };
      const globals = { people: new Map([['ann', ann]]), team: new Set([ann]), bytes: new Uint8Array([7, 8]) };

      const result = await run(
        `const seen = []; for (const [name, person] of people) { seen.push(name, person.id); } for (const person of team) { seen.push(person.id); }
         const values = people.values(); const first = values.next(); const end = values.next();
         return [seen, first.value === people.get('ann'), [...team][0] === first.value, first.done, end.done, [...bytes], bytes.entries().toArray(),
           people.keys().map((key) => key.length).toArray(), new Map(people).size, Object.fromEntries(people).ann.id, Array.from(team.entries()).length];`,
        { globals },
      );

      expect(result.error?.message).toBeUndefined();
      expect(result.value).toEqual([
        ['ann', 1, 1],
        true,
        true,
        false,
        true,
        [7, 8],
        [
          [0, 7],
          [1, 8],
        ],
        [3],
        1,
        1,
        1,
      ]);
    });

    it.each(ITERATIONS)('goes through a frozen list of the host by %s', async (_way, code) => {
      const rows = () => [{ name: 'ann' }, { name: 'bob', tags: ['x'] }];
      const globals = {
        shallow: Object.freeze(rows()),
        deep: frozen(rows()),
        teams: frozen(new Map([['a', rows()]])),
      };
      const scripts = ['shallow', 'deep', 'list'].map(code);
      scripts[2] = `const list = teams.get('a'); ${scripts[2]}`;

      for (const script of scripts) {
        const expected = await ofEngine(script, globals);
        for (const options of [{}, { memoryLimit: 0 }]) {
          const result = await run(script, { ...options, globals });

          expect([script, result.error?.message]).toEqual([script, undefined]);
          expect(result.value).toEqual(expected);
        }
      }
    });

    it('goes through a frozen Map and a frozen Set of frozen objects', async () => {
      const ann = { name: 'ann' };
      const globals = { people: frozen(new Map([['a', ann]])), team: frozen(new Set([ann])) };
      const code = `const names = []; for (const [key, person] of people) { names.push(key, person.name); } for (const person of team) { names.push(person.name); }
        people.forEach((person) => names.push(person.name)); const [[key, ...others]] = people; const [first, ...none] = team;
        return [names, key, others[0].name, first.name, none, [...people.values()][0].name, [...team.entries()][0][1].name, new Map(people).size, Array.from(team).length];`;

      for (const options of [{}, { memoryLimit: 0 }]) {
        const result = await run(code, { ...options, globals });

        expect(result.error?.message).toBeUndefined();
        expect(result.value).toEqual(await ofEngine(code, globals));
      }
    });

    // (More items than a call takes arguments)
    it.each([
      ['a list', (items: string[]) => `const list = [${items.join(',\n')}]; return list.length;`, 150000],
      [
        'an object',
        (items: string[]) => `const o = {${items.map((i) => `k${i}: 1`).join(',\n')}}; return o.k149999;`,
        1,
      ],
      ['a switch', (items: string[]) => `switch (149999) {${items.map((i) => `case ${i}:`).join('\n')} return 5; }`, 5],
    ])('runs a script with 150,000 items in %s', async (_what, script, value) => {
      const items = Array.from({ length: 150000 }, (_, i) => String(i));
      const preScan: CreateEnclaveOptions['preScan'] = {
        preset: 'permissive',
        config: { maxInputSize: 1e7, maxLines: 1e6 },
      };

      const result = await run(script(items), { memoryLimit: 64 * 1024 * 1024, preScan });

      expect(result.error?.message).toBeUndefined();
      expect(result.value).toBe(value);
    });

    const WIDE: CreateEnclaveOptions = { validate: false, transform: false, securityLevel: 'PERMISSIVE' };

    it('joins a list by the `join` it has when its toString is called', async () => {
      const code = `async function __ag_main() {
        const list = Object.keys({ a: 1, b: 2 }); const seen = [list.toString()]; const toString = list.toString;
        Reflect.defineProperty(list, 'join', { value: () => 'mine', configurable: true }); seen.push(list.toString(), toString.call(list), String(list));
        Reflect.defineProperty(list, 'join', { value: 5, configurable: true }); seen.push(list.toString());
        Reflect.deleteProperty(list, 'join'); seen.push(list.toString()); return seen; }`;

      for (const memoryLimit of [64 * 1024, 0]) {
        const result = await run(code, { ...WIDE, memoryLimit });

        expect(result.error?.message).toBeUndefined();
        expect(result.value).toEqual(['a,b', 'mine', 'mine', 'mine', '[object Array]', 'a,b']);
      }
    });

    it('makes an error of what it is given', async () => {
      const code = `const error = (f) => { try { return f(); } catch (e) { return e.name; } }; const types = (list) => list.map((item) => typeof item);
        const one = new AggregateError([1n, 'b'], 5n); const two = AggregateError(new Set([1, 2])); class Mine extends AggregateError {} const mine = new Mine('ab', 'm');
        const out = [types(one.errors), one.message, two.errors, two.message, mine.errors, mine.message, mine.name, error(() => new AggregateError(5n)), error(() => new AggregateError()), new Error(5n).message, RangeError(6n, 7n).message];
        const log = []; const items = { get [Symbol.iterator]() { log.push('items'); return function* () { yield this === items; yield 2; }; } };
        out.push(new AggregateError(items, { toString: () => (log.push('message'), 'm') }).errors, log, new AggregateError('\\u{1F600}'.repeat(5000)).errors.length);
        const none = [{}, null, 5, { [Symbol.iterator]: 5 }, { [Symbol.iterator]: () => 5 }, { [Symbol.iterator]: () => ({ next: () => 5 }) }];
        out.push(none.map((errors) => error(() => new AggregateError(errors))));
        if (typeof SuppressedError === 'function') { const last = new SuppressedError(5n, 6n, 7n); out.push(types([last.error, last.suppressed]), last.message, types([SuppressedError(1n).error])); }
        return out;`;

      for (const memoryLimit of [64 * 1024, 0]) {
        const result = await run(`async function __ag_main() { ${code} }`, { ...WIDE, memoryLimit });

        expect(result.error?.message).toBeUndefined();
        expect(result.value).toEqual(await ofEngine(code));
      }
    });

    it('makes the text of a list of bytes, and buffers, as the engine does', async () => {
      const code = `const error = (f) => { try { return f(); } catch (e) { return e.name; } }; const bytes = new Uint8Array([1, 20, 255]);
        const shrinks = new ArrayBuffer(4, { maxByteLength: 8 }); const gone = new ArrayBuffer(4); const left = new Uint8Array(gone); gone.transfer();
        return [bytes.join(), bytes.join(''), bytes.join(null), bytes.join({ toString: () => '-' }), bytes.toString(), String(bytes), new Uint8Array(0).join(),
          new Float64Array([1.5, NaN, -0, Infinity]).join('|'), new BigInt64Array([1n, -5n]).join(), new Uint32Array([1234567, 1]).toLocaleString('de'),
          new Float64Array([0.5]).toLocaleString('en', { minimumFractionDigits: 3 }), new Uint8Array(shrinks).join({ toString() { shrinks.resize(2); return '-'; } }),
          error(() => bytes.join.call([1, 2])), error(() => bytes.join(Symbol('s'))), error(() => left.join()), bytes.join.name, bytes.join.length,
          ...[undefined, null, '12', 3.9, [5], { valueOf: () => 7 }].map((size) => new ArrayBuffer(size).byteLength), error(() => new ArrayBuffer(-1)), error(() => new ArrayBuffer(5n))];`;

      for (const memoryLimit of [64 * 1024, 0]) {
        const result = await run(`async function __ag_main() { ${code} }`, { ...WIDE, memoryLimit });

        expect(result.error?.message).toBeUndefined();
        expect(result.value).toEqual(await ofEngine(code));
      }
    });

    it('formats and cuts texts with Intl as the engine does', async () => {
      const code = `const error = (f) => { try { return f(); } catch (e) { return e.name; } }; const list = new Intl.ListFormat('en'); const number = new Intl.NumberFormat('en');
        const day = new Intl.DateTimeFormat('en', { timeZone: 'UTC' }); const words = new Intl.Segmenter('en', { granularity: 'word' }); const log = [];
        const items = { get [Symbol.iterator]() { log.push('items'); return function* () { try { yield 'a'; yield 5; } finally { log.push('closed'); } }; } };
        return [list.format(['a', 'b', 'c']), list.format(new Set('xy')), list.format(), list.formatToParts(['a', 'b']), error(() => list.format(items)), log, error(() => list.format(5)),
          number.format === number.format, [1, 2000.5].map(number.format), number.format(10n ** 20n), number.formatToParts(1234n), number.formatRange(1, 5000), number.format.name, number.format.length,
          day.format(0), day.formatToParts(0), new Intl.RelativeTimeFormat('en').format(-1, 'day'), new Intl.PluralRules('en').select(1), ['b', 'a'].sort(new Intl.Collator('en').compare),
          [...words.segment('one two')], words.segment({ toString: () => 'text' }).containing(1), words.segment('one').containing(5) === undefined, error(() => words.segment(Symbol('s'))),
          Intl.getCanonicalLocales(['EN-us', 'de']), new Intl.DisplayNames('en', { type: 'region' }).of('US'), String(new Intl.Locale('en-US').maximize())];`;

      for (const memoryLimit of [64 * 1024, 0]) {
        const result = await run(`async function __ag_main() { ${code} }`, { ...WIDE, memoryLimit });

        expect(result.error?.message).toBeUndefined();
        expect(result.value).toEqual(await ofEngine(code));
      }
    });

    it('answers a call that adds nothing to a collection as the engine does, however often it is made', async () => {
      const code = `const error = (f) => { try { f(); return 'none'; } catch (e) { return e.name; } }; const names = new Set();
        const weak = new WeakSet(); const keyed = new WeakMap(); const { add } = Set.prototype; const { set } = Map.prototype;
        const calls = [() => weak.add(1), () => keyed.set('a', 1), () => add.call({}, 1), () => set.call(new Set(), 1, 2)];
        for (let i = 0; i < 20000; i++) { names.add(error(calls[i % 4])); }
        weak.add(names); return [[...names], weak.has(names), weak.has(1), keyed.has('a')];`;

      for (const memoryLimit of [64 * 1024, 0]) {
        const result = await run(`async function __ag_main() { ${code} }`, { ...WIDE, memoryLimit });

        expect(result.error?.message).toBeUndefined();
        expect(result.value).toEqual([['TypeError'], true, false, false]);
      }
    });

    it.each(['STRICT', 'SECURE', 'STANDARD', 'PERMISSIVE'] as const)(
      'reads a member of a pattern under a key made at run time: %s',
      async (securityLevel) => {
        const options: CreateEnclaveOptions = { ...WIDE, realmGlobals: 'security-level', securityLevel };
        const code = `const exec = ['ex', 'ec'].join(''); const maker = ['constr', 'uctor'].join(''); const p = /a(b)/g;
          const Pattern = p[maker]; const made = new Pattern(12n, 'i'); const same = Pattern(made) === made; const { compile } = p;
          return [p[exec]('xab')[1], p.lastIndex, String(made), same, made instanceof RegExp, String(compile.call(p, 'c')), compile.length];`;
        for (const memoryLimit of [64 * 1024, 0]) {
          const result = await run(`async function __ag_main() { ${code} }`, { ...options, memoryLimit });

          expect(result.error?.message).toBeUndefined();
          expect(result.value).toEqual(['b', 3, '/12/i', true, true, '/c/', 2]);
        }
      },
    );

    it('makes the text of a BigInt, and of an object that answers with one, as the engine does', async () => {
      const code = `const asked = []; const big = 1234567890123456789012n;
        const values = { big: () => big, text: () => ({ toString() { asked.push('toString'); return big; } }),
          value: () => ({ toString: () => ({}), valueOf() { asked.push('valueOf'); return big; } }), own: () => ({ [Symbol.toPrimitive](hint) { asked.push(hint); return big; } }) };
        const uses = {
          parts: (v) => [''.slice.call(v, 1, 4), ''.substring.call(v, 18), ''.substr.call(v, -3, 2), ''.trim.call(v), ''.trimStart.call(v), ''.trimEnd.call(v), [0].map(''.trim, v)[0]],
          lists: (v) => [''.split.call(v, '5', 2), ''.match.call(v, /9./g), [...''.matchAll.call(v, /1(.)/g)].map((m) => m[1] + m.input.length)],
          keys: (v) => { const o = { [v]: 1 }; o[v] += 1; Reflect.set(o, v, o[big] + 1); return Object.entries(o); },
          errors: (v) => [new Error(v).message, new (class Own extends TypeError {})(v).message, new AggregateError([], v).message, Symbol(v).description, Symbol.keyFor(Symbol.for(v))],
          patterns: (v) => [new RegExp(v).source, RegExp(v, 'g').flags, /x/.compile(v).source, /5(.)/.exec(v).input, /1/g[Symbol.replace](v, '-'), /5/[Symbol.split](v).length],
          functions: (v) => { const got = []; const own = /5/; own.exec = (t) => { got.push(typeof t + t.length); return null; };
            const parts = [''.replace.call(v, /5./, (...a) => a.join()), String(big).replace(v, (m) => m.length), ''.replaceAll.call(v, '9', (m, at) => at)];
            return [...parts, own.test(v), ''.search.call(v, own), ''.replace.call(v, own, ''), ''.search.call(v, /5/), ''.search.call(v, '9'), /9/.test(v), ...got]; },
          texts: (v) => [String(new String(v)), 'axb'.replace('x', v), 'a'.concat(v).length, [1, 2].join(v).length],
        };
        const out = {}; for (const u in uses) for (const v in values) { asked.length = 0; out[u + ' ' + v] = [uses[u](values[v]()), asked.join()]; }
        return out;`;
      const [counted, free] = await Promise.all(
        [1024 * 1024, 0].map((memoryLimit) => run(`async function __ag_main() { ${code} }`, { ...WIDE, memoryLimit })),
      );

      expect(counted.error?.message).toBeUndefined();
      expect(counted.value).toEqual(free.value);
      expect(counted.value).toMatchObject({
        'parts own': [
          ['234', '9012', '01', ...Array(4).fill('1234567890123456789012')],
          Array(7).fill('string').join(),
        ],
        'keys big': [[['1234567890123456789012', 3]], ''],
        'functions big': [
          ['123456,4,12345678901234567890127890123456789012', '22', '12345678801234567818012', false, -1]
            .concat(['1234567890123456789012', 4, 8, true] as never[])
            .concat(Array(3).fill('string22')),
          '',
        ],
        'errors text': [Array(5).fill('1234567890123456789012'), Array(5).fill('toString').join()],
      });
    });

    it('asks a pattern for its flags once in `match`, in a long text too', async () => {
      const code = `const found = [];
        for (const text of ['a1b1', 'a1b1'.padEnd(140000)]) for (const find of [(p, t) => t.match(p), (p, t) => p[Symbol.match](t)]) {
          let asked = 0; const first = () => asked++ === 0;
          class Own extends RegExp { get flags() { return first() ? '' : 'g'; } get global() { return !first(); } }
          const match = find(new Own('1', 'g'), text); found.push([match.length, match.index, asked]);
        }
        return found;`;
      const [counted, free] = await Promise.all(
        [1024 * 1024, 0].map((memoryLimit) => run(`async function __ag_main() { ${code} }`, { ...WIDE, memoryLimit })),
      );

      expect(counted.error?.message).toBeUndefined();
      expect(counted.value).toEqual(free.value);
      expect(counted.value).toEqual(Array(4).fill([1, 1, 1]));
    });

    it('makes a pattern of an object that says it is one, or answers with it, as the engine does', async () => {
      const code = `const C = /x/.constructor; const key = ['constr', 'uctor'].join(''); const Pattern = /x/[key];
        const like = { [Symbol.match]: true, constructor: C, source: 'a.', flags: 'i' };
        return [Pattern(like) === like, String(Pattern(like, 'g')), String(new Pattern(like)), String(/x/.compile(/b/g))];`;
      for (const memoryLimit of [1024 * 1024, 0]) {
        const result = await run(`async function __ag_main() { ${code} }`, { ...WIDE, memoryLimit });

        expect(result.error?.message).toBeUndefined();
        expect(result.value).toEqual([true, '/a./g', '/a./i', '/b/g']);
      }
    });

    it('takes a symbol, and the prototype of patterns, for a pattern as the engine does', async () => {
      const code = `const found = []; let reads = 0; const key = ['constr', 'uctor'].join(''); const Pattern = /x/[key];
        Reflect.defineProperty(Symbol.prototype, Symbol.matchAll, { configurable: true, get() { return reads++ === 0 ? undefined : () => 'own'; } });
        try { found.push('a'.matchAll(Symbol())); } catch (error) { found.push(error.name); }
        const proto = Pattern.prototype; proto[Symbol.match] = undefined; const other = /b/;
        return [...found, Pattern(proto) === proto, String(Pattern(proto)), Pattern(other) === other];`;
      for (const memoryLimit of [1024 * 1024, 0]) {
        const result = await run(`async function __ag_main() { ${code} }`, { ...WIDE, memoryLimit });

        expect(result.error?.message).toBeUndefined();
        expect(result.value).toEqual(['TypeError', false, String.raw`/\/(?:)\//`, true]);
      }
    });

    it('writes a member under the symbol an object answers with', async () => {
      const code = `const key = Symbol('key'); const o = {}; const at = { [Symbol.toPrimitive]: () => key };
        o[at] = 1; o[at] += 1; return [o[key], Object.keys(o).length];`;
      for (const memoryLimit of [1024 * 1024, 0]) {
        const result = await run(`async function __ag_main() { ${code} }`, { ...WIDE, memoryLimit });

        expect(result.error?.message).toBeUndefined();
        expect(result.value).toEqual([2, 0]);
      }
    });

    it('goes on with the built-ins a script holds after the script deleted their names', async () => {
      const code = `const { parse } = JSON; const { from } = Array; const P = Promise; const key = ['ex', 'ec'].join('');
        for (const name of ['JSON', 'Array', 'Promise', 'Reflect', 'Symbol', 'RegExp']) { try { delete globalThis[name]; } catch { /* it stays */ } }
        return [parse('[1,[2]]', (k, v) => v), from({ length: 2 }, (x, i) => i), await P.all([1, 2]), /b/[key]('ab').index, [...'ab']];`;
      for (const memoryLimit of [1024 * 1024, 0]) {
        const result = await run(`async function __ag_main() { ${code} }`, { ...WIDE, memoryLimit });

        expect(result.error?.message).toBeUndefined();
        expect(result.value).toEqual([[1, [2]], [0, 1], [1, 2], 1, ['a', 'b']]);
      }
    });

    it('counts a match once, however the script came to `exec`', async () => {
      const calls = 'for (let i = 0; i < 25000; i++) { n = n + p.exec("ab").length; } return n;';
      for (const read of ['', "const key = ['ex', 'ec'].join(''); p[key]('ab');"]) {
        const code = `const p = /a(b)/; let n = 0; ${read} ${calls}`;
        const result = await run(code, { validate: false, memoryLimit: 64 * 1024, maxIterations: 1e6 });

        expect(result.error?.message).toBeUndefined();
        expect(result.value).toBe(50000);
      }
    });

    it.each(['Error', 'RangeError', 'URIError', 'String', 'BigInt', 'Symbol', 'decodeURI', 'Array', 'escape'])(
      'hands over a value of the host that has the name of a built-in, and goes on with its own: %s',
      async (name) => {
        const code = `let refusal = '';
          try { await callTool('missing', {}); } catch (e) { refusal = e.message; }
          return [${name}.of, await callTool('read', {}), [1, 2].join('-'), refusal];`;
        const toolHandler = async (tool: string) => {
          if (tool === 'missing') throw new Error('no such file');
          return 'read';
        };
        for (const memoryLimit of [1024 * 1024, 0]) {
          const result = await run(code, { memoryLimit, toolHandler, globals: { [name]: { of: 'the host' } } });

          expect(result.error?.message).toBeUndefined();
          expect(result.value).toEqual(['the host', 'read', '1-2', expect.stringContaining('no such file')]);
        }
      },
    );

    it('reads a method of a value of the host as the same function each time', async () => {
      const result = await run('return [Math.max === Math.max, names.slice === names.slice, names.at(0)];', {
        globals: { names: ['a'] },
      });

      expect(result.value).toEqual([true, true, 'a']);
    });
  });
});
