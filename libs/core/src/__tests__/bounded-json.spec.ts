/**
 * JSON text measured as it is written (see ../bounded-json and the console of ../console-handler): escapes counted as JSON.stringify writes them.
 */

import * as vm from 'vm';
import { JsonTooLargeError, quotedJsonLength, stringifyWithin } from '../bounded-json';
import { CONSOLE_FACTORY_SOURCE } from '../console-handler';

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

  it.each(SAMPLES)('writes { [%j]: text } at its written length and refuses it one byte under', (text) => {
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
});
