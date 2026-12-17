/**
 * A property descriptor of a host value holds what a read of the property returns.
 *
 * A script that runs without validation has `Reflect`, and can ask for the descriptor of a
 * property of a value from `globals`. The `value` of that descriptor is the value the script gets
 * when it reads the property, whether the property is configurable or not.
 */

import { Enclave } from '../enclave';
import type { CreateEnclaveOptions } from '../types';

jest.setTimeout(30000);

function hostSettings(): Record<string, unknown> {
  const defined = Object.defineProperty({}, 'limits', { value: { max: 10 }, writable: true, enumerable: true });
  const named = Object.defineProperty({ label: 'named' }, 'prototype', { value: { max: 10 }, writable: true });
  return {
    sealed: Object.seal({ limits: { max: 10 }, name: 'sealed' }),
    defined,
    sealedList: Object.seal([{ max: 10 }]),
    plain: { limits: { max: 10 } },
    named,
  };
}

async function run<T>(script: string, options: Partial<CreateEnclaveOptions> = {}): Promise<T> {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const enclave = new Enclave({
    securityLevel: 'SECURE',
    timeout: 5000,
    validate: false,
    transform: false,
    globals: hostSettings(),
    ...options,
  });
  try {
    const result = await enclave.run<T>(`async function __ag_main() { ${script} }`);
    if (!result.success) {
      throw new Error(result.error?.message ?? 'script failed');
    }
    return result.value as T;
  } finally {
    enclave.dispose();
    warn.mockRestore();
  }
}

describe.each([
  ['the double VM', {}],
  ['the single VM', { doubleVm: { enabled: false } }],
] as Array<[string, Partial<CreateEnclaveOptions>]>)('a described property of a host value in %s', (_vm, vmOptions) => {
  it.each([
    ['a property of a sealed object', 'sealed', `'limits'`],
    ['a property defined with Object.defineProperty', 'defined', `'limits'`],
    ['an element of a sealed array', 'sealedList', `'0'`],
    ['a property of a plain object', 'plain', `'limits'`],
  ])('describes %s with the value a read returns', async (_title, holder, key) => {
    const described = await run<{ same: boolean; max: number }>(
      `const descriptor = Reflect.getOwnPropertyDescriptor(${holder}, ${key});
       return { same: descriptor.value === ${holder}[${key}], max: descriptor.value.max };`,
      vmOptions,
    );

    expect(described).toEqual({ same: true, max: 10 });
  });

  it('describes a primitive property with its value', async () => {
    const name = await run<string>(`return Reflect.getOwnPropertyDescriptor(sealed, 'name').value;`, vmOptions);

    expect(name).toBe('sealed');
  });

  it('lists every key of a sealed object and describes each of them', async () => {
    const described = await run<string[]>(
      `return Reflect.ownKeys(sealed).filter((key) => Reflect.getOwnPropertyDescriptor(sealed, key) !== undefined);`,
      vmOptions,
    );

    expect(described).toEqual(['limits', 'name']);
  });

  it('answers a write to a described value as it answers a write to a read value', async () => {
    const answers = await run<string[]>(
      `const write = (target) => { try { target.max = 20; return String(target.max); } catch (error) { return error.name; } };
       return [write(Reflect.getOwnPropertyDescriptor(sealed, 'limits').value), write(sealed.limits)];`,
      vmOptions,
    );

    expect(answers[0]).toBe(answers[1]);
  });
});

describe('a property with a reserved name in the double VM', () => {
  it('keeps a property named prototype listed and describes it without its value', async () => {
    const described = await run<{ listed: boolean; value: string }>(
      `const descriptor = Reflect.getOwnPropertyDescriptor(named, 'prototype');
       return { listed: Reflect.ownKeys(named).includes('prototype'), value: typeof (descriptor && descriptor.value) };`,
    );

    expect(described).toEqual({ listed: true, value: 'undefined' });
  });
});

function counters(): Record<string, unknown> {
  const current = function (this: { count: number }): number {
    return this.count;
  };
  return { counter: Object.seal({ count: 2, current }), plainCounter: { count: 2, current } };
}

describe('a method of a host value described in the double VM', () => {
  it.each(['counter', 'plainCounter'])('is called on %s, as the method a read returns is', async (holder) => {
    const answers = await run<number[]>(
      `const described = Reflect.getOwnPropertyDescriptor(${holder}, 'current').value;
       const read = ${holder}.current;
       return [described(), described.call(undefined), read()];`,
      { allowFunctionsInGlobals: true, globals: counters() },
    );

    expect(answers).toEqual([2, 2, 2]);
  });
});

describe('Object as a constructor in the double VM', () => {
  it('makes an object a script can fill and serialize at PERMISSIVE', async () => {
    const text = await run<string>(
      `const made = new Object(); made.count = 1; return JSON.stringify([made, Object.keys(made), new Object({ given: true })]);`,
      { securityLevel: 'PERMISSIVE' },
    );

    expect(JSON.parse(text)).toEqual([{ count: 1 }, ['count'], { given: true }]);
  });

  it('refuses a property it would keep non-configurable and defines one that can be deleted', async () => {
    const answers = await run<string[]>(
      `const define = (descriptor) => {
         try { return Reflect.defineProperty(Object, 'extra', descriptor) ? 'defined' : 'not defined'; }
         catch (error) { return /non-configurable/.test(error.message) ? 'refused' : error.message; }
       };
       const answers = [define({ value: 1 }), define({ value: 1, configurable: false }), define({ value: 2, configurable: true })];
       return [...answers, String(delete Object.extra), typeof Object.extra];`,
      { securityLevel: 'PERMISSIVE' },
    );

    expect(answers).toEqual(['refused', 'refused', 'defined', 'true', 'undefined']);
  });

  it('stays extensible, and says so when a script tries to lock it', async () => {
    const answers = await run<string[]>(
      `const freeze = () => { try { Object.freeze(Object); return 'frozen'; } catch (error) { return error.name; } };
       return [freeze(), String(Reflect.preventExtensions(Object)), String(Reflect.isExtensible(Object))];`,
      { securityLevel: 'PERMISSIVE' },
    );

    expect(answers).toEqual(['TypeError', 'false', 'true']);
  });

  it.each(['SECURE', 'STANDARD', 'PERMISSIVE'] as const)(
    'keeps its static methods and plain calls at %s',
    async (securityLevel) => {
      const text = await run<string>(
        `return JSON.stringify([Object.keys({ a: 1 }), Object.entries({ a: 1 }), Object.assign({}, { b: 2 }), typeof Object(), Object.keys(Object).length > 0]);`,
        { securityLevel },
      );

      expect(JSON.parse(text)).toEqual([['a'], [['a', 1]], { b: 2 }, 'object', true]);
    },
  );
});
