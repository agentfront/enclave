/**
 * What a built-in reads of a list or an iterator a script gives it (the languages of `toLocaleString`, the texts of
 * `String.raw`, the groups an `exec` of the script answers with, the items of a new Set), and when: as the engine
 * does it, with a memory limit and without one. And what it makes of long texts and many sources.
 */

import * as vm from 'node:vm';
import { Enclave } from '../enclave';

jest.setTimeout(60000);

/** Every read of a list is noted, and every conversion of an item to a text */
const HELPERS = `
  const log = [];
  const say = (text) => { log.push(text); };
  const text = (value) => ({ toString() { say('text ' + value); return value; } });
  const noted = (source) => {
    const answer = {};
    for (const key of Reflect.ownKeys(source)) {
      Reflect.defineProperty(answer, key, { get() { say('get ' + key); return source[key]; } });
    }
    return answer;
  };
  const answers = (flags, answer) => {
    const pattern = new RegExp('X', flags);
    let isAsked = false;
    pattern.exec = function () {
      say('exec');
      this.lastIndex = isAsked ? 0 : 2;
      const given = isAsked ? null : noted(answer);
      isAsked = true;
      return given;
    };
    return pattern;
  };
  const steps = (items) => ({
    [Symbol.iterator]() {
      say('iterator');
      let at = 0;
      return {
        next() { say('next'); return at < items.length ? { done: false, value: items[at++] } : { done: true, value: undefined }; },
        return() { say('return'); return {}; }
      };
    }
  });`;

const LISTS = {
  'two items': `noted({ length: 2, 0: text('de'), 1: text('en') })`,
  'a hole': `noted({ length: 3, 0: text('de'), 2: text('en') })`,
  'a length that is an object': `noted({ length: { valueOf() { say('length'); return 1; } }, 0: text('de'), 1: text('en') })`,
  'an array': `[text('de'), , text('en')]`,
  'an item that is no text': `noted({ length: 2, 0: 5, 1: text('en') })`,
  'no list': `text('de')`,
};

const USES = {
  toLocaleString: '(1234.5).toLocaleString(list)',
  localeCompare: `'a'.localeCompare('b', list)`,
  'Intl.getCanonicalLocales': 'Intl.getCanonicalLocales(list).join()',
  supportedLocalesOf: 'Intl.NumberFormat.supportedLocalesOf(list).join()',
  'an Intl constructor': 'new Intl.Collator(list).resolvedOptions().locale',
  'String.raw': `String.raw({ raw: list }, text('one'), text('two'))`,
};

const GROUPS = {
  'all groups': `{ length: 3, 0: text('X'), 1: text('a'), 2: undefined, index: text('1'), groups: undefined }`,
  'no length': `{ 0: 'X', index: 1 }`,
};

const PATTERN_USES = {
  replace: `'aXbX'.replace(answers('g', ANSWER), '[$1$2]')`,
  'replace, with a function': `'aXbX'.replace(answers('', ANSWER), (...given) => String(given.length))`,
  split: `'aXbX'.split(answers('', ANSWER)).join()`,
};

const SOURCES = {
  'steps of the script': `steps([['a', 1], ['b', 2], ['a', 3]])`,
  'a generator': `(function* () { try { yield ['a', 1]; yield ['b', 2]; } finally { say('closed'); } })()`,
  'a list': `[['a', 1], ['b', 2]]`,
  'a list with an iterator of its own': `new (class extends Array { [Symbol.iterator]() { return steps([['b', 2]])[Symbol.iterator](); } })(3)`,
  'a map': `new Map([['a', 1], ['b', 2]])`,
  'no pairs': `steps(['ab', 'cd'])`,
  'no iterator': `{ a: 1 }`,
};

const ITERATIONS = {
  'new Set': '[...new Set(source)].join()',
  'new Map': '[...new Map(source)].join()',
  'a class of its own': `new (class extends Set { add(item) { say('add'); return super.add(String(item)); } })(source).size`,
  'an add that fails': `new (class extends Set { add(item) { throw new RangeError('no'); } })(source).size`,
  'Object.fromEntries': 'JSON.stringify(Object.fromEntries(source))',
  'Array.from': 'Array.from(source, (item, at) => at + String(item)).join()',
  'a callback that fails': `Array.from(source, () => { throw new RangeError('no'); })`,
  'a spread': '[0, ...source].join()',
  arguments: 'String.fromCharCode(...source).length',
  'the rest of a list': '(() => { const [first, ...rest] = source; return first + ":" + rest; })()',
  'a pattern without a rest': '(() => { const [first] = source; return first; })()',
};

/** Texts and copies that take many steps */
const LARGE = {
  'the last place of a long text': `('ab'.repeat(30000) + 'c').lastIndexOf('ab'.repeat(15000))`,
  'the last place up to another one': `('ab'.repeat(30000) + 'c').lastIndexOf('ab'.repeat(15000), 1001)`,
  'the last place of what is not there': `('ab'.repeat(30000)).lastIndexOf('c' + 'ab'.repeat(15000))`,
  'copies of many sources': `Object.entries(Object.assign({ z: 0 }, ...Array.from({ length: 300 }, (_, i) => ({ ['k' + (i % 7)]: i })), null, 'xy')).join()`,
  'long texts in order': `Array.from({ length: 50 }, (_, i) => 'x'.repeat(2000) + ((i * 7) % 50)).sort().map((item) => item.slice(2000)).join()`,
  'marks of an accent': `[('e' + '\\u0301'.repeat(20) + '\\u0327').normalize('NFC').length, 'e\\u0301'.localeCompare('\\u00e9'), ['z', '\\u00e9', 'e'].sort(new Intl.Collator('en').compare).join()].join()`,
};

