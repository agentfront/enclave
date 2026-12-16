/**
 * The realm's JSON.stringify (see ../realm-json): the same text as the built-in, and output counted toward memoryLimit.
 */

import * as vm from 'vm';
import { types as utilTypes } from 'util';
import { realmJsonSource, MAX_JSON_TEXT_BYTES } from '../realm-json';

interface Outcome {
  text?: string;
  error?: string;
  log?: string[];
}

/**
 * A realm with the built-in kept as `nativeStringify` and the realm's JSON.stringify installed over it. `boxed` gives it the
 * host's check for boxed primitives; `charged` starts with what earlier operations used; `quoted` records the longest text
 * the built-in was asked to quote after install.
 */
function createRealm(
  memoryLimit: number,
  options: { tick?: boolean; boxed?: boolean; used?: number } = {},
): vm.Context {
  const context = vm.createContext({});
  if (options.boxed) context['__host_is_boxed__'] = (value: unknown): boolean => utilTypes.isBoxedPrimitive(value);
  vm.runInContext(
    `
    globalThis.nativeStringify = JSON.stringify;
    globalThis.longestQuoted = 0;
    JSON.stringify = function (value) {
      if (typeof value === 'string' && value.length > longestQuoted) longestQuoted = value.length;
      return nativeStringify.apply(undefined, arguments);
    };
    globalThis.charged = [${options.used ?? ''}];
    globalThis.ticks = 0;
    globalThis.__host_memory_track__ = function (bytes) {
      charged.push(bytes);
      var total = 0;
      for (var i = 0; i < charged.length; i++) total += charged[i];
      if (total > ${memoryLimit}) {
        var error = new RangeError('Memory limit exceeded: ' + total + ' used > ${memoryLimit} limit');
        error.code = 'MEMORY_LIMIT_EXCEEDED';
        throw error;
      }
    };
    ${options.tick ? 'globalThis.__safe_tick = function () { ticks++; if (globalThis.expired) throw "Script execution timed out"; };' : ''}
    `,
    context,
  );
  vm.runInContext(realmJsonSource(memoryLimit), context);
  vm.runInContext('longestQuoted = 0;', context);
  return context;
}

/** Runs `body` (which returns a value to stringify) with both stringify functions and returns both outcomes. */
function both(context: vm.Context, body: string, args = ''): [Outcome, Outcome] {
  return ['nativeStringify', 'JSON.stringify'].map((fn) =>
    vm.runInContext(
      `(function () {
        var log = [];
        var value = (function (log) { ${body} })(log);
        try {
          return { text: ${fn}(value${args ? ', ' + args : ''}), log: log };
        } catch (e) {
          return { error: e.name + ': ' + String(e.message).split('\\n')[0], log: log };
        }
      })()`,
      context,
    ),
  ) as [Outcome, Outcome];
}

