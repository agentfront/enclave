/**
 * Built-ins that read a list, in a realm with memory accounting (see ../realm-memory): the answers are the engine's.
 */

import * as vm from 'vm';
import { realmArrayAccountingSource } from '../realm-memory';

const LIMIT = 64 * 1024;

const PROGRAMS: Array<[string, string]> = [
  [
    'Object.entries goes by what each member is when its turn comes, also of an object with many hidden members',
    `const many = {};
     for (let i = 0; i < 4000; i++) Object.defineProperty(many, 'm' + i, { value: i, enumerable: false, configurable: true });
     const show = (name) => Object.defineProperty(many, name, { enumerable: true });
     Object.defineProperty(many, 'm1', { get() { show('m7'); delete many.m3; return 'one'; }, enumerable: true });
     show('m3');
     return Object.entries(many);`,
  ],
  [
    'Promise.all of a source that can not be read answers with a promise',
    `const { proxy, revoke } = Proxy.revocable([], {});
     revoke();
     return await Promise.all(proxy).catch((error) => error.name);`,
  ],
  [
    'Promise.all closes a source it stops reading without an argument',
    `const closed = [];
     const source = { [Symbol.iterator]: () => ({
       next: () => ({ done: false, value: 1 }),
       return(...given) { closed.push(given.length); return {}; },
     }) };
     class Mine extends Promise { static resolve() { throw new Error('no'); } }
     return [await Mine.all(source).catch((error) => error.message), closed];`,
  ],
];

/** What a script answers with in a realm of its own, with or without the accounting, as JSON text */
async function answerOf(code: string, accounted: boolean): Promise<unknown> {
  const context = vm.createContext({});
  if (accounted) {
    vm.runInContext('globalThis.__host_memory_track__ = function () {};', context);
    vm.runInContext(realmArrayAccountingSource(LIMIT), context);
  }
  return vm.runInContext(`(async () => { ${code} })().then(JSON.stringify)`, context, { timeout: 20000 });
}

describe('lists in a realm with memory accounting', () => {
  it.each(PROGRAMS)('%s', async (_name, code) => {
    const engine = await answerOf(code, false);

    expect(engine).toEqual(expect.any(String));
    expect(await answerOf(code, true)).toBe(engine);
  });
});
