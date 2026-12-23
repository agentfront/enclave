/**
 * JSON text measured as it is written (see ../bounded-json and the console of ../console-handler): escapes counted as JSON.stringify writes them.
 */

import * as vm from 'vm';
import { JsonTooLargeError, quotedJsonLength, stringifyWithin, textWithin } from '../bounded-json';
import { CONSOLE_FACTORY_SOURCE, TEXT_WITHIN_SOURCE, UTF8_LENGTH_SOURCE } from '../console-handler';

const SAMPLES = [
  'plain',
  'a "quoted" word',
  'back\\slash',
  'tab\tline\nfeed\rform\fback\b',
  '\u0000\u0001\u001f',
  'pair 😀 kept',
  'lone \ud800 high',
  'lone \udc00 low',
  'ends high \ud800',
  'café 中文',
];

describe('quotedJsonLength', () => {
  it.each(SAMPLES)('is the length JSON.stringify writes for %j', (text) => {
    expect(quotedJsonLength(text)).toBe(JSON.stringify(text).length);
  });
});

describe('stringifyWithin counts escapes', () => {
  it.each(SAMPLES)('writes { [%j]: text } at its written length and refuses it one byte under', (text) => {
    const value = { [text]: text };
    const written = JSON.stringify(value);
    expect(stringifyWithin(value, written.length)).toBe(written);
    expect(() => stringifyWithin(value, written.length - 1)).toThrow(JsonTooLargeError);
  });

  it('refuses a control char counted as the six it writes', () => {
    // {"x":"\u0000"} is 14 chars
    expect(() => stringifyWithin({ x: '\u0000' }, 12)).toThrow(JsonTooLargeError);
  });
});

/** Values with the text String writes for them */
function textSamples(): Array<[string, unknown]> {
  const cyclic: unknown[] = [1, 2];
  cyclic.push(cyclic);
  const holes: unknown[] = [];
  holes.length = 5;
  return [
    ['a flat array', [1, 'two', true, null, undefined]],
    ['a nested array', [1, [2, [3, [4]]], []]],
    ['an array with holes', holes],
    ['an array that contains itself', cyclic],
    ['an array of objects', [{ a: 1 }, new Date(0)]],
    ['an object', { a: 1 }],
  ];
}

describe.each([
  ['the host', textWithin],
  ['a realm', vm.runInNewContext(`${TEXT_WITHIN_SOURCE}(Array.isArray, String, WeakSet, Object.create, 'too large')`)],
] as Array<[string, (value: unknown, limit: number) => string]>)('textWithin of %s', (_where, within) => {
  it.each(textSamples())('writes %s as String does, and refuses it one char under', (_name, value) => {
    const written = String(value);
    expect(within(value, written.length)).toBe(written);
    expect(() => within(value, written.length - 1)).toThrow();
  });

  it('stops converting elements once the text is past the limit', () => {
    let converted = 0;
    const element = {
      toString: () => {
        converted++;
        return 'x'.repeat(100);
      },
    };
    const many = new Array(5000).fill(element);
    expect(() => within(many, 1000)).toThrow();
    expect(converted).toBeLessThanOrEqual(11);
  });

  it('visits at most one more element than the limit has chars', () => {
    // Arrays nested in arrays: no char is written, and every level is a visit
    const chain = (levels: number) => {
      const outer: unknown[] = [];
      let level = outer;
      for (let i = 0; i < levels; i++) {
        const inner: unknown[] = [];
        level.push(inner);
        level = inner;
      }
      return outer;
    };
    expect(within(chain(1001), 1000)).toBe('');
    expect(() => within(chain(1002), 1000)).toThrow();
  });
});

describe('utf8Length of a realm', () => {
  const utf8Length = vm.runInNewContext(`${UTF8_LENGTH_SOURCE}(String.prototype.charCodeAt)`) as (
    text: string,
    limit: number,
  ) => number;

  it.each(SAMPLES)('counts the bytes of %j, and says that they are more than one byte less', (text) => {
    const bytes = Buffer.byteLength(text, 'utf8');
    expect(utf8Length(text, bytes)).toBe(bytes);
    expect(utf8Length(text, bytes - 1)).toBeGreaterThan(bytes - 1);
  });
});

describe('the handler console', () => {
  /** A realm with the handler console, and the longest text its JSON.stringify returned */
  function createConsole(maxBytes: number) {
    const context = vm.createContext({});
    vm.runInContext(
      `
      globalThis.longest = 0;
      var builtIn = JSON.stringify;
      JSON.stringify = function (value, replacer) {
        var text = builtIn(value, replacer);
        if (typeof text === 'string' && text.length > longest) longest = text.length;
        return text;
      };
      globalThis.lines = [];
      `,
      context,
    );
    const install = vm.runInContext(CONSOLE_FACTORY_SOURCE, context);
    const write = vm.runInContext('(function (level, line) { lines.push(line); })', context);
    context['console'] = install(write, 100, maxBytes);
    return context;
  }

  // Written with as many bytes as characters
  const ASCII_SAMPLES = SAMPLES.filter((text) => /^[\x20-\x7e]*$/.test(JSON.stringify(text)));

  it.each(ASCII_SAMPLES)('writes { [%j]: text } at its written length and refuses it one byte under', (text) => {
    const written = JSON.stringify({ [text]: text });
    const fits = createConsole(written.length);
    vm.runInContext(`console.log({ [${JSON.stringify(text)}]: ${JSON.stringify(text)} })`, fits);
    expect(vm.runInContext('lines', fits)).toEqual([written]);

    const under = createConsole(written.length - 1);
    const message = vm.runInContext(
      `try { console.log({ [${JSON.stringify(text)}]: ${JSON.stringify(text)} }); 'written'; } catch (e) { e.message; }`,
      under,
    );
    expect(message).toMatch(/^Console output size limit exceeded/);
    // Given up while it was written: no text longer than the limit was made
    expect(vm.runInContext('longest', under)).toBeLessThan(written.length);
  });

  it('writes an object with more members to walk than the limit as text, and goes on writing', () => {
    const context = createConsole(1000);
    vm.runInContext(
      `var wide = {}; for (var i = 0; i < 5000; i++) wide['k' + i] = undefined; console.log(wide); console.log('after');`,
      context,
    );
    expect(vm.runInContext('lines', context)).toEqual(['[object Object]', 'after']);
  });

  it('writes an array JSON cannot write within the room as text, converting no more than the room holds', () => {
    const context = createConsole(1000);
    const result = vm.runInContext(
      `
      var converted = 0;
      var wide = {};
      for (var i = 0; i < 5000; i++) wide['k' + i] = undefined;
      var element = { toString: function () { converted++; return 'x'.repeat(100); } };
      var tail = [];
      for (var j = 0; j < 5000; j++) tail.push(element);
      var outcome;
      try { console.log([wide, tail]); outcome = 'written'; } catch (e) { outcome = e.message; }
      [outcome, converted];
      `,
      context,
    );
    expect(result[0]).toMatch(/^Console output size limit exceeded/);
    expect(result[1]).toBeLessThanOrEqual(11);
    const fits = createConsole(1000);
    vm.runInContext(
      `var wide = {}; for (var i = 0; i < 5000; i++) wide['k' + i] = undefined; console.log([wide, [1, 2]]);`,
      fits,
    );
    expect(vm.runInContext('lines', fits)).toEqual(['[object Object],1,2']);
  });
});