const corpus: Array<[string, string]> = [
  ['a number', 'return 42;'],
  ['negative zero', 'return -0;'],
  ['NaN and the infinities', 'return [NaN, Infinity, -Infinity, 1e21, 1e-7, 0.1 + 0.2, -1.5];'],
  ['a string', 'return "plain";'],
  [
    'escapes',
    'return "quote \\" backslash \\\\ newline \\n tab \\t cr \\r bs \\b ff \\f nul \\u0000 unit \\u001f del \\u007f";',
  ],
  ['unicode', 'return "\\u00e9\\u4e2d\\u6587 \\ud83d\\ude00 \\u2028\\u2029";'],
  ['lone surrogates', 'return ["\\ud800", "\\udfff", "a\\ud800b", "\\udc00\\ud800", "\\ud83d\\ude00\\ud83d"];'],
  ['booleans and null', 'return [true, false, null];'],
  ['undefined', 'return undefined;'],
  ['a function', 'return function () {};'],
  ['a symbol', 'return Symbol("s");'],
  ['nested arrays and objects', 'return { a: [1, [2, [3, { b: [] }]], {}], c: { d: { e: "f" } } };'],
  [
    'undefined, functions and symbols in an object',
    'return { a: undefined, b: function () {}, c: Symbol("x"), d: 1 };',
  ],
  ['undefined, functions and symbols in an array', 'return [undefined, function () {}, Symbol("x"), 1];'],
  ['symbol keys', 'var o = { a: 1 }; o[Symbol("k")] = 2; return o;'],
  ['a Date', 'return { at: new Date(0), invalid: new Date(NaN) };'],
  [
    'toJSON with its key',
    'return { k: { toJSON: function (key) { return "key:" + key; } }, list: [{ toJSON: function (key) { return typeof key + key; } }] };',
  ],
  ['toJSON on the root', 'return { toJSON: function (key) { return [key, 1]; } };'],
  [
    'toJSON that returns undefined',
    'return { a: { toJSON: function () { return undefined; } }, b: [{ toJSON: function () {} }] };',
  ],
  [
    'boxed primitives',
    'return [new Number(3), new String("s"), new Boolean(false), Object(-0), { n: new Number(NaN) }];',
  ],
  [
    'boxed with conversions',
    'var s = new String("x"); s.toString = function () { return "converted"; }; var n = new Number(1); n.valueOf = function () { return 7; }; return [s, n];',
  ],
  ['a sparse array', 'var a = [1, , 3]; a[6] = 7; return a;'],
  ['array with extra properties', 'var a = [1, 2]; a.extra = 3; return a;'],
  ['integer-like keys', 'return { b: 1, 2: "two", a: 3, 1: "one", "-1": 0, "01": 1 };'],
  ['getters', 'return { get a() { return 1; }, b: 2 };'],
  [
    'inherited and non-enumerable',
    'var o = Object.create({ inherited: 1 }); Object.defineProperty(o, "hidden", { value: 2, enumerable: false }); o.own = 3; return o;',
  ],
  ['a null-prototype object', 'var o = Object.create(null); o.x = 1; return o;'],
  ['Map, Set and RegExp', 'return [new Map([[1, 2]]), new Set([1]), /x/g, new Error("e")];'],
  ['a proxy', 'return new Proxy({ a: 1, b: [2] }, {});'],
  ['empty containers', 'return [[], {}, [[]], { a: {} }];'],
  ['the same object twice', 'var o = { x: 1 }; return [o, o, { a: o, b: o }];'],
  ['a BigInt', 'return { n: 1n };'],
  ['a BigInt inside an array', 'return [1n];'],
  ['a boxed BigInt', 'return [Object(2n)];'],
  ['a cycle through an object', 'var o = { a: 1 }; o.self = o; return o;'],
  ['a cycle through an array', 'var a = [1]; a.push({ back: a }); return a;'],
  ['a toJSON that throws', 'return { a: { toJSON: function () { throw new Error("from toJSON"); } } };'],
  ['a getter that throws', 'return { get a() { throw new TypeError("from getter"); } };'],
  ['a long string', 'return "abc".repeat(10000);'],
  [
    'many members',
    'var o = {}; for (var i = 0; i < 2000; i++) o["k" + i] = i % 3 ? "v" + i : [i, { i: i }]; return o;',
  ],
];