/** Lists the engine makes of lists, and a pattern nothing can be written to */
const PLAIN: Record<string, string> = {
  'flat of plain lists': `[1, , 3, [4, , 5], [[6]], 'ab', { length: 2 }].flat().map(String)`,
  'flat of a class': `(() => {
    class Own extends Array {}
    const made = Own.from([1, [2, 3]]).flat();
    return [made.length, [0, Own.from([4, 5])].flat()];
  })()`,
  'flat with a depth': `[0, 1, 2, '1', Infinity].map((depth) => [1, [2, [3, [4]]]].flat(depth).length)`,
  'flat of a list with getters': `[0, noted([1, 2])].flat().concat([[noted({ 0: 5, 1: 6 })]].flat()[0][1])`,
  'flatMap and what the callback is given': `(() => {
    const list = [1, , 3];
    return list.flatMap(function (item, at, all) { return [item, at, all === list, this.a, [[at]]]; }, { a: 7 });
  })()`,
  'flatMap that changes its list': `(() => {
    const list = [1, 2, 3];
    return list.flatMap((item) => { list.pop(); list.push(9); return item; });
  })()`,
  'a frozen pattern with an exec of its own': `(() => {
    const pattern = /b/;
    pattern.exec = () => null;
    Object.freeze(pattern);
    return ['abc'.replace(pattern, 'x'), 'abc'.search(/b/), String('abc'.match(pattern)), pattern.test('abc')];
  })()`,
  'a frozen pattern with a constructor of its own': `(() => {
    const pattern = /b/;
    pattern.constructor = undefined;
    return 'abcbd'.split(Object.freeze(pattern));
  })()`,
};

/** What is read when one part can change another, and what is refused before anything is read */
const LIST = `noted({ length: 1, 0: 'a' })`;
const ORDER: Record<string, string> = {
  'concat of a list with a getter that changes the one before it': `(() => {
    const first = [1];
    const second = [2];
    Reflect.defineProperty(second, 0, { get() { say('get 0'); first[0] = 9; return 2; }, configurable: true });
    return first.concat(second, [3]);
  })()`,
  'concat of a list with a getter that changes the one after it': `(() => {
    const first = [1];
    const last = [3];
    Reflect.defineProperty(first, 0, { get() { say('get 0'); last[0] = 9; return 1; }, configurable: true });
    return [0].concat(first, last);
  })()`,
  'Reflect.apply of no function': `Reflect.apply({}, null, ${LIST})`,
  'apply of no function': `Function.prototype.apply.call({}, null, ${LIST})`,
  'Reflect.construct of no constructor': `Reflect.construct(() => 1, ${LIST})`,
  'Reflect.construct for no constructor': `Reflect.construct(Array, ${LIST}, () => 1)`,
  'Reflect.construct': `Reflect.construct(Array, ${LIST}, Map) instanceof Map`,
};

const PROGRAMS = [
  ...Object.entries(USES).flatMap(([use, code]) =>
    Object.entries(LISTS).map(([list, made]) => [`${use}, ${list}`, `const list = ${made};`, code]),
  ),
  ...Object.entries(PATTERN_USES).flatMap(([use, code]) =>
    Object.entries(GROUPS).map(([groups, made]) => [`${use}, ${groups}`, '', code.replace('ANSWER', made)]),
  ),
  ...Object.entries(ITERATIONS).flatMap(([use, code]) =>
    Object.entries(SOURCES).map(([source, made]) => [`${use}, ${source}`, `const source = ${made};`, code]),
  ),
  ...Object.entries({ ...LARGE, ...PLAIN, ...ORDER }).map(([what, code]) => [what, '', code]),
];

describe.each([
  ['double VM', { enabled: true }],
  ['single VM', { enabled: false }],
])('what a built-in is given, %s', (_vm, doubleVm) => {
  it.each([
    ['with a memory limit', 1024 * 1024],
    ['without a memory limit', 0],
  ])('%s: reads, conversions and failures as in the engine', async (_limit, memoryLimit) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const enclave = new Enclave({
      doubleVm,
      memoryLimit,
      validate: false,
      transform: false,
      securityLevel: 'PERMISSIVE',
    });
    try {
      for (const [name, before, use] of PROGRAMS) {
        const body = `${HELPERS} ${before}
          let answer;
          try { answer = String(${use}); } catch (error) { answer = error.name; }
          return answer + ' <- ' + log.join(', ');`;
        const inTheEngine = vm.runInNewContext(`(() => { ${body} })()`);
        const result = await enclave.run(`async function __ag_main() { ${body} }`);
        expect([name, result.error?.message ?? result.value]).toEqual([name, inTheEngine]);
      }
    } finally {
      enclave.dispose();
      warn.mockRestore();
    }
  });

  it.each([
    ['with a memory limit', 1024 * 1024, /^Memory limit exceeded/],
    ['without a memory limit', 0, /^Invalid array length$/],
  ])('%s: more arguments than there can be are refused before one is read', async (_limit, memoryLimit, refusal) => {
    const enclave = new Enclave({ doubleVm, memoryLimit, preset: 'permissive', timeout: 20000 });
    try {
      const result = await enclave.run(`
        let reads = 0;
        const list = { length: 4e9, get 0() { reads++; return 1; } };
        let message = '';
        try { Math.max.apply(null, list); } catch (error) { message = error.message; }
        return { reads, message };
      `);
      // (A script that caught the refusal of the memory limit does not go on)
      if (!result.success) expect(result.error?.message).toMatch(refusal);
      else expect(result.value).toEqual({ reads: 0, message: expect.stringMatching(refusal) });
    } finally {
      enclave.dispose();
    }
  });
});
