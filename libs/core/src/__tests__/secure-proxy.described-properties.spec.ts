/**
 * What `createSecureProxy` and `createSafeReflect` answer when a property is described.
 *
 * A descriptor holds what a read of the property returns: the proxy of an object, never another
 * value. The same goes for a value that a function, a getter or a setter throws.
 */

import { createSafeReflect, createSecureProxy } from '../secure-proxy';

describe('a property described through createSecureProxy', () => {
  it.each([
    ['a property of a sealed object', () => Object.seal({ limits: { max: 10 } }), 'limits'],
    [
      'a property defined with Object.defineProperty',
      () => Object.defineProperty({}, 'limits', { value: { max: 10 }, writable: true, enumerable: true }),
      'limits',
    ],
    ['an element of a sealed array', () => Object.seal([{ max: 10 }]), '0'],
    ['a property of a plain object', () => ({ limits: { max: 10 } }), 'limits'],
  ])('describes %s with the proxy a read returns', (_title, make, key) => {
    const target = make() as Record<string, { max: number }>;
    const proxy = createSecureProxy(target);

    const descriptor = Object.getOwnPropertyDescriptor(proxy, key);

    expect(descriptor?.value).toBe(proxy[key]);
    expect(descriptor?.value).not.toBe(target[key]);
    expect(descriptor?.value.max).toBe(10);
  });

  it.each([
    ['configurable', true],
    ['non-configurable', false],
  ])('describes a %s method of a promise bound to the promise, as a read does', async (_title, configurable) => {
    const promise = Object.defineProperty(Promise.resolve(7), 'then', {
      value: Promise.prototype.then,
      writable: true,
      configurable,
    });
    const proxy = createSecureProxy(promise);

    const described = Object.getOwnPropertyDescriptor(proxy, 'then')?.value as Promise<number>['then'];

    await expect(described((value) => value * 2)).resolves.toBe(14);
    await expect(proxy.then((value) => value * 2)).resolves.toBe(14);
  });

  it('hands a value thrown while a method of a promise is bound to the caller wrapped', () => {
    const thrown = { detail: 'from the host' };
    const method = new Proxy(function then() {}, {
      get(target, key) {
        if (key === 'name') throw thrown;
        return Reflect.get(target, key);
      },
    });
    const proxy = createSecureProxy(
      Object.defineProperty(Promise.resolve(1), 'then', { value: method, writable: true }),
    );

    const caught: unknown[] = [];
    for (const read of [() => Object.getOwnPropertyDescriptor(proxy, 'then'), () => proxy.then]) {
      try {
        read();
      } catch (error) {
        caught.push(error);
      }
    }

    expect(caught).toHaveLength(2);
    for (const error of caught) {
      expect(error).not.toBe(thrown);
      expect((error as typeof thrown).detail).toBe('from the host');
    }
  });

  it('gates a method of a promise as that method on that promise, read or described', () => {
    function custom(this: unknown): string {
      return 'ungated';
    }
    const promise = Object.defineProperty(Promise.resolve(1), 'custom', { value: custom, configurable: true });
    const calls: unknown[] = [];
    const proxy = createSecureProxy(promise, {
      callGate: {
        gates: (target) => target === custom,
        call: (_target, thisArg) => {
          calls.push(thisArg);
          return 'gated';
        },
      },
    }) as unknown as { custom: () => string };

    const described = Object.getOwnPropertyDescriptor(proxy, 'custom')?.value as () => string;

    expect([proxy.custom(), described()]).toEqual(['gated', 'gated']);
    expect(calls).toEqual([promise, promise]);
  });

  it('keeps the attributes of the property and a primitive value', () => {
    const proxy = createSecureProxy(Object.seal({ name: 'sealed' }));

    expect(Object.getOwnPropertyDescriptor(proxy, 'name')).toEqual({
      value: 'sealed',
      writable: true,
      enumerable: true,
      configurable: false,
    });
  });

  it('describes every own property at once', () => {
    const proxy = createSecureProxy(Object.seal({ limits: { max: 10 }, name: 'sealed' }));

    const descriptors = Object.getOwnPropertyDescriptors(proxy);

    expect(Object.keys(descriptors)).toEqual(['limits', 'name']);
    expect(descriptors.limits.value).toBe(proxy.limits);
  });

  it('keeps a property named prototype listed, describes it without its value and reports it', () => {
    const reported: string[] = [];
    const target = Object.defineProperty({}, 'prototype', { value: { max: 10 }, writable: true });
    const proxy = createSecureProxy(target, { onBlocked: (_target, property) => reported.push(String(property)) });

    const descriptor = Object.getOwnPropertyDescriptor(proxy, 'prototype');

    expect(descriptor).toEqual({ value: undefined, writable: true, enumerable: false, configurable: false });
    expect(Reflect.ownKeys(proxy)).toEqual(['prototype']);
    expect(reported).toEqual(['prototype']);
  });
});

