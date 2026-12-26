import * as acorn from 'acorn';
import { generate } from 'astring';
import {
  extractLargeStrings,
  guardComputedMemberKeys,
  shouldExtract,
  transformConcatenation,
  transformTemplateLiterals,
} from '../transforms';

describe('String Extraction Transform', () => {
  const parseCode = (code: string) =>
    acorn.parse(code, {
      ecmaVersion: 'latest',
      sourceType: 'module',
    });

  describe('extractLargeStrings', () => {
    it('should extract strings exceeding threshold', () => {
      const code = `const large = "${'x'.repeat(100)}";`;
      const ast = parseCode(code);
      const extracted: string[] = [];

      const result = extractLargeStrings(ast, {
        threshold: 50,
        onExtract: (value) => {
          extracted.push(value);
          return `__REF_${extracted.length}__`;
        },
      });

      expect(result.extractedCount).toBe(1);
      expect(result.extractedBytes).toBe(100);
      expect(extracted).toHaveLength(1);
      expect(extracted[0]).toBe('x'.repeat(100));

      const output = generate(ast);
      expect(output).toContain('__REF_1__');
      expect(output).not.toContain('x'.repeat(100));
    });

    it('should not extract strings below threshold', () => {
      const code = `const small = "hello";`;
      const ast = parseCode(code);
      const extracted: string[] = [];

      const result = extractLargeStrings(ast, {
        threshold: 50,
        onExtract: (value) => {
          extracted.push(value);
          return `__REF_${extracted.length}__`;
        },
      });

      expect(result.extractedCount).toBe(0);
      expect(extracted).toHaveLength(0);

      const output = generate(ast);
      expect(output).toContain('hello');
    });

    it('should extract multiple large strings', () => {
      const code = `
        const a = "${'a'.repeat(100)}";
        const b = "${'b'.repeat(100)}";
        const c = "small";
      `;
      const ast = parseCode(code);
      const extracted: string[] = [];

      const result = extractLargeStrings(ast, {
        threshold: 50,
        onExtract: (value) => {
          extracted.push(value);
          return `__REF_${extracted.length}__`;
        },
      });

      expect(result.extractedCount).toBe(2);
      expect(extracted).toHaveLength(2);

      const output = generate(ast);
      expect(output).toContain('__REF_1__');
      expect(output).toContain('__REF_2__');
      expect(output).toContain('small');
    });

    it('should extract static template literals', () => {
      const code = `const large = \`${'x'.repeat(100)}\`;`;
      const ast = parseCode(code);
      const extracted: string[] = [];

      const result = extractLargeStrings(ast, {
        threshold: 50,
        onExtract: (value) => {
          extracted.push(value);
          return `__REF_${extracted.length}__`;
        },
      });

      expect(result.extractedCount).toBe(1);
      expect(extracted[0]).toBe('x'.repeat(100));
    });

    it('should not extract template literals with expressions', () => {
      const largeStr = 'x'.repeat(100);
      const code = `const mixed = \`prefix\${variable}${largeStr}\`;`;
      const ast = parseCode(code);
      const extracted: string[] = [];

      const result = extractLargeStrings(ast, {
        threshold: 50,
        onExtract: (value) => {
          extracted.push(value);
          return `__REF_${extracted.length}__`;
        },
      });

      expect(result.extractedCount).toBe(0);
    });

    it('should return reference IDs in result', () => {
      const code = `const a = "${'a'.repeat(100)}"; const b = "${'b'.repeat(100)}";`;
      const ast = parseCode(code);
      let counter = 0;

      const result = extractLargeStrings(ast, {
        threshold: 50,
        onExtract: () => `__REF_${++counter}__`,
      });

      expect(result.referenceIds).toEqual(['__REF_1__', '__REF_2__']);
    });

    it('should handle non-string literals', () => {
      const code = `const num = 12345; const bool = true; const nul = null;`;
      const ast = parseCode(code);

      const result = extractLargeStrings(ast, {
        threshold: 1,
        onExtract: () => '__REF__',
      });

      expect(result.extractedCount).toBe(0);
    });

    it('should handle strings in nested structures', () => {
      const code = `
        const obj = {
          key: "${'x'.repeat(100)}",
          nested: {
            deep: "${'y'.repeat(100)}"
          }
        };
      `;
      const ast = parseCode(code);
      const extracted: string[] = [];

      const result = extractLargeStrings(ast, {
        threshold: 50,
        onExtract: (value) => {
          extracted.push(value);
          return `__REF_${extracted.length}__`;
        },
      });

      expect(result.extractedCount).toBe(2);
    });

    it('should handle strings in function arguments', () => {
      const code = `callTool("toolName", { data: "${'x'.repeat(100)}" });`;
      const ast = parseCode(code);
      const extracted: string[] = [];

      const result = extractLargeStrings(ast, {
        threshold: 50,
        onExtract: (value) => {
          extracted.push(value);
          return `__REF_${extracted.length}__`;
        },
      });

      expect(result.extractedCount).toBe(1);
      expect(extracted[0]).toBe('x'.repeat(100));

      const output = generate(ast);
      expect(output).toContain('toolName'); // Not extracted (below threshold)
      expect(output).toContain('__REF_1__');
    });
  });

  describe('shouldExtract', () => {
    it('should return true for strings at or above threshold', () => {
      expect(shouldExtract('x'.repeat(100), 100)).toBe(true);
      expect(shouldExtract('x'.repeat(101), 100)).toBe(true);
    });

    it('should return false for strings below threshold', () => {
      expect(shouldExtract('x'.repeat(99), 100)).toBe(false);
      expect(shouldExtract('hello', 100)).toBe(false);
    });

    it('should handle multi-byte characters', () => {
      // Each emoji is 4 bytes in UTF-8
      const emoji = '\u{1F600}'; // Grinning face
      expect(Buffer.byteLength(emoji)).toBe(4);

      // 25 emojis = 100 bytes
      expect(shouldExtract(emoji.repeat(25), 100)).toBe(true);
      expect(shouldExtract(emoji.repeat(24), 100)).toBe(false);
    });
  });
});

