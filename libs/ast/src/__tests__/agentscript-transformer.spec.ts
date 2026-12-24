/**
 * AgentScript Transformer Tests
 *
 * Tests the transformation of AgentScript code:
 * - Script wrapping in async function __ag_main()
 * - Whitelist-based identifier transformation
 * - Loop transformations
 */

import { transformAgentScript, isWrappedInMain, unwrapFromMain } from '../agentscript-transformer';

describe('AgentScript Transformer', () => {
  describe('Script Wrapping', () => {
    it('should wrap simple code in async function __ag_main()', () => {
      const input = `const users = await callTool('users:list', {});`;

      const output = transformAgentScript(input, {
        wrapInMain: true,
        transformCallTool: false,
        transformLoops: false,
      });

      expect(output).toContain('async function __ag_main()');
      expect(output).toContain('const users = await callTool');
    });

    it('should wrap multiple statements', () => {
      const input = `
        const users = await callTool('users:list', {});
        const result = users.items.map(u => u.name);
        return result;
      `;

      const output = transformAgentScript(input, {
        wrapInMain: true,
        transformCallTool: false,
        transformLoops: false,
      });

      expect(output).toContain('async function __ag_main()');
      expect(output).toContain('const users');
      expect(output).toContain('const result');
      expect(output).toContain('return result');
    });

    it('should double-wrap if caller does not check isWrappedInMain first', () => {
      const input = `
        async function __ag_main() {
          const data = await callTool('getData', {});
          return data;
        }
      `;

      // Check if already wrapped
      expect(isWrappedInMain(input)).toBe(true);

      // Transform anyway (user's responsibility to check isWrappedInMain first)
      const output = transformAgentScript(input, {
        wrapInMain: true,
        transformCallTool: false,
        transformLoops: false,
      });

      // Double-wrapping occurs - caller must check isWrappedInMain first to prevent this
      const mainCount = (output.match(/__ag_main/g) || []).length;
      expect(mainCount).toBeGreaterThanOrEqual(2); // Nested
    });
  });

  describe('Whitelist-based Identifier Transformation', () => {
    it('should transform callTool → __safe_callTool', () => {
      const input = `const users = await callTool('users:list', {});`;

      const output = transformAgentScript(input, {
        wrapInMain: false,
        transformCallTool: true,
        transformLoops: false,
      });

      expect(output).toContain('__safe_callTool');
      // Verify no standalone callTool (without __safe_ prefix)
      // Use regex to match callTool that's NOT preceded by __safe_
      expect(output).not.toMatch(/(?<!__safe_)callTool\(/);
    });

    it('should NOT transform whitelisted globals (Math, JSON, Array, etc.)', () => {
      const input = `
        const max = Math.max(1, 2, 3);
        const str = JSON.stringify({ foo: 'bar' });
        const arr = Array.from([1, 2, 3]);
        const num = Number(42);
        const date = Date.now();
      `;

      const output = transformAgentScript(input, {
        wrapInMain: false,
        transformCallTool: true,
        transformLoops: false,
      });

      // These should NOT be transformed
      expect(output).toContain('Math.max');
      expect(output).toContain('JSON.stringify');
      expect(output).toContain('Array.from');
      expect(output).toContain('Number(42)');
      expect(output).toContain('Date.now');

      // They should NOT have __safe_ prefix
      expect(output).not.toContain('__safe_Math');
      expect(output).not.toContain('__safe_JSON');
      expect(output).not.toContain('__safe_Array');
      expect(output).not.toContain('__safe_Number');
      expect(output).not.toContain('__safe_Date');
    });

    it('should NOT transform locally-declared variables and parameters', () => {
      const input = `
        const users = await callTool('users:list', {});
        const result = users.items.map(u => u.name);
        return result;
      `;

      const output = transformAgentScript(input, {
        wrapInMain: false,
        transformCallTool: true,
        transformLoops: false,
      });

      // callTool should be transformed (it's a global)
      expect(output).toContain('__safe_callTool');

      // Local variables should NOT be transformed
      // The transformer correctly skips locally-declared identifiers
      expect(output).not.toContain('__safe_users');
      expect(output).not.toContain('__safe_result');

      // Variable declarations should be preserved as-is
      expect(output).toContain('const users');
      expect(output).toContain('const result');

      // References to locals should also be preserved
      expect(output).toContain('users.items');
      expect(output).toContain('return result');
    });

    it('should NOT transform property access on locally-declared variables', () => {
      const input = `
        const users = await callTool('users:list', {});
        const names = users.items.map(u => u.name);
      `;

      const output = transformAgentScript(input, {
        wrapInMain: false,
        transformCallTool: true,
        transformLoops: false,
      });

      // Local variables should NOT be transformed
      // The transformer correctly identifies locally-declared identifiers
      expect(output).toContain('users.items');
      expect(output).not.toContain('__safe_users');

      // Arrow function parameter references should also NOT be transformed
      expect(output).toContain('u.name');
      expect(output).not.toContain('__safe_u');
    });

    it('should NOT transform keywords and literals', () => {
      const input = `
        const x = null;
        const y = undefined;
        const z = true;
        if (isNaN(x)) return false;
        for (let i = 0; i < 10; i++) {
          console.log(i);
        }
      `;

      const output = transformAgentScript(input, {
        wrapInMain: false,
        transformCallTool: true,
        transformLoops: false,
      });

      // Keywords should NOT be transformed
      expect(output).toContain('null');
      expect(output).toContain('undefined');
      expect(output).toContain('true');
      expect(output).toContain('false');
      expect(output).toContain('return');
      expect(output).toContain('if');
      expect(output).toContain('for');
      expect(output).toContain('let');
      expect(output).toContain('const');

      // isNaN is whitelisted
      expect(output).toContain('isNaN');
      expect(output).not.toContain('__safe_isNaN');
    });
  });

  describe('Loop Transformation', () => {
    it('should transform for-of loops with __safe_forOf', () => {
      const input = `
        for (const user of users.items) {
          console.log(user.name);
        }
      `;

      const output = transformAgentScript(input, {
        wrapInMain: false,
        transformCallTool: false,
        transformLoops: true,
      });

      expect(output).toContain('__safe_forOf');
      expect(output).toContain('for (const user of __safe_forOf');
    });

    it('should transform nested for-of loops', () => {
      const input = `
        for (const user of users) {
          for (const item of user.items) {
            console.log(item);
          }
        }
      `;

      const output = transformAgentScript(input, {
        wrapInMain: false,
        transformCallTool: false,
        transformLoops: true,
      });

      // Should have two __safe_forOf calls
      const matches = output.match(/__safe_forOf/g);
      expect(matches).toBeTruthy();
      expect(matches!.length).toBe(2);
    });

    it('should inject iteration counter for basic for loop', () => {
      const input = `
        for (let i = 0; i < 10; i++) {
          doSomething(i);
        }
      `;

      const output = transformAgentScript(input, {
        wrapInMain: false,
        transformCallTool: false,
        transformLoops: true,
      });

      // Should have counter declaration
      expect(output).toMatch(/let __iter_\d+ = 0/);
      // Should have iteration check
      expect(output).toContain('__maxIterations');
      // Original loop structure should be preserved
      expect(output).toContain('for (let i = 0; i < 10; i++)');
    });

    it('should inject iteration counter for while loop', () => {
      const input = `
        while (x < 10) {
          x++;
        }
      `;

      const output = transformAgentScript(input, {
        wrapInMain: false,
        transformCallTool: false,
        transformLoops: true,
      });

      // Should have counter declaration
      expect(output).toMatch(/let __iter_\d+ = 0/);
      // Should have iteration check
      expect(output).toContain('__maxIterations');
      // Original loop structure should be preserved
      expect(output).toContain('while (x < 10)');
    });

    it('should inject iteration counter for do-while loop', () => {
      const input = `
        do {
          x++;
        } while (x < 10);
      `;

      const output = transformAgentScript(input, {
        wrapInMain: false,
        transformCallTool: false,
        transformLoops: true,
      });

      // Should have counter declaration
      expect(output).toMatch(/let __iter_\d+ = 0/);
      // Should have iteration check
      expect(output).toContain('__maxIterations');
      // Original loop structure should be preserved
      expect(output).toContain('do {');
      expect(output).toContain('while (x < 10)');
    });

    it('should use unique counter names for nested loops', () => {
      const input = `
        for (let i = 0; i < 10; i++) {
          for (let j = 0; j < 10; j++) {
            sum += i * j;
          }
        }
      `;

      const output = transformAgentScript(input, {
        wrapInMain: false,
        transformCallTool: false,
        transformLoops: true,
      });

      // Should have two different counter declarations
      expect(output).toContain('let __iter_0 = 0');
      expect(output).toContain('let __iter_1 = 0');
    });

    it('should handle for loop with empty body', () => {
      const input = `for (let i = 0; i < 10; i++);`;

      const output = transformAgentScript(input, {
        wrapInMain: false,
        transformCallTool: false,
        transformLoops: true,
      });

      // Should still inject counter check
      expect(output).toContain('__maxIterations');
    });

    it('should preserve break statement in for loop', () => {
      const input = `
        for (let i = 0; i < 100; i++) {
          if (arr[i] === target) break;
          sum += arr[i];
        }
      `;

      const output = transformAgentScript(input, {
        wrapInMain: false,
        transformCallTool: false,
        transformLoops: true,
      });

      // break should be preserved
      expect(output).toContain('break');
      // iteration check should be present
      expect(output).toContain('__maxIterations');
    });

    it('should preserve continue statement in for loop', () => {
      const input = `
        for (let i = 0; i < 100; i++) {
          if (arr[i] < 0) continue;
          sum += arr[i];
        }
      `;

      const output = transformAgentScript(input, {
        wrapInMain: false,
        transformCallTool: false,
        transformLoops: true,
      });

      // continue should be preserved
      expect(output).toContain('continue');
      // iteration check should be present
      expect(output).toContain('__maxIterations');
    });

    it('should handle mixed loop types', () => {
      const input = `
        for (let i = 0; i < n; i++) {
          while (condition) {
            do {
              process();
            } while (innerCondition);
          }
        }
      `;

      const output = transformAgentScript(input, {
        wrapInMain: false,
        transformCallTool: false,
        transformLoops: true,
      });

      // Should have three different counter declarations
      expect(output).toContain('__iter_0');
      expect(output).toContain('__iter_1');
      expect(output).toContain('__iter_2');
    });

    it.each([
      ['the body of an if', 'if (n) for (let i = 0; i < n; i++) work(i);'],
      ['the body of an else', 'if (n) work(); else while (more()) work();'],
      ['the body of another loop', 'for (const row of rows) for (let i = 0; i < n; i++) do work(i); while (more());'],
      [
        'a case of a switch',
        'switch (n) { case 1: for (let i = 0; i < n; i++) work(i); break; default: while (more()) work(); }',
      ],
      ['behind a label', 'outer: for (;;) { while (more()) { break outer; } }'],
      ['behind a label in an if', 'if (n) outer: for (;;) { break outer; }'],
    ])('declares the counter of a loop that is %s right before it', (_name, input) => {
      const output = transformAgentScript(input, { wrapInMain: false, transformCallTool: false, transformLoops: true });

      const counters = [...output.matchAll(/\+\+(__iter_\d+)/g)].map((match) => match[1]);
      expect(counters).toHaveLength((input.match(/for \((let|;)|while \(/g) ?? []).length);
      for (const counter of counters) {
        const declared = output.match(new RegExp(`let ${counter} = 0;\\s*(outer:\\s*)?(for|while|do)\\b`, 'g'));
        expect(declared).toHaveLength(1);
      }
    });
  });

  describe('Combined Transformations', () => {
    it('should apply all transformations together', () => {
      const input = `
        const users = await callTool('users:list', { limit: 100 });
        const results = [];

        for (const user of users.items) {
          const data = await callTool('users:getData', { id: user.id });
          if (data.active) {
            results.push({
              id: data.id,
              name: data.name,
              score: Math.round(data.score)
            });
          }
        }

        return results;
      `;

      const output = transformAgentScript(input, {
        wrapInMain: true,
        transformCallTool: true,
        transformLoops: true,
      });

      // Should be wrapped
      expect(output).toContain('async function __ag_main()');

      // callTool should be transformed (it's a global)
      expect(output).toContain('__safe_callTool');

      // Loops should be transformed
      expect(output).toContain('__safe_forOf');

      // Math should NOT be transformed (whitelisted)
      expect(output).toContain('Math.round');
      expect(output).not.toContain('__safe_Math');

      // Locally-declared variables should NOT be transformed
      // The transformer correctly skips locally-declared identifiers
      expect(output).not.toContain('__safe_users');
      expect(output).not.toContain('__safe_data');
      expect(output).not.toContain('__safe_results');

      // References to locals should be preserved
      expect(output).toContain('users.items');
      expect(output).toContain('data.active');
      expect(output).toContain('results.push');
    });

    it('should handle complex orchestration script', () => {
      const input = `
        const users = await callTool('users:list', {
          limit: 100,
          filter: { role: 'admin', active: true }
        });

        const aggregated = [];

        for (const user of users.items) {
          const invoices = await callTool('billing:listInvoices', {
            userId: user.id,
            status: 'unpaid'
          });

          if (invoices.items.length > 0) {
            const totalAmount = invoices.items.reduce((sum, inv) => sum + inv.amount, 0);
            aggregated.push({
              userId: user.id,
              userName: user.name,
              unpaidCount: invoices.items.length,
              totalAmount: Math.round(totalAmount * 100) / 100
            });
          }
        }

        return aggregated.sort((a, b) => b.totalAmount - a.totalAmount);
      `;

      const output = transformAgentScript(input);

      // All transformations should be applied
      expect(output).toContain('async function __ag_main()');
      expect(output).toContain('__safe_callTool');
      expect(output).toContain('__safe_forOf');
      expect(output).toContain('Math.round'); // Not transformed
    });
  });

  describe('Helper Functions', () => {
    describe('isWrappedInMain', () => {
      it('should detect wrapped code', () => {
        const wrapped = `
          async function __ag_main() {
            const data = await callTool('getData', {});
            return data;
          }
        `;

        expect(isWrappedInMain(wrapped)).toBe(true);
      });

      it('should detect non-wrapped code', () => {
        const notWrapped = `const data = await callTool('getData', {});`;

        expect(isWrappedInMain(notWrapped)).toBe(false);
      });

      it('should detect non-async function', () => {
        const notAsync = `
          function __ag_main() {
            return 42;
          }
        `;

        expect(isWrappedInMain(notAsync)).toBe(false);
      });

      it('should detect different function name', () => {
        const differentName = `
          async function myFunction() {
            return 42;
          }
        `;

        expect(isWrappedInMain(differentName)).toBe(false);
      });
    });

    describe('unwrapFromMain', () => {
      it('should unwrap code from __ag_main', () => {
        const wrapped = `
          async function __ag_main() {
            const data = await callTool('getData', {});
            return data;
          }
        `;

        const unwrapped = unwrapFromMain(wrapped);

        expect(unwrapped).toContain('const data = await callTool');
        expect(unwrapped).toContain('return data');
        expect(unwrapped).not.toContain('async function __ag_main');
      });

      it('should return unchanged if not wrapped', () => {
        const notWrapped = `const data = await callTool('getData', {});`;

        const result = unwrapFromMain(notWrapped);

        expect(result).toBe(notWrapped);
      });

      it('should handle invalid code gracefully', () => {
        const invalid = `this is not valid javascript {{{`;

        const result = unwrapFromMain(invalid);

        expect(result).toBe(invalid); // Returns unchanged
      });
    });
  });

  describe('Edge Cases', () => {
    it('should handle empty code', () => {
      // Empty code is valid and can be parsed - produces empty program
      const output = transformAgentScript('', {
        wrapInMain: false,
        transformCallTool: false,
        transformLoops: false,
      });

      // Should produce empty or minimal output
      expect(typeof output).toBe('string');
    });

    it('should handle only comments', () => {
      const input = `
        // This is a comment
        /* This is a block comment */
      `;

      const output = transformAgentScript(input, {
        wrapInMain: true,
        transformCallTool: false,
        transformLoops: false,
      });

      expect(output).toContain('async function __ag_main()');
    });

    it('should handle invalid syntax gracefully', () => {
      const invalid = `this is not valid javascript {{{`;

      expect(() => {
        transformAgentScript(invalid);
      }).toThrow('Failed to parse AgentScript code');
    });

    it('should preserve nested arrow functions', () => {
      const input = `
        const result = data.items
          .map(x => x.values.map(v => v * 2))
          .filter(arr => arr.length > 0)
          .reduce((acc, arr) => [...acc, ...arr], []);
      `;

      const output = transformAgentScript(input, {
        wrapInMain: false,
        transformCallTool: true,
        transformLoops: false,
      });

      // Should still have valid arrow functions
      expect(output).toContain('=>');
      // References should be transformed
      expect(output).toContain('__safe_data');
    });

    it('should handle destructuring - object pattern', () => {
      const input = `
        const { items, total } = await callTool('getData', {});
        const [first, ...rest] = items;
        return { items, total, first };
      `;

      const output = transformAgentScript(input, {
        wrapInMain: false,
        transformCallTool: true,
        transformLoops: false,
      });

      // callTool should be transformed (it's a global)
      expect(output).toContain('__safe_callTool');

      // Destructured variables should NOT be transformed (they are local declarations)
      expect(output).not.toContain('__safe_items');
      expect(output).not.toContain('__safe_total');
      expect(output).not.toContain('__safe_first');
      expect(output).not.toContain('__safe_rest');

      // References to destructured variables should be preserved
      expect(output).toContain('= items'); // Reference in array destructuring RHS
    });

    it('should handle destructuring - with defaults', () => {
      const input = `
        const { name = 'default', age = 18 } = user;
        return name + age;
      `;

      const output = transformAgentScript(input, {
        wrapInMain: false,
        transformCallTool: true,
        transformLoops: false,
      });

      // Destructured variables should NOT be transformed
      expect(output).not.toContain('__safe_name');
      expect(output).not.toContain('__safe_age');

      // user is not declared locally, so it should be transformed
      expect(output).toContain('__safe_user');
    });

    it('should handle destructuring - with aliases', () => {
      const input = `
        const { data: result, count: total } = await callTool('getData', {});
        return result + total;
      `;

      const output = transformAgentScript(input, {
        wrapInMain: false,
        transformCallTool: true,
        transformLoops: false,
      });

      // The aliases (result, total) are the local bindings, not data/count
      expect(output).not.toContain('__safe_result');
      expect(output).not.toContain('__safe_total');

      // callTool should be transformed
      expect(output).toContain('__safe_callTool');
    });

    it('should handle destructuring - nested', () => {
      const input = `
        const { user: { name, email }, meta: { timestamp } } = await callTool('getData', {});
        return name + email + timestamp;
      `;

      const output = transformAgentScript(input, {
        wrapInMain: false,
        transformCallTool: true,
        transformLoops: false,
      });

      // Nested destructured variables should NOT be transformed
      expect(output).not.toContain('__safe_name');
      expect(output).not.toContain('__safe_email');
      expect(output).not.toContain('__safe_timestamp');
    });

    it('should handle destructuring - rest patterns', () => {
      const input = `
        const { first, ...remaining } = await callTool('getData', {});
        const [head, ...tail] = items;
        return { first, remaining, head, tail };
      `;

      const output = transformAgentScript(input, {
        wrapInMain: false,
        transformCallTool: true,
        transformLoops: false,
      });

      // Rest pattern variables should NOT be transformed
      expect(output).not.toContain('__safe_first');
      expect(output).not.toContain('__safe_remaining');
      expect(output).not.toContain('__safe_head');
      expect(output).not.toContain('__safe_tail');

      // items is not declared, should be transformed
      expect(output).toContain('__safe_items');
    });

    it('should handle destructuring - function parameters', () => {
      const input = `
        const fn = ({ name, age }) => name + age;
        const fn2 = ([first, second]) => first + second;
        return fn({ name: 'test', age: 20 });
      `;

      const output = transformAgentScript(input, {
        wrapInMain: false,
        transformCallTool: true,
        transformLoops: false,
      });

      // Destructured function parameters should NOT be transformed
      expect(output).not.toContain('__safe_name');
      expect(output).not.toContain('__safe_age');
      expect(output).not.toContain('__safe_first');
      expect(output).not.toContain('__safe_second');
    });

    it('should handle destructuring - for-of loop', () => {
      const input = `
        const data = await callTool('getData', {});
        for (const { id, name } of data.items) {
          console.log(id, name);
        }
      `;

      const output = transformAgentScript(input, {
        wrapInMain: false,
        transformCallTool: true,
        transformLoops: true,
      });

      // Loop destructured variables should NOT be transformed
      expect(output).not.toContain('__safe_id');
      expect(output).not.toContain('__safe_name');

      // data should NOT be transformed (locally declared)
      expect(output).not.toContain('__safe_data');
    });
  });
});