describe('the prototype of a function behind createSecureProxy', () => {
  function plain(this: { made?: boolean }) {
    this.made = true;
  }

  it('is an empty frozen object for a function that can be used with new', () => {
    const answer = (createSecureProxy(plain) as unknown as { prototype: object }).prototype;

    expect(Object.getPrototypeOf(answer)).toBeNull();
    expect(Reflect.ownKeys(answer)).toEqual([]);
    expect(Object.isFrozen(answer)).toBe(true);
    expect(answer).not.toBe(plain.prototype);
  });

  it('is undefined for a function that cannot be used with new', () => {
    const arrow = createSecureProxy(() => 1) as unknown as { prototype: unknown };

    expect(arrow.prototype).toBeUndefined();
  });

  it('throws a SecurityError for a function whose prototype is pinned to a primitive', () => {
    const pinned = Object.defineProperty(function made() {}, 'prototype', { value: 5, writable: false });
    const proxy = createSecureProxy(pinned) as unknown as { prototype: unknown };

    let thrown: unknown;
    try {
      void proxy.prototype;
    } catch (error) {
      thrown = error;
    }

    expect((thrown as Error).name).toBe('SecurityError');
    expect(Object.getOwnPropertyDescriptor(proxy, 'prototype')?.value).toBe(5);
  });

  it('throws where throwOnBlocked is set', () => {
    const proxy = createSecureProxy(plain, { throwOnBlocked: true }) as unknown as { prototype: unknown };

    expect(() => proxy.prototype).toThrow(/prototype/);
  });

  it('leaves the keys of the function listable', () => {
    const proxy = createSecureProxy(Object.assign(plain.bind({}), { label: 'bound' }));

    expect(Object.keys(proxy)).toEqual(['label']);
    expect({ ...proxy }).toEqual({ label: 'bound' });
  });

  describe('where prototype is not a blocked name', () => {
    const levelConfig = {
      blockConstructor: true,
      blockPrototype: false,
      blockLegacyAccessors: true,
      proxyMaxDepth: 10,
      throwOnBlocked: false,
    };

    it.each([
      ['a bound function', () => plain.bind({})],
      [
        'a function whose prototype is a number',
        () => Object.defineProperty(function made() {}, 'prototype', { value: 5 }),
      ],
    ])('is an empty frozen object for %s', (_title, make) => {
      const answer = (createSecureProxy(make(), { levelConfig }) as unknown as { prototype: object }).prototype;

      expect(Object.getPrototypeOf(answer)).toBeNull();
      expect(Object.isFrozen(answer)).toBe(true);
    });

    it.each([
      ['non-configurable', () => Object.defineProperty(function made() {}, 'prototype', { value: 5 })],
      [
        'configurable',
        () => Object.defineProperty(plain.bind({}), 'prototype', { value: 5, writable: true, configurable: true }),
      ],
    ])('is described as a read answers it where a %s writable prototype holds a primitive', (_title, make) => {
      const proxy = createSecureProxy(make(), { levelConfig }) as unknown as { prototype: object };

      expect(Object.getOwnPropertyDescriptor(proxy, 'prototype')?.value).toBe(proxy.prototype);
      expect(Object.isFrozen(proxy.prototype)).toBe(true);
    });

    it('is the proxy of the prototype object a function has', () => {
      const answer = (createSecureProxy(plain, { levelConfig }) as unknown as { prototype: object }).prototype;

      expect(Object.isFrozen(answer)).toBe(false);
      expect(answer).not.toBe(plain.prototype);
    });
  });

  it('lets a class extend the function', () => {
    const Base = createSecureProxy(plain) as unknown as new () => { made?: boolean };
    class Extended extends Base {}

    expect(new Extended().made).toBe(true);
  });
});

describe('a value thrown behind createSecureProxy', () => {
  const detail = { code: 7, context: { step: 'load' } };

  it('is a proxy of the object a function throws', () => {
    const fails = createSecureProxy(() => {
      throw detail;
    });

    let caught: typeof detail | undefined;
    try {
      fails();
    } catch (thrown) {
      caught = thrown as typeof detail;
    }

    expect(caught).not.toBe(detail);
    expect(caught?.code).toBe(7);
    expect(caught?.context.step).toBe('load');
  });

  it('is a proxy of the object a getter or a setter throws', () => {
    const proxy = createSecureProxy({
      get value(): number {
        throw detail;
      },
      set value(_next: number) {
        throw detail;
      },
    });

    const caught: Array<typeof detail> = [];
    for (const access of [() => proxy.value, () => (proxy.value = 1)]) {
      try {
        access();
      } catch (thrown) {
        caught.push(thrown as typeof detail);
      }
    }

    expect(caught.map((thrown) => thrown.code)).toEqual([7, 7]);
    expect(caught.every((thrown) => thrown !== detail)).toBe(true);
  });

  it('is still an error with its message when a function throws an Error', () => {
    const fails = createSecureProxy(() => {
      throw new RangeError('out of range');
    });

    expect(() => fails()).toThrow('out of range');
  });
});

describe('the namespace createSafeReflect returns', () => {
  const safeReflect = createSafeReflect('STANDARD') as typeof Reflect;

  it('describes a method as read-only data holding the function a read returns', () => {
    expect(Object.getOwnPropertyDescriptor(safeReflect, 'ownKeys')).toEqual({
      value: safeReflect.ownKeys,
      writable: false,
      enumerable: false,
      configurable: true,
    });
  });

  it('hands out one construct function, read or described', () => {
    expect(safeReflect.construct).toBe(safeReflect.construct);
    expect(Object.getOwnPropertyDescriptor(safeReflect, 'construct')?.value).toBe(safeReflect.construct);
    expect(safeReflect.construct(Array, [2]).length).toBe(2);
  });

  it('does not let a caller change the construct function another caller gets', () => {
    const construct = safeReflect.construct as unknown as Record<string, unknown>;

    expect(() => {
      construct['call'] = () => 'changed';
    }).toThrow(TypeError);
    expect(Object.prototype.hasOwnProperty.call(safeReflect.construct, 'call')).toBe(false);
  });

  it('does not describe a method it does not offer', () => {
    expect(safeReflect.setPrototypeOf).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(safeReflect, 'setPrototypeOf')).toBeUndefined();
  });

  it('has no prototype', () => {
    expect(Object.getPrototypeOf(safeReflect)).toBeNull();
  });

  it('still offers its methods', () => {
    expect(safeReflect.ownKeys({ a: 1 })).toEqual(['a']);
    expect(safeReflect.has({ a: 1 }, 'a')).toBe(true);
  });
});
