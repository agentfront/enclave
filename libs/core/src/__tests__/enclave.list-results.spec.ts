/**
 * What scripts get from the methods that make lists and texts: the results the language describes, for a list of
 * the script, of `Object.keys`, of a tool and of `globals`; and that a copy of a list costs nothing of `memoryLimit`.
 */

import { Enclave } from '../enclave';
import type { CreateEnclaveOptions, ExecutionResult } from '../types';

jest.setTimeout(30000);

const VMS = [
  { name: 'double VM', doubleVm: { enabled: true } },
  { name: 'single VM', doubleVm: { enabled: false } },
] as const;

async function run(script: string, options: CreateEnclaveOptions): Promise<ExecutionResult<unknown>> {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const enclave = new Enclave({
    globals: {
      items: ['a', 'b', 'c'],
      records: [{ id: 1 }, { id: 2 }],
      lookup: new Map([['k', 1]]),
      nested: [1, [2, [3]]],
      amounts: [1234.5, [6, 7]],
    },
    toolHandler: async () => ['a', 'b', 'c'],
    ...options,
  });
  try {
    return await enclave.run(options.preset ? `async function __ag_main() { ${script} }` : script);
  } finally {
    enclave.dispose();
    warn.mockRestore();
  }
}

/** The value a script returns */
async function valueOf(script: string, options: CreateEnclaveOptions): Promise<unknown> {
  const result = await run(script, options);
  expect(result.error?.message).toBeUndefined();
  return result.value;
}

