/**
 * What `timeout` means for a script whose steps take long, and for a result that comes late
 */

import { Enclave } from '../enclave';

const VMS = [
  ['double VM', {}],
  ['single VM', { doubleVm: { enabled: false } }],
] as const;

describe.each(VMS)('timeout and long steps, %s', (_vm, vm) => {
  it.each([
    ['tools only', '', {}],
    ['a function of the application', 'host();', { allowFunctionsInGlobals: true, globals: { host: () => 1 } }],
  ])('a call whose arguments are too large ends at the deadline, with %s', async (_what, first, options) => {
    const toolHandler = jest.fn(async () => 1);
    const enclave = new Enclave({ preset: 'permissive', timeout: 300, toolHandler, ...vm, ...options });
    const started = Date.now();
    const result = await enclave.run(`
      ${first}
      let tree = { value: 1 };
      for (let i = 0; i < 40; i++) { tree = { left: tree, right: tree }; }
      return await callTool('send', { tree });
    `);
    enclave.dispose();

    expect(result.error?.message).toBe('Script execution timed out after 300ms');
    expect(Date.now() - started).toBeLessThan(3000);
    expect(toolHandler).not.toHaveBeenCalled();
  });

  it.each([
    ['a tool', `callTool('rows', {})`, {}],
    [
      'a tool over the direct bridge',
      `callTool('rows', {})`,
      { toolBridge: { mode: 'direct', acknowledgeInsecureDirect: true } },
    ],
    ['a function of the application', 'load()', {}],
  ] as const)(
    'a script can finish with the result of %s that answers after the deadline',
    async (_what, call, options) => {
      const load = (): Promise<unknown> => new Promise((resolve) => setTimeout(() => resolve([1, 2, 3]), 300));
      const enclave = new Enclave({
        preset: 'permissive',
        timeout: 200,
        toolCallGraceMs: 10_000,
        toolHandler: load,
        allowFunctionsInGlobals: true,
        globals: { load },
        ...vm,
        ...options,
      });
      const result = await enclave.run(`const rows = await ${call}; return rows.map((row) => row * 2);`);
      enclave.dispose();

      expect(result.error?.message).toBeUndefined();
      expect(result.value).toEqual([2, 4, 6]);
    },
  );
});
