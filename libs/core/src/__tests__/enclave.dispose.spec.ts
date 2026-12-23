/**
 * What goes on when an enclave is disposed: a tool call in progress may finish, the enclave can be
 * used again, and the other enclaves of a shared adapter keep running. The error of a run that did
 * not start, and the tool calls of a running script, are in ./disposal.spec.ts.
 */

import { InterpreterAdapter } from '../adapters/interpreter-adapter';
import { Enclave } from '../enclave';
import { PortableEnclave } from '../portable-enclave';
import type { CreateEnclaveOptions } from '../types';

type Runner = Pick<Enclave, 'run' | 'dispose'>;
const RUNNERS: Array<[string, (options: CreateEnclaveOptions) => Runner]> = [
  ['the double VM', (options) => new Enclave(options)],
  ['the single VM', (options) => new Enclave({ ...options, doubleVm: { enabled: false } })],
  ['an InterpreterAdapter', (options) => new Enclave({ ...options, sandboxAdapter: new InterpreterAdapter() })],
  ['PortableEnclave', (options) => new PortableEnclave(options)],
];

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('dispose()', () => {
  it.each(RUNNERS)('lets the tool call in progress finish, with %s', async (_name, create) => {
    let answered = '';
    const reached = deferred();
    const answer = deferred();
    const enclave = create({
      toolHandler: async (name) => {
        reached.resolve();
        await answer.promise;
        answered = name;
        return name;
      },
    });
    const running = enclave.run(`return await callTool('notes.read', {});`);
    await reached.promise;
    enclave.dispose();
    answer.resolve();

    expect(await running).toMatchObject({ success: true, value: 'notes.read' });
    expect(answered).toBe('notes.read');
  });

  // A PortableEnclave refuses `run()` after `dispose()`
  it.each(RUNNERS.filter(([name]) => name !== 'PortableEnclave'))(
    'leaves an enclave that runs scripts afterwards, with %s',
    async (_name, create) => {
      const enclave = create({ toolHandler: async () => 7 });
      enclave.dispose();

      expect(await enclave.run(`return await callTool('notes.read', {});`)).toMatchObject({ success: true, value: 7 });
      enclave.dispose();
    },
  );

  it('leaves the other enclaves of a shared adapter alone', async () => {
    const sandboxAdapter = new InterpreterAdapter();
    const first = new Enclave({ sandboxAdapter, toolHandler: async () => 1 });
    const second = new Enclave({ sandboxAdapter, toolHandler: async () => 2 });
    const running = second.run(`return await callTool('notes.read', {});`);
    first.dispose();

    expect(await running).toMatchObject({ success: true, value: 2 });
    second.dispose();
  });
});
