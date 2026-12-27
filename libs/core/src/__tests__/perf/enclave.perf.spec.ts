/**
 * Enclave Performance Tests
 *
 * Measures throughput, latency, and memory usage for the main Enclave execution flow.
 */

import { setFlagsFromString } from 'node:v8';
import { createContext, runInContext, runInNewContext, Script } from 'node:vm';
import { Enclave } from '../../enclave';
import type { ToolHandler, SecurityLevel } from '../../types';
import { benchmark } from './utils/perf-utils';
import { calculateLatencyStats, calculateReport, formatReport, formatBytes } from './utils/statistics';
import { trackMemory, formatMemorySummary } from './utils/memory-utils';
import { recordMetric, recordMetrics } from './utils/benchmark-reporter';

describe('Enclave Performance', () => {
  describe('Cold Start Latency', () => {
    const securityLevels: SecurityLevel[] = ['STRICT', 'SECURE', 'STANDARD', 'PERMISSIVE'];

    it.each(securityLevels)('measures cold start for %s security level', async (level) => {
      const times: number[] = [];

      // Cold start: new Enclave instance + first execution each iteration
      for (let i = 0; i < 20; i++) {
        const start = performance.now();
        const enclave = new Enclave({ securityLevel: level });
        await enclave.run('return 42');
        times.push(performance.now() - start);
        enclave.dispose();
      }

      const stats = calculateLatencyStats(times);
      console.log(`\nCold Start - ${level}:`);
      console.log(`  min: ${stats.min.toFixed(2)}ms`);
      console.log(`  p50: ${stats.p50.toFixed(2)}ms`);
      console.log(`  p95: ${stats.p95.toFixed(2)}ms`);
      console.log(`  max: ${stats.max.toFixed(2)}ms`);

      // Record metrics for JSON output
      const testName = `cold_start_${level.toLowerCase()}`;
      recordMetrics(testName, [
        { name: `${testName}_p50`, value: stats.p50, unit: 'ms', threshold: 100 },
        { name: `${testName}_p95`, value: stats.p95, unit: 'ms', threshold: 500 },
      ]);

      expect(stats.p95).toBeLessThan(500); // Should complete under 500ms
    });
  });

  describe('Warm Start Latency', () => {
    it('measures warm execution p50/p95/p99 latency', async () => {
      const enclave = new Enclave({ securityLevel: 'STANDARD' });

      // Warmup
      for (let i = 0; i < 10; i++) {
        await enclave.run('return 42');
      }

      // Measure
      const samples = await benchmark('warm-execution', () => enclave.run('return 42'), {
        warmupIterations: 0,
        measurementIterations: 100,
      });

      enclave.dispose();

      const report = calculateReport('Warm Execution', samples);
      console.log('\n' + formatReport(report));

      // Record metrics for JSON output
      recordMetrics('warm_execution', [
        { name: 'warm_execution_p50', value: report.latency.p50, unit: 'ms', threshold: 10 },
        { name: 'warm_execution_p95', value: report.latency.p95, unit: 'ms', threshold: 150 },
        { name: 'warm_execution_p99', value: report.latency.p99, unit: 'ms', threshold: 250 },
        {
          name: 'warm_execution_throughput',
          value: report.throughput.executionsPerSecond,
          unit: 'exec/sec',
          threshold: 100,
          thresholdType: 'min',
        },
      ]);

      expect(report.throughput.successRate).toBe(1);
      expect(report.latency.p95).toBeLessThan(150); // Should complete under 150ms (relaxed for CI variance)
    });

    it('compares latency across security levels', async () => {
      const levels: SecurityLevel[] = ['STRICT', 'SECURE', 'STANDARD', 'PERMISSIVE'];
      const results: Record<string, { p50: number; p95: number }> = {};

      for (const level of levels) {
        const enclave = new Enclave({ securityLevel: level });

        // Warmup
        for (let i = 0; i < 5; i++) {
          await enclave.run('return 42');
        }

        // Measure
        const times: number[] = [];
        for (let i = 0; i < 50; i++) {
          const start = performance.now();
          await enclave.run('return 42');
          times.push(performance.now() - start);
        }

        enclave.dispose();

        const stats = calculateLatencyStats(times);
        results[level] = { p50: stats.p50, p95: stats.p95 };
      }

      console.log('\nSecurity Level Comparison (warm):');
      for (const [level, { p50, p95 }] of Object.entries(results)) {
        console.log(`  ${level}: p50=${p50.toFixed(2)}ms, p95=${p95.toFixed(2)}ms`);
      }

      // PERMISSIVE should generally be faster than STRICT
      expect(results['PERMISSIVE'].p50).toBeLessThanOrEqual(results['STRICT'].p50 * 1.5);
    });
  });

  describe('Throughput', () => {
    it('measures executions per second for simple code', async () => {
      const enclave = new Enclave({ securityLevel: 'STANDARD' });

      // Warmup
      for (let i = 0; i < 10; i++) {
        await enclave.run('return 42');
      }

      // Measure throughput
      const start = performance.now();
      const iterations = 100;

      for (let i = 0; i < iterations; i++) {
        await enclave.run('return 42');
      }

      const totalTime = performance.now() - start;
      const throughput = (iterations / totalTime) * 1000;

      enclave.dispose();

      console.log(`\nThroughput (simple code): ${throughput.toFixed(2)} exec/sec`);
      console.log(`  Total time for ${iterations} executions: ${totalTime.toFixed(2)}ms`);

      // Record metrics for JSON output (minimum threshold: 20 exec/sec)
      recordMetric('throughput_simple', 'throughput_simple', throughput, 'exec/sec', 20, 'min');

      // About 100 on Node.js 24 before 24.22.0, where compiled code is not shared, and 250 on others: less on a slow or busy machine
      expect(throughput).toBeGreaterThan(20);
    });

    it('measures executions per second with tool calls', async () => {
      const toolHandler: ToolHandler = async (toolName, args) => {
        return { result: args };
      };

      const enclave = new Enclave({
        securityLevel: 'STANDARD',
        toolHandler,
      });

      const code = `
        const r1 = await callTool('test', { i: 1 });
        const r2 = await callTool('test', { i: 2 });
        return r1.result.i + r2.result.i;
      `;

      // Warmup
      for (let i = 0; i < 5; i++) {
        await enclave.run(code);
      }

      // Measure
      const start = performance.now();
      const iterations = 50;

      for (let i = 0; i < iterations; i++) {
        await enclave.run(code);
      }

      const totalTime = performance.now() - start;
      const throughput = (iterations / totalTime) * 1000;

      enclave.dispose();

      console.log(`\nThroughput (with tool calls): ${throughput.toFixed(2)} exec/sec`);

      // Record metrics for JSON output (minimum threshold: 20 exec/sec)
      recordMetric('throughput_with_tools', 'throughput_with_tools', throughput, 'exec/sec', 20, 'min');

      expect(throughput).toBeGreaterThan(20);
    });

    it('measures executions per second with loops', async () => {
      const enclave = new Enclave({
        securityLevel: 'STANDARD',
        maxIterations: 10000,
      });

      const code = `
        let sum = 0;
        for (let i = 0; i < 100; i++) {
          sum += i;
        }
        return sum;
      `;

      // Warmup
      for (let i = 0; i < 5; i++) {
        await enclave.run(code);
      }

      // Measure
      const start = performance.now();
      const iterations = 50;

      for (let i = 0; i < iterations; i++) {
        await enclave.run(code);
      }

      const totalTime = performance.now() - start;
      const throughput = (iterations / totalTime) * 1000;

      enclave.dispose();

      console.log(`\nThroughput (with loops): ${throughput.toFixed(2)} exec/sec`);

      expect(throughput).toBeGreaterThan(5);
    });
  });

  describe('Tool Call Overhead', () => {
    it('measures overhead per tool call', async () => {
      const toolHandler: ToolHandler = async () => ({ ok: true });

      const enclave = new Enclave({
        securityLevel: 'STANDARD',
        toolHandler,
        maxToolCalls: 100,
      });

      const results: { toolCalls: number; avgTime: number }[] = [];

      for (const toolCallCount of [0, 1, 5, 10, 20]) {
        const toolCalls = Array(toolCallCount)
          .fill(null)
          .map((_, i) => `await callTool('test', { i: ${i} });`)
          .join('\n');

        const code = `
          ${toolCalls}
          return ${toolCallCount};
        `;

        // Warmup
        for (let i = 0; i < 3; i++) {
          await enclave.run(code);
        }

        // Measure
        const times: number[] = [];
        for (let i = 0; i < 20; i++) {
          const start = performance.now();
          await enclave.run(code);
          times.push(performance.now() - start);
        }

        const avgTime = times.reduce((a, b) => a + b, 0) / times.length;
        results.push({ toolCalls: toolCallCount, avgTime });
      }

      enclave.dispose();

      console.log('\nTool Call Overhead:');
      for (const { toolCalls, avgTime } of results) {
        console.log(`  ${toolCalls} calls: ${avgTime.toFixed(2)}ms avg`);
      }

      // Calculate overhead per tool call
      if (results.length >= 2) {
        const baseline = results[0].avgTime;
        const withCalls = results[results.length - 1];
        const overheadPerCall = (withCalls.avgTime - baseline) / withCalls.toolCalls;
        console.log(`  Overhead per call: ~${overheadPerCall.toFixed(2)}ms`);
      }

      // Allow 10% tolerance for variance - no-tool-calls should generally be faster than many-tool-calls
      expect(results[0].avgTime).toBeLessThan(results[results.length - 1].avgTime * 1.1);
    });
  });

  describe('Code Complexity Scaling', () => {
    it('measures latency vs code size', async () => {
      const enclave = new Enclave({ securityLevel: 'STANDARD' });

      const results: { size: number; avgTime: number }[] = [];

      for (const varCount of [1, 10, 50, 100]) {
        const vars = Array(varCount)
          .fill(null)
          .map((_, i) => `const v${i} = ${i};`)
          .join('\n');
        const sum = Array(varCount)
          .fill(null)
          .map((_, i) => `v${i}`)
          .join(' + ');

        const code = `
          ${vars}
          return ${sum};
        `;

        // Warmup
        for (let i = 0; i < 3; i++) {
          await enclave.run(code);
        }

        // Measure
        const times: number[] = [];
        for (let i = 0; i < 20; i++) {
          const start = performance.now();
          await enclave.run(code);
          times.push(performance.now() - start);
        }

        const avgTime = times.reduce((a, b) => a + b, 0) / times.length;
        results.push({ size: code.length, avgTime });
      }

      enclave.dispose();

      console.log('\nCode Size Scaling:');
      for (const { size, avgTime } of results) {
        console.log(`  ${size} chars: ${avgTime.toFixed(2)}ms avg`);
      }

      // Execution time should scale reasonably with code size
      expect(results[results.length - 1].avgTime).toBeLessThan(200);
    });
  });

  describe('Operators', () => {
    // `+` is a call of the runtime in every pass of a loop that adds something up. A loop in a context of Node's `vm`, which
    // calls a function of that context behind a proxy, stands for the speed of the machine and of the engine: `+` takes about as
    // long as that call.
    it.each([
      ['double VM', 'double', true],
      ['single VM', 'single', false],
    ] as const)('takes about as long for `+` as for one call (%s)', async (name, key, enabled) => {
      const passes = 200_000;
      const enclave = new Enclave({ doubleVm: { enabled }, timeout: 60_000, maxIterations: 1e9 });
      const inLoop = (statement: string) => async () => {
        const result = await enclave.run(`let x = 0; for (let i = 0; i < ${passes}; i++) { ${statement} } return x;`);
        if (!result.success) throw new Error(`execution failed: ${result.error?.message}`);
      };
      const context = createContext({});
      runInContext(
        `globalThis.add = new Proxy((a, b) => (typeof a === 'number' && typeof b === 'number' ? a + b : NaN), {});`,
        context,
      );
      const calls = new Script(`(() => { let x = 0; for (let i = 0; i < ${passes}; i++) x = add(x, 1); return x; })()`);
      const loops: Record<string, () => unknown> = {
        empty: inLoop(';'),
        plus: inLoop('x = x + 1;'),
        call: () => calls.runInContext(context),
      };

      // The CPU time, and the lowest of several rounds: other processes and the garbage collector are not part of the question
      const lowest: Record<string, number> = {};
      for (let round = 0; round < 8; round++) {
        for (const [kind, run] of Object.entries(loops)) {
          const start = process.cpuUsage();
          await run();
          const { user, system } = process.cpuUsage(start);
          lowest[kind] = Math.min(lowest[kind] ?? Infinity, ((user + system) * 1000) / passes);
        }
      }
      enclave.dispose();

      const plus = lowest['plus'] - lowest['empty'];
      const ratio = plus / lowest['call'];
      console.log(
        `\nOne \`+\` (${name}): ${plus.toFixed(0)}ns, one call ${lowest['call'].toFixed(0)}ns (${ratio.toFixed(2)}x)`,
      );
      const most = 1.8;
      recordMetric(`operators_plus_${key}`, `operators_plus_${key}_ratio`, ratio, 'x', most);

      expect(ratio).toBeLessThanOrEqual(most);
    });
  });

  describe('Memory Usage', () => {
    /** What the heap holds, in bytes, without the garbage and without what the engine keeps for later */
    async function used(): Promise<number> {
      setFlagsFromString('--expose-gc');
      const collect = runInNewContext('gc') as (options: object) => void;
      for (let i = 0; i < 3; i++) {
        // `last-resort` empties the engine's cache of compiled scripts too: before 24.22.0, Node.js 24 keeps about 1 MB there for each run
        collect({ type: 'major', execution: 'sync', flavor: 'last-resort' });
        await new Promise((resolve) => setImmediate(resolve));
      }
      return process.memoryUsage().heapUsed;
    }

    it('measures Enclave instance memory footprint', async () => {
      const memResult = await trackMemory(async () => {
        const enclave = new Enclave({ securityLevel: 'STANDARD' });
        await enclave.run('return 42');
        return enclave;
      });

      console.log('\nEnclave Memory Footprint:');
      console.log(formatMemorySummary(memResult));

      // Cleanup
      memResult.result.dispose();

      // Instance should use less than 10MB
      expect(memResult.peakHeapUsed - memResult.baseline.heapUsed).toBeLessThan(10 * 1024 * 1024);
    });

    it('measures memory with repeated executions', async () => {
      const enclave = new Enclave({ securityLevel: 'STANDARD' });

      const before = await used();
      const memResult = await trackMemory(async () => {
        for (let i = 0; i < 100; i++) {
          await enclave.run(`return ${i}`);
        }
        return null;
      });

      console.log('\n100 Executions Memory:');
      console.log(formatMemorySummary(memResult));

      const growth = (await used()) - before;
      enclave.dispose();

      // Memory should not grow unboundedly
      expect(growth).toBeLessThan(100 * 1024 * 1024); // Less than 100MB growth
    });

    it('keeps nothing of enclaves that were disposed', async () => {
      const cycles = async (): Promise<void> => {
        for (let i = 0; i < 10; i++) {
          const enclave = new Enclave({ securityLevel: 'STANDARD' });
          await enclave.run('return 42');
          enclave.dispose();
        }
      };

      await cycles(); // warmup: what is made once
      const baseline = await used();
      await cycles();
      const delta = (await used()) - baseline;

      console.log(`\nMemory after 10 create/dispose cycles: ${formatBytes(delta)}`);

      // The realms of 10 runs take 6 to 16 MB, by the version of Node.js
      expect(delta).toBeLessThan(2 * 1024 * 1024);
    });
  });

  describe('Sustained Load', () => {
    /** Average time of `count` executions in milliseconds. */
    async function averageMs(enclave: Enclave, count: number, nextScript: () => string): Promise<number> {
      const start = performance.now();
      for (let i = 0; i < count; i++) {
        const result = await enclave.run(nextScript());
        if (!result.success) throw new Error(`execution failed: ${result.error?.message}`);
      }
      return (performance.now() - start) / count;
    }

    // The engine keeps every script it compiled for several garbage collections and looks each
    // new source up among them. Sources it cannot tell apart by their hash (V8 hashes a long
    // string by its length alone) are compared in full, so an execution used to get slower with
    // every earlier execution whose bootstrap had the same length: the same script again on an
    // engine where compiled code is not shared (see sandbox-script.ts), or scripts that differ
    // in a few characters on any engine.
    it.each([
      ['one script, repeated', 'repeated', () => 'return 42'],
      ['different scripts of one length', 'same_length', (i: number) => `return ${100000 + i}`],
    ] as const)('execution time does not grow as executions accumulate (%s)', async (_name, key, script) => {
      const enclave = new Enclave({ securityLevel: 'STANDARD' });
      let executions = 0;
      const next = () => script(executions++);

      await averageMs(enclave, 50, next); // warmup
      const early = await averageMs(enclave, 150, next);
      await averageMs(enclave, 1000, next);
      const late = await averageMs(enclave, 150, next);

      enclave.dispose();

      const ratio = late / early;
      console.log(`\nSustained load (${_name}):`);
      console.log(`  executions 50-200: ${early.toFixed(2)}ms avg`);
      console.log(`  executions 1200-1350: ${late.toFixed(2)}ms avg (${ratio.toFixed(2)}x)`);

      recordMetric(`sustained_load_${key}`, `sustained_load_${key}_slowdown`, ratio, 'x', 2);

      expect(ratio).toBeLessThan(2);
    });
  });
});
