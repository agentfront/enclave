import { test, expect, type Page } from '@playwright/test';

async function loadCoreHarness(page: Page) {
  await page.goto('/core-browser-harness.html');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await page.waitForFunction(() => (window as any).__enclaveReady === true, null, { timeout: 10_000 });
}

test.describe('@enclave-vm/core/browser: Enclave with InterpreterAdapter', () => {
  test.beforeEach(async ({ page }) => {
    await loadCoreHarness(page);
  });

  test('loads without Node.js globals and leaves none behind', async ({ page }) => {
    const globals = await page.evaluate(() => ({
      process: typeof (globalThis as Record<string, unknown>)['process'],
      Buffer: typeof (globalThis as Record<string, unknown>)['Buffer'],
      require: typeof (globalThis as Record<string, unknown>)['require'],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      exports: Object.keys((window as any).EnclaveCore).filter((name) =>
        ['Enclave', 'InterpreterAdapter'].includes(name),
      ),
    }));

    expect(globals).toEqual({
      process: 'undefined',
      Buffer: 'undefined',
      require: 'undefined',
      exports: expect.arrayContaining(['Enclave', 'InterpreterAdapter']),
    });
  });

  test('runs a script with a host function, tool calls, a sidecar reference, console and review', async ({ page }) => {
    const outcome = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const core = (window as any).EnclaveCore;
      const document = 'd'.repeat(4096);
      const toolCalls: unknown[] = [];
      const logs: unknown[] = [];
      const reviewed: string[] = [];
      const enclave = new core.Enclave({
        sandboxAdapter: new core.InterpreterAdapter(),
        securityLevel: 'STANDARD',
        allowFunctionsInGlobals: true,
        globals: { double: (value: number) => value * 2 },
        sidecar: { enabled: true, extractionThreshold: 1024, maxReferenceSize: 64 * 1024, maxTotalSize: 128 * 1024 },
        consoleHandler: (level: string, message: string) => logs.push([level, message]),
        review: {
          pre: (input: { phase: string; toolName?: string }) => {
            reviewed.push(input.toolName ? `${input.phase}:${input.toolName}` : input.phase);
            return { decision: 'allow' };
          },
        },
        toolHandler: async (name: string, args: Record<string, unknown>) => {
          toolCalls.push([name, typeof args['doc'] === 'string' ? (args['doc'] as string).length : args]);
          return name === 'fetch' ? document : { value: 21 };
        },
      });
      try {
        const result = await enclave.run(
          "const doc = await callTool('fetch', {}); const r = await callTool('get', { doc }); console.log('got', r.value); return double(r.value);",
        );
        return {
          success: result.success,
          value: result.value,
          error: result.error?.message,
          toolCalls,
          logs,
          reviewed,
        };
      } finally {
        enclave.dispose();
      }
    });

    expect(outcome.error).toBeUndefined();
    expect(outcome).toMatchObject({
      success: true,
      value: 42,
      toolCalls: [
        ['fetch', {}],
        ['get', 4096],
      ],
    });
    expect(outcome.logs).toEqual([['log', 'got 21']]);
    expect(outcome.reviewed).toEqual(['script', 'call:fetch', 'call:get']);
  });

  test('keeps validation: a script that reaches for eval is refused before it runs', async ({ page }) => {
    const result = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const core = (window as any).EnclaveCore;
      const enclave = new core.Enclave({ sandboxAdapter: new core.InterpreterAdapter() });
      try {
        const run = await enclave.run('return eval("1");');
        return { success: run.success, code: run.error?.code };
      } finally {
        enclave.dispose();
      }
    });

    expect(result).toEqual({ success: false, code: 'VALIDATION_ERROR' });
  });

  test('refuses a Promise in globals', async ({ page }) => {
    const message = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const core = (window as any).EnclaveCore;
      try {
        new core.Enclave({ sandboxAdapter: new core.InterpreterAdapter(), globals: { pending: Promise.resolve(1) } });
        return 'constructed';
      } catch (error) {
        return (error as Error).message;
      }
    });

    expect(message).toContain('contains a Promise');
  });

  test('fails a run without a sandboxAdapter with a message naming InterpreterAdapter', async ({ page }) => {
    const message = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const core = (window as any).EnclaveCore;
      const enclave = new core.Enclave();
      try {
        return (await enclave.run('return 1;')).error?.message;
      } finally {
        enclave.dispose();
      }
    });

    expect(message).toContain('new InterpreterAdapter()');
  });

  test('sends a script without a sandboxAdapter to no reviewer', async ({ page }) => {
    const outcome = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const core = (window as any).EnclaveCore;
      const reviewed: string[] = [];
      const enclave = new core.Enclave({
        review: {
          pre: (input: { phase: string }) => {
            reviewed.push(input.phase);
            return { decision: 'allow' };
          },
          post: (input: { phase: string }) => {
            reviewed.push(input.phase);
            return { action: 'pass' };
          },
        },
      });
      try {
        return { message: (await enclave.run('return 1;')).error?.message, reviewed };
      } finally {
        enclave.dispose();
      }
    });

    expect(outcome.message).toContain('new InterpreterAdapter()');
    expect(outcome.reviewed).toEqual([]);
  });

  test('decodes a sidecar value as base64url', async ({ page }) => {
    const encoded = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const core = (window as any).EnclaveCore;
      const sidecar = new core.ReferenceSidecar(core.REFERENCE_CONFIGS.STRICT);
      try {
        return sidecar.retrieveString(sidecar.store('\u00ff\u00fe?>', 'extraction'), 'base64url');
      } finally {
        sidecar.dispose();
      }
    });

    expect(encoded).toBe(Buffer.from('\u00ff\u00fe?>').toString('base64url'));
  });

  test('refuses a sidecar at construction where crypto.randomUUID is missing', async ({ page }) => {
    const message = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const core = (window as any).EnclaveCore;
      Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true });
      try {
        new core.Enclave({ sandboxAdapter: new core.InterpreterAdapter(), sidecar: { enabled: true } });
        return 'constructed';
      } catch (error) {
        return (error as Error).message;
      } finally {
        delete (crypto as unknown as Record<string, unknown>)['randomUUID'];
      }
    });

    expect(message).toContain('needs crypto.randomUUID');
  });
});
