/**
 * How `timeout` treats tool calls. `@enclave-vm/browser` follows the same rules, so a script with
 * slow tools behaves the same on both runtimes:
 * - a tool call in progress when the timeout passes is not cut off; its result is delivered;
 * - once the timeout has passed, the script's next tool call fails with "Execution aborted";
 * - the wait for a call in progress has an end: `toolCallGraceMs` after the timeout (by default as
 *   long again as the timeout) the execution ends with the timeout error, and the error says how
 *   many host calls were left running. `Infinity` waits for the handler however long it takes;
 * - a script that gets its result late may go on with it for a few steps, and write to the console.
 */

import { InterpreterAdapter } from '../adapters/interpreter-adapter';
import { Enclave } from '../enclave';
import type { CreateEnclaveOptions } from '../types';

const slowTool = (ms: number) => () => new Promise<string>((resolve) => setTimeout(() => resolve('done'), ms));

/** A tool that never answers. No timer: nothing is left running when the test is over. */
const hangingTool = () => new Promise<string>(() => undefined);

describe('timeout and tool calls', () => {
  let enclave: Enclave;

  beforeEach(() => {
    // The tool outlasts the timeout (400 ms) and is done within the grace (until 800 ms)
    enclave = new Enclave({ timeout: 400, toolHandler: slowTool(600) });
  });

  afterEach(() => {
    enclave.dispose();
  });

  it('delivers the result of a tool call that outlasts the timeout', async () => {
    const result = await enclave.run("return await callTool('slow', {});");

    expect(result.error).toBeUndefined();
    expect(result.value).toBe('done');
  });

  it('refuses the next tool call once the timeout has passed', async () => {
    const result = await enclave.run("const first = await callTool('slow', {}); return await callTool('slow', {});");

    expect(result.success).toBe(false);
    expect(result.error?.message).toBe('Execution aborted');
  });

  it('ends the execution when a tool call is still in progress after the grace', async () => {
    const hanging = new Enclave({ timeout: 200, toolHandler: hangingTool });
    try {
      const started = Date.now();
      const result = await hanging.run("return await callTool('slow', {});");
      const elapsed = Date.now() - started;

      expect(result.success).toBe(false);
      expect(result.error?.message).toBe('Script execution timed out after 200ms');
      expect(result.error?.data).toEqual({ pendingHostCalls: 1 });
      // As long again as the timeout, by default
      expect(elapsed).toBeGreaterThanOrEqual(400);
      expect(elapsed).toBeLessThan(3000);
    } finally {
      hanging.dispose();
    }
  });

  it('waits for the handler however long it takes with toolCallGraceMs: Infinity', async () => {
    const patient = new Enclave({ timeout: 100, toolCallGraceMs: Infinity, toolHandler: slowTool(700) });
    try {
      const result = await patient.run("return await callTool('slow', {});");

      expect(result.error).toBeUndefined();
      expect(result.value).toBe('done');
    } finally {
      patient.dispose();
    }
  });
});

describe.each<[string, () => CreateEnclaveOptions]>([
  ['double VM', () => ({})],
  ['single VM', () => ({ doubleVm: { enabled: false } })],
  ['interpreter', () => ({ sandboxAdapter: new InterpreterAdapter() })],
])('a tool result delivered after the timeout (%s)', (_sandbox, options) => {
  async function run(code: string, extra: CreateEnclaveOptions = {}) {
    const lines: string[] = [];
    const enclave = new Enclave({
      timeout: 400,
      toolHandler: slowTool(600),
      consoleHandler: (_level, line) => void lines.push(line),
      ...options(),
      ...extra,
    });
    try {
      return { result: await enclave.run(code), lines };
    } finally {
      enclave.dispose();
    }
  }

  it.each([
    ['a line before the call', `console.log('a'); const text = await callTool('slow', {});`, ['a']],
    ['a line after it', `const text = await callTool('slow', {}); console.log('b');`, ['b']],
    [
      'lines before and after it',
      `console.log('a'); const text = await callTool('slow', {}); console.log('b'); console.log('c');`,
      ['a', 'b', 'c'],
    ],
  ])('reaches the end of a short script that writes %s', async (_what, code, written) => {
    const { result, lines } = await run(`${code} return [text].map((value) => value + '!');`);

    expect(result.error).toBeUndefined();
    expect(result.value).toEqual(['done!']);
    expect(lines).toEqual(written);
  });

  it.each(['Date.now()', 'Math.random()'])('refuses %s of the host after it, like any other call', async (read) => {
    const { result } = await run(`await callTool('slow', {}); return ${read};`, { clock: () => 1, random: () => 0.5 });

    expect(result.error?.message).toBe('Execution aborted');
  });
});