describe('Concatenation Transform', () => {
  const parseCode = (code: string) =>
    acorn.parse(code, {
      ecmaVersion: 'latest',
      sourceType: 'module',
    });

  describe('transformConcatenation', () => {
    it('should transform simple concatenation', () => {
      const code = `const result = a + b;`;
      const ast = parseCode(code);

      const result = transformConcatenation(ast);

      expect(result.transformedCount).toBe(1);

      const output = generate(ast);
      expect(output).toContain('__safe_concat(a, b)');
    });

    it('should transform chained concatenation', () => {
      const code = `const result = a + b + c;`;
      const ast = parseCode(code);

      const result = transformConcatenation(ast);

      expect(result.transformedCount).toBe(2);

      const output = generate(ast);
      // a + b + c becomes __safe_concat(__safe_concat(a, b), c)
      expect(output).toContain('__safe_concat(__safe_concat(a, b), c)');
    });

    it('should not transform other operators', () => {
      const code = `const result = a - b * c / d;`;
      const ast = parseCode(code);

      const result = transformConcatenation(ast);

      expect(result.transformedCount).toBe(0);

      const output = generate(ast);
      expect(output).not.toContain('__safe_concat');
    });

    it('should use custom prefix', () => {
      const code = `const result = a + b;`;
      const ast = parseCode(code);

      transformConcatenation(ast, { prefix: '__custom_' });

      const output = generate(ast);
      expect(output).toContain('__custom_concat(a, b)');
    });

    it('should use custom function name', () => {
      const code = `const result = a + b;`;
      const ast = parseCode(code);

      transformConcatenation(ast, { functionName: 'add' });

      const output = generate(ast);
      expect(output).toContain('__safe_add(a, b)');
    });

    it('should transform string literal concatenation', () => {
      const code = `const result = "hello" + " " + "world";`;
      const ast = parseCode(code);

      const result = transformConcatenation(ast);

      expect(result.transformedCount).toBe(2);

      const output = generate(ast);
      expect(output).toContain('__safe_concat');
    });

    it('should transform concatenation in expressions', () => {
      const code = `callTool("tool", { data: prefix + suffix });`;
      const ast = parseCode(code);

      const result = transformConcatenation(ast);

      expect(result.transformedCount).toBe(1);

      const output = generate(ast);
      expect(output).toContain('__safe_concat(prefix, suffix)');
    });

    describe('compound assignment', () => {
      const rewrite = (code: string, config?: Parameters<typeof transformConcatenation>[1]) => {
        const ast = acorn.parse(code, {
          ecmaVersion: 'latest',
          sourceType: 'script',
          allowReturnOutsideFunction: true,
        });
        const { transformedCount } = transformConcatenation(ast, config);
        return { transformedCount, output: generate(ast).replace(/\s+/g, ' ').trim() };
      };

      it.each([
        ['text += more;', 'text = __safe_concat(text, more);'],
        ['o.text += more;', 'o.text = __safe_concat(o.text, more);'],
        ['list[i] += more;', 'list[i] = __safe_concat(list[i], more);'],
      ])('writes the target of `%s` twice', (code, expected) => {
        expect(rewrite(code)).toEqual({ transformedCount: 1, output: expected });
      });

      it.each([
        ['an element', `at('object', o)[at('key', key)] += 'v';`],
        ['an element, with a value that calls a function', `at('object', o)[at('key', key)] += at('value', 'v');`],
      ])('guards the key of %s once, and reads and writes under what the guard returned', (_what, statement) => {
        const parse = (code: string) => acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'script' });
        const ast = parse(statement);
        transformConcatenation(ast);
        const events: string[] = [];
        const at = (name: string, value: unknown) => {
          events.push(name);
          return value;
        };
        const o = { x: 'o' };
        const key = { toString: () => String(at('conversion', 'x')) };

        expect(guardComputedMemberKeys(ast, parse).guardedCount).toBe(1);
        new Function('at', 'o', 'key', '__safe_concat', generate(ast))(at, o, key, (a: string, b: string) => a + b);

        expect(o).toEqual({ x: 'ov' });
        expect(events.slice(0, 3)).toEqual(['object', 'key', 'conversion']);
        expect(events.filter((event) => event === 'conversion')).toHaveLength(1);
      });

      it('hands a number, a string and a symbol on as they are, and makes a text of any other key', () => {
        const ast = parseCode('keys.map((key) => (probe[key], key))');
        guardComputedMemberKeys(ast, (source) => parseCode(source));
        const read: unknown[] = [];
        // (A stand-in for `String`: the guard makes a text only where it needs one)
        const text = jest.fn((value: unknown) => String(value));
        const probe = new Proxy({}, { get: (_target, key) => read.push(key) });
        const symbol = Symbol('key');
        const keys = [1, -0, 1.5, NaN, 'name', symbol, null, { toString: () => 'made' }];
        new Function('keys', 'probe', 'String', generate(ast))(keys, probe, text);

        expect(read).toEqual(['1', '0', '1.5', 'NaN', 'name', symbol, 'null', 'made']);
        expect(text.mock.calls.map(([value]) => value)).toEqual([null, keys[7]]);
      });

      it.each([['0'], ['NaN'], ['Infinity'], ['-1'], ['1.5']])('refuses the number of a refused key: %s', (refused) => {
        const ast = parseCode('const read = probe[key];');
        const options = { blockedKeys: ['constructor', refused], throwOnBlocked: true };
        guardComputedMemberKeys(ast, (source) => parseCode(source), options);
        const read = new Function('probe', 'key', `${generate(ast)} return read;`);

        for (const key of [refused, Number(refused)]) {
          expect(() => read({ [refused]: 1 }, key)).toThrow(`access to '${refused}' is blocked`);
        }
        expect(read({ 7: 'seven' }, 7)).toBe('seven');
      });

      it.each([
        ['an assignment', 'o[k] = 1;'],
        ['a compound assignment', 'o[k] ||= 1;'],
        ['an update', 'o[k]++;'],
        ['an array pattern', '[o[k]] = [1];'],
        ['an object pattern with a default', '({ a: o[k] = 1 } = {});'],
        ['a rest element', '[...o[k]] = [1];'],
        ['the target of a for...of loop', 'for (o[k] of [1]) {}'],
        ['the target of a for...in loop', 'for (o[k] in { a: 1 }) {}'],
        ['a rewritten `+=`', '((object, __ag_key) => object[__ag_key] = object[__ag_key] + 1)(o, k);'],
      ])('refuses a write under a refused key also where it does not throw for a read: %s', (_name, source) => {
        const run = (key: string) => {
          const o: Record<string, unknown> = {};
          const ast = parseCode(source);
          guardComputedMemberKeys(ast, parseCode, { blockedKeys: ['constructor'], throwOnBlocked: false });
          let error: unknown;
          try {
            new Function('o', 'k', generate(ast))(o, key);
          } catch (thrown) {
            error = thrown;
          }
          return { keys: Object.keys(o), refused: error instanceof TypeError };
        };
        expect(run('constructor')).toEqual({ keys: [], refused: true });
        expect(run('name')).toEqual({ keys: ['name'], refused: false });
      });

      it('gives undefined for a read under a refused key where it does not throw, whatever the object has', () => {
        const ast = parseCode('const read = [o[k], typeof o[k], o?.[k], delete o[k], o[other[k] ?? "name"]];');
        guardComputedMemberKeys(ast, parseCode, { blockedKeys: ['constructor'], throwOnBlocked: false });
        const members = { undefined: 'its own', __ag_refusedKey: 'its own', name: 'a name' };
        const o = { ...members };
        const read = new Function('o', 'other', 'k', `${generate(ast)} return read;`)(o, {}, 'constructor');

        expect(read).toEqual([undefined, 'undefined', undefined, true, 'a name']);
        expect(o).toEqual(members);
      });

      it('makes a new key for each refused read, with the function of the runtime where there is one', () => {
        const keys = (names: string[], values: unknown[]) => {
          const ast = parseCode('o[k]; o[k];');
          guardComputedMemberKeys(ast, parseCode, { blockedKeys: ['constructor'], throwOnBlocked: false });
          const seen: Array<string | symbol> = [];
          const o = new Proxy({}, { get: (_target, key) => void seen.push(key) });
          new Function('o', 'k', ...names, generate(ast))(o, 'constructor', ...values);
          return seen;
        };
        const [first, second] = keys([], []);
        expect([typeof first, typeof second]).toEqual(['symbol', 'symbol']);
        expect(first).not.toBe(second);

        let made = 0;
        const own = keys(['__safe_refusedKey', 'Symbol'], [() => `key ${++made}`, undefined]);
        expect(own).toEqual(['key 1', 'key 2']);
      });

      it('keeps the directives of a program first, so a strict program stays strict', () => {
        const source = `'use strict'; 'another directive'; o[k] = function () { return this === undefined; };`;
        const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
        guardComputedMemberKeys(ast, parseCode);
        const o: Record<string, () => boolean> = {};
        new Function('o', 'k', generate(ast))(o, 'strict');

        const { body } = ast as unknown as { body: Array<{ directive?: string }> };
        expect(body.slice(0, 3).map(({ directive }) => directive)).toEqual([
          'use strict',
          'another directive',
          undefined,
        ]);
        const { strict } = o;
        expect(strict()).toBe(true);
      });

      it('leaves other operators, and every `+=` where it is switched off', () => {
        expect(rewrite('n -= 1; pick().n *= 2;').transformedCount).toBe(0);
        expect(rewrite('pick().text += more;', { compoundAssignment: false })).toEqual({
          transformedCount: 0,
          output: 'pick().text += more;',
        });
      });

      it.each([
        ['a member of what a call returns', `at('object', o).x += at('value', 'v');`],
        ['a computed key', `at('object', o)[at('key', 'x')] += at('value', 'v');`],
        ['a chain with a getter', `o.inner.x += at('value', 'v');`],
        ['a key that is converted', `o.inner[{ toString: () => at('conversion', 'x') }] += at('value', 'v');`],
        ['an object that is not there', `at('object', null)[at('key', 'x')] += at('value', 'v');`],
        ['a target and a value that append themselves', `at('object', o)[o.inner.x += 'k'] += (o.inner.x += 'v');`],
        ['a value that waits', `at('object', o).x += await at('value', 'v');`],
        ['a target that waits', `at('object', await o)[await at('key', 'x')] += at('value', 'v');`],
        [
          'a value that uses the function around it',
          `(function () { at('object', o).x += this + arguments[0]; }).call('t', 'a');`,
        ],
        [
          'a private name',
          `new (class { #x = 'p'; self() { return this; } go() { at('object', this.self()).#x += at('value', 'v'); at('result', this.#x); } })().go();`,
        ],
        [
          'a member of super',
          `new (class extends (class { get x() { return at('get', 's'); } set x(v) { at('set', v); } }) { go() { super[at('key', 'x')] += at('value', 'v'); super.x += 'w'; } })().go();`,
        ],
        ['a value that calls a function', `at('object', o).x += ((v) => at('value', v))('v');`],
        [
          'names like those of the rewritten code',
          `const __ag_object = 'm', __ag_key = 'k', __ag_held = 'h', __ag_appended = 'a'; o.inner[at('key', 'x')] += __ag_object + __ag_key; o.inner.x += at('value', __ag_held) + __ag_appended;`,
        ],
        [
          'a member of super before the parent was constructed',
          `new (class extends (class {}) { constructor() { super[at('key', 'x')] += at('value', 'v'); super(); } })();`,
        ],
        [
          'a generator that yields in the value',
          `const g = (function* () { at('result', at('object', o)[yield 1] += yield 2); })(); g.next(); g.next('x'); g.next('v');`,
        ],
      ])('evaluates in the order of the language: %s', async (_what, statement) => {
        const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor;
        const trace = async (code: string): Promise<unknown[]> => {
          const events: unknown[] = [];
          const at = (name: string, value: unknown) => {
            events.push(typeof value === 'object' ? name : `${name} ${String(value)}`);
            return value;
          };
          const inner = { x: 'i' };
          const o = {
            x: 'o',
            get inner() {
              return at('inner', inner);
            },
          };
          try {
            await new AsyncFunction('at', 'o', '__safe_concat', code)(at, o, (a: string, b: string) => a + b);
          } catch (error) {
            events.push((error as Error).name);
          }
          return [...events, inner, { ...o, inner: undefined }];
        };
        const ast = acorn.parse(statement, { ecmaVersion: 'latest', allowAwaitOutsideFunction: true });
        transformConcatenation(ast);
        const rewritten = generate(ast);

        for (const mode of ['', `'use strict'; `]) {
          expect(await trace(mode + rewritten)).toEqual(await trace(mode + statement));
        }
      });
    });
  });

  describe('transformTemplateLiterals', () => {
    it('should transform template literals with expressions', () => {
      const code = 'const result = `Hello ${name}!`;';
      const ast = parseCode(code);

      const result = transformTemplateLiterals(ast);

      expect(result.transformedCount).toBe(1);

      const output = generate(ast);
      expect(output).toContain('__safe_template');
      expect(output).toContain('["Hello ", "!"]');
      expect(output).toContain('name');
    });

    it('should not transform static template literals', () => {
      const code = 'const result = `static string`;';
      const ast = parseCode(code);

      const result = transformTemplateLiterals(ast);

      expect(result.transformedCount).toBe(0);
    });

    it('should transform multiple expressions', () => {
      const code = 'const result = `${a} + ${b} = ${c}`;';
      const ast = parseCode(code);

      const result = transformTemplateLiterals(ast);

      expect(result.transformedCount).toBe(1);

      const output = generate(ast);
      expect(output).toContain('__safe_template');
    });

    it('should use custom prefix', () => {
      const code = 'const result = `Hello ${name}`;';
      const ast = parseCode(code);

      transformTemplateLiterals(ast, { prefix: '__custom_' });

      const output = generate(ast);
      expect(output).toContain('__custom_template');
    });
  });
});