describe.each([
  ['with the host check for boxed primitives', true],
  ['with the slot checks of the realm', false],
])('JSON.stringify in the realm (%s)', (_how, boxed) => {
  const context = createRealm(64 * 1024 * 1024, { boxed });

  describe('writes the same text as the built-in', () => {
    it.each(corpus)('%s', (_name, body) => {
      const [native, realm] = both(context, body);
      expect(realm).toEqual(native);
    });

    it.each(corpus)('%s, indented by two spaces', (_name, body) => {
      const [native, realm] = both(context, body, 'null, 2');
      expect(realm).toEqual(native);
    });
  });

  describe('replacer', () => {
    const replacers: Array<[string, string, string]> = [
      [
        'a function that changes values',
        'return { a: 1, b: "x", c: [1, 2, { d: 3 }] };',
        'function (key, value) { return typeof value === "number" ? value * 10 : value; }',
      ],
      [
        'a function that omits members',
        'return { keep: 1, drop: 2, list: [1, 2] };',
        'function (key, value) { return key === "drop" || key === "1" ? undefined : value; }',
      ],
      [
        'a function that sees its holder',
        'return { a: { b: 1 } };',
        'function (key, value) { return key === "b" ? Object.keys(this).join() : value; }',
      ],
      [
        'a function called on the root',
        'return 5;',
        'function (key, value) { return key === "" ? { root: value } : value; }',
      ],
      [
        'a function that returns boxed values',
        'return { a: 1 };',
        'function (key, value) { return key === "a" ? new String("boxed") : value; }',
      ],
      ['an array of keys', 'return { a: 1, b: 2, c: { a: 3, z: 4 }, list: [{ b: 5 }] };', '["c", "a", "list", "b"]'],
      ['an array of keys with numbers and duplicates', 'return { 1: "one", 2: "two", a: "a" };', '[2, "a", 1, "a", 2]'],
      [
        'an array of keys with boxed values and others',
        'return { s: 1, 7: 2, x: 3 };',
        '[new String("s"), new Number(7), {}, null, true, "x"]',
      ],
      [
        'an array of keys that names inherited properties',
        'var o = Object.create({ inherited: 1 }); o.own = 2; return o;',
        '["inherited", "own"]',
      ],
      ['an object that is neither', 'return { a: 1 };', '{ a: 1 }'],
    ];
    it.each(replacers)('%s', (_name, body, replacer) => {
      const [native, realm] = both(context, body, replacer);
      expect(realm).toEqual(native);
    });

    it('calls a replacer function as often and in the same order as the built-in', () => {
      const body =
        'return { a: [1, { b: 2 }], c: { toJSON: function (key) { log.push("toJSON " + key); return "t"; } } };';
      const replacer = 'function (key, value) { log.push(key + "=" + typeof value); return value; }';
      const [native, realm] = both(context, body, replacer);
      expect(realm).toEqual(native);
      expect(realm.log?.length).toBeGreaterThan(5);
    });
  });

  describe('space', () => {
    const spaces = [
      '0',
      '1',
      '4',
      '10',
      '20',
      '-3',
      '2.9',
      'NaN',
      '"\\t"',
      '"--"',
      '"abcdefghijklmnop"',
      '""',
      'new Number(3)',
      'new String("..")',
      'null',
      'true',
      '{}',
    ];
    it.each(spaces)('space %s', (space) => {
      const body = 'return { a: [1, { b: [] }, {}], c: "d" };';
      const [native, realm] = both(context, body, `null, ${space}`);
      expect(realm).toEqual(native);
    });
  });

  describe('calls getters and toJSON once each, like the built-in', () => {
    it('reads each getter once per member written', () => {
      const body =
        'var o = { get a() { log.push("a"); return 1; }, b: { toJSON: function (key) { log.push("toJSON " + key); return 2; } } }; return [o, o];';
      const [native, realm] = both(context, body);
      expect(realm).toEqual(native);
      expect(realm.log).toEqual(['a', 'toJSON b', 'a', 'toJSON b']);
    });

    it('converts a boxed string once', () => {
      const body =
        'var s = new String("x"); s.toString = function () { log.push("toString"); return "y"; }; return [s];';
      const [native, realm] = both(context, body);
      expect(realm).toEqual(native);
      expect(realm.log).toEqual(['toString']);
    });
  });

  it('reads no Symbol.toStringTag, like the built-in', () => {
    const [native, realm] = both(
      context,
      `var tagged = { a: 1 };
       Object.defineProperty(tagged, Symbol.toStringTag, { get: function () { log.push('tag'); return 'Tagged'; } });
       var proto = Object.create({}, { [Symbol.toStringTag]: { get: function () { log.push('inherited'); throw new Error('read'); } } });
       proto.b = 2;
       return { tagged: tagged, inherited: proto, list: [tagged] };`,
    );
    expect(native.log).toEqual([]);
    expect(realm).toEqual(native);
  });

  it('writes a boxed primitive whose tag says otherwise as its value', () => {
    const [native, realm] = both(
      context,
      `var n = new Number(5); Object.defineProperty(n, Symbol.toStringTag, { value: 'Object' });
       var s = new String('s'); Object.setPrototypeOf(s, Object.prototype);
       return [n, s, new Boolean(false), Object(1n) === undefined];`,
    );
    expect(realm).toEqual(native);
  });

  describe('errors', () => {
    it('throws a TypeError for a cycle, with the message of the built-in', () => {
      const result = vm.runInContext(
        'var o = {}; o.o = o; try { JSON.stringify(o); } catch (e) { [e instanceof TypeError, e.message]; }',
        context,
      );
      expect(result[0]).toBe(true);
      expect(result[1]).toBe('Converting circular structure to JSON');
    });

    it('throws a TypeError for a BigInt', () => {
      const result = vm.runInContext(
        'try { JSON.stringify([1n]); } catch (e) { [e instanceof TypeError, e.message]; }',
        context,
      );
      expect(result).toEqual([true, 'Do not know how to serialize a BigInt']);
    });
  });

  it('looks like the built-in from the outside', () => {
    const result = vm.runInContext(
      `[JSON.stringify.name, JSON.stringify.length, Object.getOwnPropertyDescriptor(JSON, 'stringify').enumerable,
        Object.getOwnPropertyDescriptor(JSON, 'stringify').writable, 'prototype' in JSON.stringify,
        (function () { try { new JSON.stringify(1); return 'constructed'; } catch (e) { return e.name; } })()]`,
      context,
    );
    expect(result).toEqual(['stringify', 3, false, true, false, 'TypeError']);
  });
});

