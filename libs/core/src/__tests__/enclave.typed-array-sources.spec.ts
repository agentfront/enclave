/**
 * What `from` and the constructor of a typed array read of their source, and when: in the order the
 * engine has, with a memory limit and without one. A source without an iterator is read slot by slot,
 * each right before it is converted and mapped; one with an iterator is collected first.
 */

import * as vm from 'node:vm';
import { Enclave } from '../enclave';

jest.setTimeout(60000);

const VMS = [
  { name: 'double VM', doubleVm: { enabled: true } },
  { name: 'single VM', doubleVm: { enabled: false } },
] as const;

/** Every read of a source is noted, and every conversion of an item */
const HELPERS = `
  const log = [];
  const say = (text) => { log.push(text); };
  const number = (n) => ({ valueOf() { say('convert ' + n); return n; } });
  const noted = (source) => {
    const answer = {};
    for (const key of Reflect.ownKeys(source)) {
      Reflect.defineProperty(answer, key, {
        get() { say('get ' + String(key)); return source[key]; },
        set(value) { source[key] = value; },
      });
    }
    return answer;
  };
  const changesNext = (list) => {
    list[0] = { valueOf() { say('convert, and change the next'); list[1] = 40; return 1; } };
    return list;
  };
  const without = (list, iterator) => {
    Reflect.defineProperty(list, Symbol.iterator, { value: iterator });
    return list;
  };`;

const SOURCES = {
  'an array whose iterator is undefined': 'without([1, 2, 3], undefined)',
  'an array whose iterator is null': 'without([1, 2, 3], null)',
  'a class of arrays without an iterator':
    '(() => { class List extends Array {} without(List.prototype, undefined); const l = new List(); l.push(1, 2, 3); return l; })()',
  'a list of bytes without an iterator': 'without(new Uint8Array([1, 2, 3]), undefined)',
  'an object with a length': '({ length: 3, 0: 1, 1: 2, 2: 3 })',
  'an object whose reads are noted': 'noted({ length: 3, 0: number(1), 1: number(2), 2: number(3) })',
  'an array without an iterator whose first item changes the next when it is converted':
    'without(changesNext([0, 2, 3]), undefined)',
  'an object whose first item changes the next when it is converted': 'changesNext({ length: 3, 0: 0, 1: 2, 2: 3 })',
  'an array with its iterator whose first item changes the next when it is converted': 'changesNext([0, 2, 3])',
  'an object with holes': 'noted({ length: 3, 1: 7 })',
  'a length that is an object': 'noted({ length: number(2), 0: 5, 1: 6 })',
  'a read that fails': `({ length: 3, get 0() { say('get 0'); return 1; }, get 1() { throw new RangeError('no item'); } })`,
  'an iterator that is no function': 'noted({ length: 1, 0: 1, [Symbol.iterator]: 5 })',
  'an iterable':
    'noted({ length: 1, 0: 9, *[Symbol.iterator]() { say(1); yield number(1); say(2); yield number(2); } })',
  'an iterable that fails': `({ *[Symbol.iterator]() { say(1); yield 1; throw new RangeError('no item'); } })`,
  'a plain array': '[number(1), number(2), number(3)]',
};

const USES = {
  from: 'Uint8Array.from(source)',
  'from, with a mapper': `Uint8Array.from(source, (item, index) => { say('map ' + index); return item; })`,
  'from, with a mapper that changes the next item': `Uint8Array.from(source, (item, index) => {
    say('map ' + index);
    if (index < 2 && !Reflect.getOwnPropertyDescriptor(source, index + 1)?.get) source[index + 1] = 40 + index;
    return item;
  })`,
  'from, with a mapper that fails': `Uint8Array.from(source, (item, index) => {
    if (index === 1) throw new TypeError('no mapping');
    say('map ' + index);
    return item;
  })`,
  'from, with a mapper that is no function': 'Uint8Array.from(source, 5)',
  constructor: 'new Float64Array(source)',
};

function script(source: string, use: string): string {
  return `${HELPERS}
    const source = ${source};
    let answer;
    try {
      answer = Array.from(${use}).join();
    } catch (error) {
      answer = error.name + ': ' + error.message;
    }
    return answer + ' <- ' + log.join(', ');`;
}

describe.each(VMS)('the sources of a typed array, $name', ({ doubleVm }) => {
  describe.each([
    ['with a memory limit', 1024 * 1024],
    ['without a memory limit', 0],
  ])('%s', (_, memoryLimit) => {
    it.each(Object.entries(USES))('%s: reads, conversions and failures as in the engine', async (_use, use) => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const enclave = new Enclave({
        doubleVm,
        memoryLimit,
        validate: false,
        transform: false,
        securityLevel: 'PERMISSIVE',
      });
      try {
        for (const [name, source] of Object.entries(SOURCES)) {
          const body = script(source, use);
          const inTheEngine = vm.runInNewContext(`(() => { ${body} })()`);
          const result = await enclave.run(`async function __ag_main() { ${body} }`);
          expect([name, result.error?.message ?? result.value]).toEqual([name, inTheEngine]);
        }
      } finally {
        enclave.dispose();
        warn.mockRestore();
      }
    });
  });
});
