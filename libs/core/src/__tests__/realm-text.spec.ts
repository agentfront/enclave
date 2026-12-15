/**
 * The text methods of a realm with memory accounting (see ../realm-memory): the same results as the built-ins, and what they add charged.
 */

import * as vm from 'vm';
import { realmArrayAccountingSource } from '../realm-memory';

/** A realm with the built-ins kept under `native` and the accounting installed over them. */
function createRealm(memoryLimit: number): vm.Context {
  const context = vm.createContext({});
  vm.runInContext(
    `
    globalThis.native = {
      replace: String.prototype.replace,
      replaceAll: String.prototype.replaceAll,
    };
    globalThis.charged = 0;
    globalThis.__host_memory_track__ = function (bytes) {
      charged += bytes;
      if (charged > ${memoryLimit}) {
        var error = new RangeError('Memory limit exceeded: ' + charged + ' used > ${memoryLimit} limit');
        error.code = 'MEMORY_LIMIT_EXCEEDED';
        throw error;
      }
    };
    `,
    context,
  );
  vm.runInContext(realmArrayAccountingSource(memoryLimit), context);
  return context;
}

/** What `call` returns or throws after `setup` has run, as text. */
function outcome(context: vm.Context, setup: string, call: string): string {
  return vm.runInContext(
    `(function () {
      charged = 0;
      ${setup}
      try {
        return 'value ' + JSON.stringify(${call});
      } catch (e) {
        return 'error ' + e.name + ': ' + e.message;
      }
    })()`,
    context,
  );
}

const TEMPLATES = [
  'x',
  '',
  '$$',
  '$&',
  '[$&]',
  '$`',
  "$'",
  '$1',
  '$2',
  '$01',
  '$10',
  '$11',
  '$00',
  '$0',
  '$9',
  '$99',
  '$<word>',
  '$<missing>',
  '$<',
  '$<word',
  '$',
  'end$',
  '$x',
  '$&$&$1$`',
];

const SEARCHES = [
  '"o"',
  '"lo w"',
  '""',
  '"absent"',
  '/o/',
  '/o/g',
  '/(l)(o)/g',
  '/(?<word>\\w+)/g',
  '/(x)?o/g',
  '/$/g',
  '/(?:)/g',
  '/(l)(l)(o)(.)(w)(o)(r)(l)(d)(!)(?<word>.)/',
];

describe('replace and replaceAll in a realm with memory accounting', () => {
  // With this limit, a template with a $ on this text goes through the pass that counts it
  const counted = createRealm(16384);
  const quick = createRealm(64 * 1024 * 1024);

  describe.each([
    ['counted', counted],
    ['quick', quick],
  ])('give the results of the built-ins (%s)', (_name, context) => {
    const cases: Array<[string, string, string]> = [];
    for (const search of SEARCHES) {
      for (const template of TEMPLATES) {
        for (const method of ['replace', 'replaceAll']) cases.push([method, search, template]);
      }
    }

    it.each(cases)('%s(%s, %j)', (method, search, template) => {
      const setup = `var text = 'hello world, hello moon!'.repeat(4); var search = ${search}; var template = ${JSON.stringify(template)};`;
      const expected = outcome(context, setup, `native.${method}.call(text, search, template)`);
      const actual = outcome(context, setup, `text.${method}(search, template)`);
      expect(actual).toBe(expected);
    });

    it.each([
      ['a function of the match', '/(l+)/g', 'function (match, group, at) { return "<" + group + at + ">"; }'],
      [
        'a function with named groups',
        '/(?<v>[aeiou])/g',
        'function () { return JSON.stringify(arguments[arguments.length - 1]); }',
      ],
      ['a function that returns a number', '"o"', 'function () { return 7; }'],
      ['an object with toString', '"o"', '{ toString: function () { return "$&!"; } }'],
    ])('%s', (_label, search, replacement) => {
      for (const method of ['replace', 'replaceAll']) {
        const setup = `var text = 'hello world, hello moon!'; var search = ${search}; var replacement = ${replacement};`;
        const expected = outcome(context, setup, `native.${method}.call(text, search, replacement)`);
        expect(outcome(context, setup, `text.${method}(search, replacement)`)).toBe(expected);
      }
    });
  });

  it('charges the text a replacement adds', () => {
    const context = createRealm(1024 * 1024);
    const length = vm.runInContext(
      'var before = charged; var r = "ab".repeat(10000).replaceAll("a", "xyz"); charged - before >= (r.length - 20000) * 2 - 4096 ? r.length : -1',
      context,
    );
    expect(length).toBe(40000);
  });

  it('refuses a replacement whose text would be larger than the memory limit', () => {
    const context = createRealm(1024 * 1024);
    const result = vm.runInContext(
      'var s = "x".repeat(100000); try { s.replace(s, "$&".repeat(200)).length; } catch (e) { e.message; }',
      context,
    );
    expect(result).toMatch(/would exceed memory limit|Memory limit exceeded/);
  });

  it('refuses a replacement function whose results add up past the memory limit', () => {
    const context = createRealm(1024 * 1024);
    const result = vm.runInContext(
      'var big = "y".repeat(10000); var calls = 0; try { "x".repeat(1000).replaceAll("x", function () { calls++; return big; }); } catch (e) { e.message + " after " + calls; }',
      context,
    );
    expect(result).toMatch(/after (5[0-9]|60)$/);
  });
});
