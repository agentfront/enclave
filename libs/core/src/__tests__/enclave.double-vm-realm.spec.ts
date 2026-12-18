/**
 * The double VM gives a script the same realm settings as the single VM:
 *
 * - `Reflect` is the reduced namespace (no `setPrototypeOf`; at SECURE also no `apply` or `defineProperty`);
 * - at PERMISSIVE, a write to a value from `globals` throws the single VM's `TypeError`.
 */

import { Enclave } from '../enclave';
import type { CreateEnclaveOptions, SecurityLevel } from '../types';

jest.setTimeout(30000);

const VMS = [
  { name: 'double VM', doubleVm: true },
  { name: 'single VM', doubleVm: false },
] as const;

async function run(script: string, options: CreateEnclaveOptions): Promise<unknown> {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const enclave = new Enclave({ timeout: 5000, ...options });
  try {
    const result = await enclave.run(script);
    if (!result.success) {
      throw new Error(result.error?.message ?? 'script failed');
    }
    return result.value;
  } finally {
    enclave.dispose();
    warn.mockRestore();
  }
}

describe('Reflect with validation off', () => {
  const options = (doubleVm: boolean, securityLevel: SecurityLevel = 'SECURE'): CreateEnclaveOptions => ({
    securityLevel,
    validate: false,
    transform: false,
    doubleVm: { enabled: doubleVm },
  });

  it.each(VMS)(
    'the $name has no Reflect.apply, Reflect.defineProperty or Reflect.setPrototypeOf',
    async ({ doubleVm }) => {
      const value = await run(
        `return [typeof Reflect.apply, typeof Reflect.defineProperty, typeof Reflect.setPrototypeOf, typeof Reflect.get];`,
        options(doubleVm),
      );

      expect(value).toEqual(['undefined', 'undefined', 'undefined', 'function']);
    },
  );

  it.each(VMS)('the $name has no Reflect.setPrototypeOf at STANDARD and PERMISSIVE', async ({ doubleVm }) => {
    const script = `return [typeof Reflect.setPrototypeOf, typeof Reflect.apply, typeof Reflect.defineProperty];`;

    const atStandard = await run(script, options(doubleVm, 'STANDARD'));
    const atPermissive = await run(script, options(doubleVm, 'PERMISSIVE'));

    expect(atStandard).toEqual(['undefined', 'function', 'function']);
    expect(atPermissive).toEqual(['undefined', 'function', 'function']);
  });

  it.each(['STRICT', 'SECURE', 'STANDARD', 'PERMISSIVE'] as const)(
    'both VMs offer the same Reflect methods at %s',
    async (securityLevel) => {
      const script = `return typeof Reflect === 'undefined' ? 'none' : Object.getOwnPropertyNames(Reflect).sort();`;

      const inDoubleVm = await run(script, options(true, securityLevel));
      const inSingleVm = await run(script, options(false, securityLevel));

      expect(inDoubleVm).toEqual(inSingleVm);
    },
  );
});

describe('writes to values from globals at PERMISSIVE', () => {
  const READ_ONLY = 'TypeError: Values provided by the host are read-only in the sandbox';

  function settings() {
    return { label: 'host', nested: { count: 1 }, items: [1, 2] };
  }

  const options = (doubleVm: boolean, hostSettings: object): CreateEnclaveOptions => ({
    securityLevel: 'PERMISSIVE',
    doubleVm: { enabled: doubleVm },
    globals: { hostSettings },
  });

  const writes = [
    ['assigning a property', 'hostSettings.label = "changed";'],
    ['assigning a nested property', 'hostSettings.nested.count = 2;'],
    ['adding a property', 'hostSettings.added = 1;'],
    ['deleting a property', 'delete hostSettings.label;'],
    ['calling a method that changes an array', 'hostSettings.items.push(3);'],
  ];

  describe.each(VMS)('in the $name', ({ doubleVm }) => {
    it.each(writes)('%s throws the read-only TypeError and leaves the value unchanged', async (_write, statement) => {
      const hostSettings = settings();

      const value = await run(
        `try { ${statement} return 'written'; } catch (error) { return error.name + ': ' + error.message; }`,
        options(doubleVm, hostSettings),
      );

      expect(value).toBe(READ_ONLY);
      expect(hostSettings).toEqual(settings());
    });
  });

  it.each(VMS)('defining a property throws the read-only TypeError in the $name', async ({ doubleVm }) => {
    const hostSettings = settings();

    const value = await run(
      `try { Reflect.defineProperty(hostSettings, 'added', { value: 1 }); return 'defined'; }
       catch (error) { return error.name + ': ' + error.message; }`,
      { ...options(doubleVm, hostSettings), validate: false, transform: false },
    );

    expect(value).toBe(READ_ONLY);
    expect(hostSettings).toEqual(settings());
  });
});
