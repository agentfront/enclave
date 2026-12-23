/**
 * `constructor` of an array names the `Array` a script has where the enclave asks for that (see
 * ../realm-memory), and is the realm's own otherwise. The built-ins read it for the kind of their
 * result: a copy of a plain array is a plain array and costs nothing.
 */

import { types } from 'node:util';
import * as vm from 'node:vm';
import { Enclave } from '../enclave';
import { realmArrayAccountingSource } from '../realm-memory';
import type { CreateEnclaveOptions, ExecutionResult } from '../types';

jest.setTimeout(30000);

const LIMIT = 64 * 1024;

const VMS = [
  { name: 'double VM', doubleVm: { enabled: true } },
  { name: 'single VM', doubleVm: { enabled: false } },
] as const;

async function run(script: string, options: CreateEnclaveOptions): Promise<ExecutionResult<unknown>> {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const enclave = new Enclave({ memoryLimit: LIMIT, validate: false, ...options });
  try {
    return await enclave.run(`async function __ag_main() { ${script} }`);
  } finally {
    enclave.dispose();
    warn.mockRestore();
  }
}

describe.each(VMS)('copies and classes of arrays with validate: false, $name', ({ doubleVm }) => {
  it('copies of a list add nothing', async () => {
    const script = (copies: string) =>
      `const list = Array(1000).fill(1); let n = 0; for (const i of Array(20).fill(0)) { ${copies} } return n;`;
    const without = await run(script('n += 3000;'), { doubleVm });
    const withCopies = await run(
      script('n += list.slice().length + list.map((x) => x).length + list.filter(() => true).length;'),
      { doubleVm },
    );

    expect([withCopies.error?.message, withCopies.value]).toEqual([undefined, 60000]);
    expect(withCopies.stats.memoryUsage).toBe(without.stats.memoryUsage);
  });

  it('a copy of a class that extends `Array` works like a list', async () => {
    const result = await run(
      `class Stack extends Array { top() { return this[this.length - 1]; } }
       const stack = new Stack(1, 2, 3);
       const copies = [stack.map((x) => x), stack.slice(), stack.filter(() => true), stack.concat([]), stack.flat()];
       return [copies.map((copy) => copy.join()), copies.map((copy) => typeof copy.top)];`,
      { doubleVm },
    );

    // The double VM makes them plain arrays
    const top = doubleVm.enabled ? 'undefined' : 'function';
    expect([result.error?.message, result.value]).toEqual([undefined, [Array(5).fill('1,2,3'), Array(5).fill(top)]]);
  });

  it('arrays are instances of their `constructor`, and a class that extends it keeps its kind', async () => {
    const result = await run(
      `class Stack extends [].constructor { top() { return this[this.length - 1]; } }
       const stack = Stack.from([1, 2, 3]).map((x) => x * 2);
       return [[] instanceof Array, [] instanceof [].constructor, stack.top(), stack.constructor === Stack];`,
      { doubleVm },
    );

    expect([result.error?.message, result.value]).toEqual([undefined, [true, true, 6, true]]);
  });
});

it('`constructor` of an array is the `Array` of the script in the single VM', async () => {
  const result = await run('return [].constructor === Array;', { doubleVm: { enabled: false } });

  expect(result.value).toBe(true);
});

it.each(['standard', 'permissive'] as const)('so it is with the preset %s and validation on', async (preset) => {
  const result = await run('return [].constructor === Array;', {
    validate: true,
    preset,
    doubleVm: { enabled: false },
  });

  expect([result.error?.message, result.value]).toEqual([undefined, true]);
});

it('at PERMISSIVE, `constructor` of a list Object.keys made is the `Array` of the script', async () => {
  for (const { doubleVm } of VMS) {
    const result = await run('return Object.keys({ a: 1 }).constructor === Array;', {
      doubleVm,
      securityLevel: 'PERMISSIVE',
    });

    expect([result.error?.message, result.value]).toEqual([undefined, true]);
  }
});

describe.each(VMS)('`constructor` of an array in the realms of a run, $name', ({ doubleVm }) => {
  /** For each realm the run creates, in that order: whether the property is still the one the engine made */
  async function ownConstructorIn(script: string, options: CreateEnclaveOptions): Promise<boolean[]> {
    const realms: vm.Context[] = [];
    const { createContext } = vm;
    const spy = jest.spyOn(jest.requireActual<typeof vm>('node:vm'), 'createContext').mockImplementation(((
      ...args: Parameters<typeof vm.createContext>
    ) => {
      const realm = createContext(...args);
      realms.push(realm);
      return realm;
    }) as typeof vm.createContext);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const enclave = new Enclave({ doubleVm, ...options });
    try {
      const result = await enclave.run(script);
      expect([result.error?.message, result.value]).toEqual([undefined, 3]);
    } finally {
      enclave.dispose();
      warn.mockRestore();
      spy.mockRestore();
    }
    return realms.map((realm) => !types.isProxy(vm.runInContext('Object.getPrototypeOf([]).constructor', realm)));
  }

  const script = 'return [3, 1, 2].map((x) => x).slice().length;';
  const unvalidated = `async function __ag_main() { ${script} }`;

  it('with the default options, every realm keeps its own', async () => {
    expect(await ownConstructorIn(script, {})).toEqual(doubleVm.enabled ? [true, true] : [true]);
  });

  it('with validate: false and no limit, every realm keeps its own', async () => {
    expect(await ownConstructorIn(unvalidated, { validate: false, memoryLimit: 0 })).toEqual(
      doubleVm.enabled ? [true, true] : [true],
    );
  });
});

describe('realmArrayAccountingSource', () => {
  /** What `constructor` of the realm's arrays is after the accounting was installed, next to what it was */
  function constructorAfter(memoryLimit: number, setConstructor?: boolean): Record<string, unknown> {
    const realm = vm.createContext({});
    vm.runInContext(
      `globalThis.__host_memory_track__ = function () {};
       globalThis.describe = () => Object.getOwnPropertyDescriptor([].__proto__, 'constructor');
       globalThis.before = describe();`,
      realm,
    );
    vm.runInContext(realmArrayAccountingSource(memoryLimit, setConstructor), realm);
    return vm.runInContext(
      `(() => {
        const after = describe();
        return {
          same: after.value === before.value,
          isArrayOfTheRealm: after.value === Array,
          flags: [after.writable, after.enumerable, after.configurable].join(),
        };
      })()`,
      realm,
    ) as Record<string, unknown>;
  }

  const flags = 'true,false,true';

  it('leaves `constructor` as it is unless it is asked to set it', () => {
    expect(constructorAfter(LIMIT)).toEqual({ same: true, isArrayOfTheRealm: false, flags });
    expect(constructorAfter(LIMIT, false)).toEqual({ same: true, isArrayOfTheRealm: false, flags });
  });

  it('leaves `constructor` as it is without a limit', () => {
    expect(constructorAfter(0, true)).toEqual({ same: true, isArrayOfTheRealm: true, flags });
  });

  it('sets it to the `Array` of the realm, with the same attributes', () => {
    expect(constructorAfter(LIMIT, true)).toEqual({ same: false, isArrayOfTheRealm: true, flags });
  });

  it('takes a boolean only', () => {
    expect(() => realmArrayAccountingSource(LIMIT, 'yes' as unknown as boolean)).toThrow(/must be true or false/);
  });
});