describe.each(VMS)('lists in a script, $name', ({ doubleVm }) => {
  const SOURCES = [
    ['a list of the script', `const list = ['a', 'b', 'c'];`],
    ['a list of Object.keys', `const list = Object.keys({ a: 1, b: 2, c: 3 });`],
    ['a list a tool returned', `const list = await callTool('letters', {});`],
    ['a list from globals', `const list = items;`],
  ];

  it.each(SOURCES)('%s: the methods that make a list or a text of it', async (_name, source) => {
    const value = await valueOf(
      `${source}
       const seen = [];
       const doubled = list.flatMap((item, index, all) => { seen.push(all === list); return [item, index]; });
       return {
         concat: list.concat(['d'], 'e', [['f']]),
         flatMap: doubled,
         seen,
         flat: list.map((item) => [item, [item]]).flat(),
         toSpliced: list.toSpliced(1, 1, 'x', 'y'),
         join: [list.join(), list.join('-'), list.join(''), list.join(undefined)],
         text: [list.toString(), String(list), \`\${list}\`, list.toLocaleString()],
         toArray: [list.values().toArray(), list.keys().toArray(), list.entries().toArray()],
         helpers: list.values().map((item) => item + item).filter((item) => item !== 'bb').toArray(),
         unchanged: [...list],
       };`,
      { doubleVm },
    );

    expect(value).toEqual({
      concat: ['a', 'b', 'c', 'd', 'e', ['f']],
      flatMap: ['a', 0, 'b', 1, 'c', 2],
      seen: [true, true, true],
      flat: ['a', ['a'], 'b', ['b'], 'c', ['c']],
      toSpliced: ['a', 'x', 'y', 'c'],
      join: ['a,b,c', 'a-b-c', 'abc', 'a,b,c'],
      text: ['a,b,c', 'a,b,c', 'a,b,c', 'a,b,c'],
      toArray: [
        ['a', 'b', 'c'],
        [0, 1, 2],
        [
          [0, 'a'],
          [1, 'b'],
          [2, 'c'],
        ],
      ],
      helpers: ['aa', 'cc'],
      unchanged: ['a', 'b', 'c'],
    });
  });

  it('a list of Object.keys and one of a tool can be changed in place', async () => {
    const value = await valueOf(
      `const keys = Object.keys({ a: 1, b: 2 });
       const letters = await callTool('letters', {});
       const lengths = [keys.push('c', 'd'), keys.unshift('_'), letters.push('d')];
       const removed = keys.splice(1, 2, 'x');
       return { lengths, removed, keys, letters };`,
      { doubleVm },
    );

    expect(value).toEqual({
      lengths: [4, 5, 4],
      removed: ['a', 'b'],
      keys: ['_', 'x', 'c', 'd'],
      letters: ['a', 'b', 'c', 'd'],
    });
  });

  it('an object of the script that is added to a list is found again', async () => {
    const value = await valueOf(
      `const list = await callTool('letters', {});
       const mine = { id: 1 };
       list.push(mine);
       return [
         list.includes(mine), list.concat([]).includes(mine), list.toSpliced(0, 3).includes(mine),
         list.flatMap((item) => [item === mine]), list.values().toArray().indexOf(mine),
       ];`,
      { doubleVm },
    );

    expect(value).toEqual([true, true, true, [false, false, false, true], 3]);
  });

  it('a list that holds itself has a text, and holes stay holes', async () => {
    const value = await valueOf(
      `const letters = await callTool('letters', {});
       letters.push(letters);
       const sparse = Object.keys({ a: 1 });
       sparse.length = 3;
       return { text: letters.join('-'), holes: [sparse.concat(['b']).length, 1 in sparse.concat(['b']), sparse.flat()] };`,
      { doubleVm },
    );

    expect(value).toEqual({ text: 'a-b-c-', holes: [4, false, ['a']] });
  });

  it.each([
    ['a list of the script', `['a', 'b', 'c']`],
    ['a list of Object.keys', `Object.keys({ a: 1, b: 2, c: 3 })`],
    ['a list a tool returned', `await callTool('letters', {})`],
  ])('%s: what is changed in the list while a method works through it', async (_name, list) => {
    const value = await valueOf(
      `const mapped = async (change) => {
         const list = ${list};
         const seen = [];
         const made = list.flatMap((item, index) => {
           seen.push(index);
           if (index === 0) { change(list); }
           return [item];
         });
         return { made, seen };
       };
       const text = async (method) => {
         const list = ${list};
         const first = () => { list[1] = 'changed'; return 'first'; };
         list[0] = { toString: first, toLocaleString: first };
         return method(list);
       };
       return {
         changed: await mapped((all) => { all[1] = 'changed'; }),
         shorter: await mapped((all) => { all.length = 1; }),
         longer: await mapped((all) => { all.push('more'); }),
         join: await text((all) => all.join('-')),
         toString: await text((all) => all.toString()),
         toLocaleString: await text((all) => all.toLocaleString()),
       };`,
      { doubleVm },
    );

    expect(value).toEqual({
      changed: { made: ['a', 'changed', 'c'], seen: [0, 1, 2] },
      shorter: { made: ['a'], seen: [0] },
      longer: { made: ['a', 'b', 'c'], seen: [0, 1, 2] },
      join: 'first-changed-c',
      toString: 'first,changed,c',
      toLocaleString: 'first,changed,c',
    });
  });

  it('holes of a list of Object.keys are passed over, and one that is filled in time is not', async () => {
    const value = await valueOf(
      `const mapped = (change) => {
         const list = Object.keys({ a: 1 });
         list.length = 4;
         return list.flatMap((item, index) => { if (index === 0) { change(list); } return [item, index]; });
       };
       return [mapped(() => undefined), mapped((all) => { all[2] = 'c'; })];`,
      { doubleVm },
    );

    expect(value).toEqual([
      ['a', 0],
      ['a', 0, 'c', 2],
    ]);
  });

  it('a list made of a list a tool returned holds the same items', async () => {
    const value = await valueOf(
      `const rows = await callTool('rows', {});
       const seen = rows.flatMap((row, index, all) => [row === rows[index], all === rows]);
       const made = {
         concat: rows.concat([]), flat: rows.flat(), flatMap: rows.flatMap((row) => [row]),
         toSpliced: rows.toSpliced(1, 1), toArray: rows.values().toArray(),
         helpers: rows.values().map((row) => row).toArray(), entries: rows.entries().toArray()[0].slice(1),
       };
       return {
         seen,
         made: Object.keys(made).map((name) => [name, made[name][0] === rows[0], made[name][0].id]),
       };`,
      { doubleVm, toolHandler: async () => [{ id: 1 }, { id: 2 }] },
    );

    expect(value).toEqual({
      seen: [true, true, true, true],
      made: ['concat', 'flat', 'flatMap', 'toSpliced', 'toArray', 'helpers', 'entries'].map((name) => [name, true, 1]),
    });
  });

  it('the methods of a list a tool returned take the arguments the language describes', async () => {
    const value = await valueOf(
      `const list = await callTool('numbers', {});
       const nested = await callTool('nested', {});
       return {
         thisArg: list.flatMap(function (item) { return [item * this.by]; }, { by: 2 }),
         locale: list.toLocaleString('de-DE', { minimumFractionDigits: 2 }),
         depths: [0, 1, 2].map((depth) => nested.flat(depth)),
         methods: ['concat', 'flat', 'flatMap', 'toSpliced', 'join', 'toString', 'toLocaleString', 'push', 'splice']
           .map((name) => [list[name].name, list[name].length]),
         iterator: [list.values().toArray.name, list.values().toArray.length],
       };`,
      {
        doubleVm,
        preset: 'permissive',
        toolHandler: async (tool) => (tool === 'numbers' ? [1234.5, 6] : [1, [2, [3]]]),
      },
    );

    expect(value).toEqual({
      thisArg: [2469, 12],
      locale: '1.234,50,6,00',
      depths: [
        [1, [2, [3]]],
        [1, 2, [3]],
        [1, 2, 3],
      ],
      methods: [
        ['concat', 1],
        ['flat', 0],
        ['flatMap', 1],
        ['toSpliced', 2],
        ['join', 1],
        ['toString', 0],
        ['toLocaleString', 0],
        ['push', 1],
        ['splice', 2],
      ],
      iterator: ['toArray', 0],
    });
  });

  it('toString of a list asks the join method the list has', async () => {
    const value = await valueOf(
      `const list = Object.keys({ a: 1, b: 2 });
       Reflect.defineProperty(list, 'join', { value: () => 'joined', configurable: true });
       return [list.toString(), String(list)];`,
      { doubleVm, preset: 'permissive', validate: false, transform: false },
    );

    expect(value).toEqual(['joined', 'joined']);
  });

  it('match with a global pattern, on a long text', async () => {
    const value = await valueOf(
      `const used = /b/g;
       used.lastIndex = long.length - 1;
       return {
         all: [long.match(used), used.lastIndex],
         sticky: long.match(/a/gy),
         empty: long.match(/(?=b)/g),
         pairs: long.match(/(?=\\u{1f600})/gu),
         groups: long.match(/(?<letter>b)/g),
         none: long.match(/z/g),
       };`,
      { doubleVm, preset: 'permissive', memoryLimit: 64 * 1024, globals: { long: `aa${'c'.repeat(8900)}b😀bb😀` } },
    );

    expect(value).toEqual({
      all: [['b', 'b', 'b'], 0],
      sticky: ['a', 'a'],
      empty: ['', '', ''],
      pairs: ['', ''],
      groups: ['b', 'b', 'b'],
      none: null,
    });
  });

  it('a list made of a list from globals holds the same items', async () => {
    const value = await valueOf(
      `const more = records.concat([{ id: 3 }]);
       const same = [more[0], records.flat()[0], records.toSpliced(1, 1)[0], records.values().toArray()[0]];
       return {
         ids: more.map((record) => record.id),
         same: same.map((record) => record === records[0]),
         records: records.length,
         entries: lookup.entries().toArray(),
         flat: [nested.flat(), nested.flat(2)],
         called: [records.concat.call(records, 'x').length, items.join.apply(items, ['+'])],
         locale: amounts.toLocaleString('de-DE', { minimumFractionDigits: 2 }),
       };`,
      { doubleVm },
    );

    expect(value).toEqual({
      ids: [1, 2, 3],
      same: [true, true, true, true],
      records: 2,
      entries: [['k', 1]],
      flat: [
        [1, 2, [3]],
        [1, 2, 3],
      ],
      called: [3, 'a+b+c'],
      locale: '1.234,50,6,00,7,00',
    });
  });

  it('toArray reads an iterator to its end, and match gives every match of a global pattern', async () => {
    const value = await valueOf(
      `const log = [];
       function* numbers() { try { yield 1; yield 2; } finally { log.push('end'); } }
       const failing = [1, 2].values().map((item) => { if (item === 2) throw new Error('second'); return item; });
       let caught;
       try { failing.toArray(); } catch (error) { caught = error.message; }
       const used = [1, 2, 3].values();
       used.next();
       return {
         all: numbers().toArray(),
         log,
         caught,
         rest: [used.toArray(), used.toArray()],
         matches: ['a1b22'.match(/[0-9]+/g), 'ab'.match(/[0-9]/g), 'ab'.match(/(?:)/g), 'k=v'.match(/(.)=(.)/)[2]],
         all2: 'a1b22'.matchAll(/[0-9]+/g).toArray().map((match) => match.index),
       };`,
      { doubleVm, preset: 'permissive' },
    );

    expect(value).toEqual({
      all: [1, 2],
      log: ['end'],
      caught: 'second',
      rest: [[2, 3], []],
      matches: [['1', '22'], null, ['', '', ''], 'v'],
      all2: [1, 3],
    });
  });

  it('the characters of a text, and a text of pieces', async () => {
    const value = await valueOf(
      `return {
         keys: Object.keys('abc'),
         values: Object.values(new String('abc')),
         entries: Object.entries('ab'),
         names: Object.getOwnPropertyNames('ab'),
         object: Object.keys({ a: 1, length: 2 }),
         slice: [].slice.call('abc', 1),
         spliced: [].toSpliced.call('abc', 1, 1),
         raw: String.raw({ raw: ['a', 'b', 'c'] }, 1, 2, 3),
         repeated: [Object('ab').repeat(2), Object('ab').length, typeof Object(1)],
         functions: [Object.keys, Object.values, Object.entries, Object.getOwnPropertyNames, String.raw, [].concat]
           .map((method) => [method.name, method.length]),
       };`,
      { doubleVm },
    );

    expect(value).toEqual({
      keys: ['0', '1', '2'],
      values: ['a', 'b', 'c'],
      entries: [
        ['0', 'a'],
        ['1', 'b'],
      ],
      names: ['0', '1', 'length'],
      object: ['a', 'length'],
      slice: ['b', 'c'],
      spliced: ['a', 'c'],
      raw: 'a1b2c',
      repeated: ['abab', 2, 'object'],
      functions: [
        ['keys', 1],
        ['values', 1],
        ['entries', 1],
        ['getOwnPropertyNames', 1],
        ['raw', 1],
        ['concat', 1],
      ],
    });
  });

  it('the objects that Object() makes of a text or a number, and Object.create() of an object', async () => {
    const value = await valueOf(
      `const made = [Object('a-b'), Object(5), Object(Object('a')), Object('a-b').split('-'), Object.create({ id: 1 })];
       const seen = [];
       const back = made.map((value) => {
         const note = function () { seen.push(this === value); };
         value.note = note;
         value.note();
         return value.note === note;
       });
       const text = Object('a-b');
       return {
         seen,
         back,
         instances: [text instanceof String, Object(5) instanceof Number],
         json: JSON.stringify({ text, number: Object(5) }),
         used: [text + 'c', Object(5) + 1, Object(text) === text],
       };`,
      { doubleVm, preset: 'standard' },
    );

    expect(value).toEqual({
      seen: [true, true, true, true, true],
      back: [true, true, true, true, true],
      instances: [true, true],
      json: '{"text":"a-b","number":5}',
      used: ['a-bc', 6, true],
    });
  });

  it.each([
    ['slice', 'list.slice()'],
    ['map', 'list.map((item) => item)'],
    ['filter', 'list.filter(() => true)'],
    ['toSorted', 'list.toSorted()'],
    ['toReversed', 'list.toReversed()'],
    ['a spread of one list', '[...list]'],
    ['concat without arguments', 'list.concat()'],
    ['flat of a flat list', 'list.flat()'],
    ['toSpliced that inserts nothing', 'list.toSpliced(0, 1)'],
  ])('%s costs nothing, whoever made the list', async (_name, copy) => {
    const names = Array.from({ length: 400 }, (_, i) => `n${i}`);
    const sources = [
      `const list = Array(500).fill('x');`,
      `const list = Object.keys(await callTool('object', {}));`,
      `const list = await callTool('list', {});`,
      `const list = names;`,
    ];
    const options: CreateEnclaveOptions = {
      doubleVm,
      memoryLimit: 64 * 1024,
      globals: { names },
      toolHandler: async (tool) =>
        tool === 'list' ? names.slice() : Object.fromEntries(names.map((name) => [name, 1])),
    };
    for (const source of sources) {
      const without = await run(`${source} return list.length > 0;`, options);
      const copied = await run(
        `${source} for (let i = 0; i < 40; i++) { ${copy}; } return ${copy}.length > 0;`,
        options,
      );

      expect([source, copied.error?.message, copied.value]).toEqual([source, undefined, true]);
      expect([source, copied.stats.memoryUsage]).toEqual([source, without.stats.memoryUsage]);
    }
  });
});