describe('JSON.stringify output counts toward memoryLimit', () => {
  const LIMIT = 1024 * 1024;

  it('charges the text it writes', () => {
    const context = createRealm(LIMIT);
    const length = vm.runInContext('var s = "x".repeat(100000); JSON.stringify([s, s]).length', context);
    const charged = vm.runInContext('charged.reduce(function (a, b) { return a + b; }, 0)', context);
    expect(length).toBe(200007);
    expect(charged).toBe(length * 2);
  });

  it('refuses output larger than the memory budget, before it is written', () => {
    const context = createRealm(LIMIT);
    const result = vm.runInContext(
      `var s = "x".repeat(100000);
       var wide = [];
       for (var i = 0; i < 20; i++) wide.push(s);
       try { JSON.stringify(wide); 'written'; } catch (e) { e.code + ' ' + e.message; }`,
      context,
    );
    expect(result).toMatch(/^MEMORY_LIMIT_EXCEEDED Memory limit exceeded/);
    const charged = vm.runInContext('charged.reduce(function (a, b) { return a + b; }, 0)', context);
    expect(charged).toBeLessThanOrEqual(LIMIT + 2 * 100002);
  });

  it('refuses a single string that does not fit, before it is quoted', () => {
    const context = createRealm(LIMIT);
    const result = vm.runInContext(
      'try { JSON.stringify({ text: "\\u0001".repeat(100000) }); "written"; } catch (e) { e.code; }',
      context,
    );
    expect(result).toBe('MEMORY_LIMIT_EXCEEDED');
  });

  it('counts what earlier operations used: the budget is what is left', () => {
    const context = createRealm(LIMIT);
    vm.runInContext('__host_memory_track__(900 * 1024)', context);
    const result = vm.runInContext(
      'try { JSON.stringify(["y".repeat(100000)]).length; } catch (e) { e.code; }',
      context,
    );
    expect(result).toBe('MEMORY_LIMIT_EXCEEDED');
  });

  it('measures a long text against what the run has left, before it is quoted', () => {
    const context = createRealm(LIMIT, { used: 1000000 });
    for (const text of ['"x".repeat(50000)', '"\\n".repeat(30000)']) {
      const result = vm.runInContext(`try { JSON.stringify([${text}]); "written"; } catch (e) { e.code; }`, context);
      expect(result).toBe('MEMORY_LIMIT_EXCEEDED');
    }
    expect(vm.runInContext('longestQuoted', context)).toBe(0);
  });

  it('measures a long key the same way', () => {
    const context = createRealm(LIMIT, { used: 1000000 });
    const result = vm.runInContext(
      'var o = {}; o["k".repeat(40000)] = 1; try { JSON.stringify(o); "written"; } catch (e) { e.code; }',
      context,
    );
    expect(result).toBe('MEMORY_LIMIT_EXCEEDED');
    expect(vm.runInContext('longestQuoted', context)).toBe(0);
  });

  it('charges the text written before a getter throws, and throws the getter error', () => {
    const context = createRealm(LIMIT);
    const result = vm.runInContext(
      `var o = { a: "x".repeat(2000) };
       Object.defineProperty(o, 'b', { enumerable: true, get: function () { throw new Error('from the getter'); } });
       try { JSON.stringify(o); 'written'; } catch (e) { e.message; }`,
      context,
    );
    expect(result).toBe('from the getter');
    const charged = vm.runInContext('charged.reduce(function (a, b) { return a + b; }, 0)', context);
    // '{', the key and the quoted text: what was written before the throw
    expect(charged).toBe(('{"a":'.length + 2002) * 2);
  });

  it('answers a throw past the budget with the memory-limit error', () => {
    const context = createRealm(LIMIT, { used: LIMIT - 1000 });
    const result = vm.runInContext(
      `var o = { a: "x".repeat(900) };
       Object.defineProperty(o, 'b', { enumerable: true, get: function () { throw new Error('from the getter'); } });
       try { JSON.stringify(o); 'written'; } catch (e) { e.code || e.message; }`,
      context,
    );
    expect(result).toBe('MEMORY_LIMIT_EXCEEDED');
  });

  it('uses the memory-limit error when the limit is exactly the cap', () => {
    const context = createRealm(MAX_JSON_TEXT_BYTES);
    const result = vm.runInContext(
      `var s = "z".repeat(1024 * 1024);
       var wide = [];
       for (var i = 0; i < 17; i++) wide.push(s);
       try { JSON.stringify(wide); 'written'; } catch (e) { e.code; }`,
      context,
    );
    expect(result).toBe('MEMORY_LIMIT_EXCEEDED');
  });

  it('caps the text at the interpreter limit when there is no memory limit', () => {
    const context = createRealm(0);
    const result = vm.runInContext(
      `var s = "z".repeat(1024 * 1024);
       var wide = [];
       for (var i = 0; i < 20; i++) wide.push(s);
       try { JSON.stringify(wide); 'written'; } catch (e) { e.name + ': ' + e.message; }`,
      context,
    );
    expect(result).toBe(
      `RangeError: JSON.stringify would produce more than ${MAX_JSON_TEXT_BYTES / 1024 / 1024}MB of text`,
    );
    expect(vm.runInContext('charged.length', context)).toBe(0);
  });

  it('checks the deadline while it measures one long text', () => {
    const context = createRealm(0, { tick: true });
    const ticks = vm.runInContext('JSON.stringify("\\n".repeat(100000)).length; ticks', context);
    expect(ticks).toBeGreaterThanOrEqual(100000 / 256 - 1);
    vm.runInContext('globalThis.expired = true; ticks = 0; longestQuoted = 0;', context);
    const result = vm.runInContext(
      'try { JSON.stringify("\\n".repeat(100000)); "written"; } catch (e) { e; }',
      context,
    );
    expect(result).toBe('Script execution timed out');
    expect(vm.runInContext('longestQuoted', context)).toBe(0);
  });

  it('checks the deadline while it measures a long text of surrogate pairs', () => {
    const context = createRealm(0, { tick: true });
    // 100,000 pairs and a quote: the scan steps over two chars at a time
    const code = 'JSON.stringify("\\ud83d\\ude00".repeat(100000) + "\\"").length';
    vm.runInContext(code, context);
    expect(vm.runInContext('ticks', context)).toBeGreaterThanOrEqual(200000 / 256 - 1);
    vm.runInContext('globalThis.expired = true; ticks = 0;', context);
    const result = vm.runInContext(`try { ${code}; "written"; } catch (e) { e; }`, context);
    expect(result).toBe('Script execution timed out');
  });

  it('checks the deadline while it writes', () => {
    const context = createRealm(0, { tick: true });
    vm.runInContext('globalThis.expired = true;', context);
    const result = vm.runInContext(
      'var keys = []; keys.length = 1e9; try { JSON.stringify({}, keys); "written"; } catch (e) { e; }',
      context,
    );
    expect(result).toBe('Script execution timed out');
  });
});
