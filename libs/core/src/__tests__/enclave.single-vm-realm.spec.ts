/**
 * Where no AgentScript validator checks the script, the single VM freezes the built-in prototypes
 * the double VM freezes. With the default options (the AgentScript validator on) it does not:
 * a validated script cannot reach a prototype, and keeps overriding an inherited member on an
 * object of its own.
 */

import * as vm from 'node:vm';
import { Enclave } from '../enclave';
import { SANDBOX_CONSOLE_FACTORY_SOURCE, type InstallSandboxConsole } from '../sandbox-console';
import type { CreateEnclaveOptions } from '../types';

jest.setTimeout(30000);

const VMS = [
  { name: 'double VM', doubleVm: true },
  { name: 'single VM', doubleVm: false },
] as const;

const UNVALIDATED: CreateEnclaveOptions = { securityLevel: 'STANDARD', validate: false, transform: false };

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

describe('built-in prototypes with validation off', () => {
  it.each(VMS)('no member of a built-in prototype can be replaced in the $name', async ({ doubleVm }) => {
    const value = await run(
      `const instances = [
         {}, [], () => 1, '', 0, false, new Date(), Promise.resolve(), new Error('e'), new TypeError('e'),
         new RangeError('e'), new SyntaxError('e'), new ReferenceError('e'), new URIError('e'), new EvalError('e'),
       ];
       const writable = instances.filter((instance) => {
         const prototype = Object.getPrototypeOf(instance);
         try { prototype.toString = prototype.toString; return true; } catch (error) { return false; }
       });
       return writable.length;`,
      { ...UNVALIDATED, doubleVm: { enabled: doubleVm } },
    );

    expect(value).toBe(0);
  });

  it.each(VMS)('replacing Array.prototype.push or Promise.prototype.then throws in the $name', async ({ doubleVm }) => {
    const value = await run(
      `const outcomes = [];
       try { Array.prototype.push = () => 0; outcomes.push('replaced'); } catch (error) { outcomes.push(error.name); }
       try { Promise.prototype.then = () => 0; outcomes.push('replaced'); } catch (error) { outcomes.push(error.name); }
       return outcomes;`,
      { ...UNVALIDATED, doubleVm: { enabled: doubleVm } },
    );

    expect(value).toEqual(['TypeError', 'TypeError']);
  });

  it.each(VMS)('assigning an inherited method to an object of the script throws in the $name', async ({ doubleVm }) => {
    const value = await run(
      `const own = {};
       try { own.toString = () => 'own'; return 'assigned'; } catch (error) { return error.name; }`,
      { ...UNVALIDATED, doubleVm: { enabled: doubleVm } },
    );

    expect(value).toBe('TypeError');
  });

  it('the single VM freezes them with validation on and an AST preset other than agentscript', async () => {
    const value = await run(`return Object.isFrozen(Array.prototype);`, {
      preset: 'standard',
      doubleVm: { enabled: false },
    });

    expect(value).toBe(true);
  });
});

describe('built-in prototypes with the default options in the single VM', () => {
  it('an object of the script still overrides an inherited method', async () => {
    const value = await run(
      `const own = { label: 'x' };
       own.toString = () => 'own';
       const copy = Object.assign({}, { toString: 1 });
       return [String(own), copy.toString];`,
      { doubleVm: { enabled: false } },
    );

    expect(value).toEqual(['own', 1]);
  });
});

describe('named errors where the built-in prototypes are frozen', () => {
  it('the single VM keeps the name of a tool-limit refusal', async () => {
    const value = await run(
      `const names = [];
       await callTool('first', {});
       try { await callTool('second', {}); } catch (error) { names.push(error.name); }
       return names;`,
      {
        securityLevel: 'STANDARD',
        validate: false,
        doubleVm: { enabled: false },
        maxToolCalls: 1,
        toolHandler: async () => ({ ok: true }),
      },
    );

    expect(value).toEqual(['ToolLimitError']);
  });

  it('the sandbox console gives an error of the host console its name in a realm with a frozen Error.prototype', () => {
    const realm = vm.createContext({});
    vm.runInContext('Object.freeze(Error.prototype);', realm);
    const install = vm.runInContext(SANDBOX_CONSOLE_FACTORY_SOURCE, realm) as InstallSandboxConsole;
    const sandboxConsole = install(() => 'RangeError\nthe host console is full', ['log']) as { log: () => void };

    let thrown: Error | undefined;
    try {
      sandboxConsole.log();
    } catch (error) {
      thrown = error as Error;
    }

    expect([thrown?.name, thrown?.message]).toEqual(['RangeError', 'the host console is full']);
  });
});
