/**
 * The text methods of a realm with memory accounting (see ../realm-memory): the same results as the built-ins, and what they add charged.
 */

import * as vm from 'vm';
import { realmArrayAccountingSource } from '../realm-memory';

/** A realm with the built-ins kept under `native` and the accounting installed over them. */
/** With `reportRefusals`, the stand-in tracker tells the accounting how often it refused, as the host does. */
function createRealm(memoryLimit: number, reportRefusals = false): vm.Context {
  const context = vm.createContext({});
  vm.runInContext(
    `
    globalThis.native = {
      split: String.prototype.split,
      replace: String.prototype.replace,
      replaceAll: String.prototype.replaceAll,
      encodeURI: encodeURI,
      encodeURIComponent: encodeURIComponent,
      escape: escape,
    };
    // Calls of the built-in encoders that reach them through the accounting
    globalThis.encoderCalls = { encodeURI: 0, encodeURIComponent: 0, escape: 0 };
    ['encodeURI', 'encodeURIComponent', 'escape'].forEach(function (name) {
      var builtIn = globalThis[name];
      globalThis[name] = function (value) { encoderCalls[name]++; return builtIn(value); };
    });
    globalThis.charged = 0;
    globalThis.refusals = 0;
    globalThis.__host_memory_track__ = function (bytes) {
      charged += bytes;
      if (charged > ${memoryLimit}) {
        refusals++;
        if (${reportRefusals} && globalThis.accounting) accounting.noteRefusal(refusals);
        var error = new RangeError('Memory limit exceeded: ' + charged + ' used > ${memoryLimit} limit');
        error.code = 'MEMORY_LIMIT_EXCEEDED';
        throw error;
      }
    };
    `,
    context,
  );
  context['accounting'] = vm.runInContext(realmArrayAccountingSource(memoryLimit), context);
  return context;
}

/** What `call` returns or throws after `setup` has run, as text. */
function outcome(context: vm.Context, setup: string, call: string): string {
  return vm.runInContext(
    `(function () {
      charged = 0;
      ${setup}
      try {
        return 'value ' + JSON.stringify(${call});
      } catch (e) {
        return 'error ' + e.name + ': ' + e.message;
      }
    })()`,
    context,
  );
}

const TEMPLATES = [
  'x',
  '',
  '$$',
  '$&',
  '[$&]',
  '$`',
  "$'",
  '$1',
  '$2',
  '$01',
  '$10',
  '$11',
  '$00',
  '$0',
  '$9',
  '$99',
  '$<word>',
  '$<missing>',
  '$<',
  '$<word',
  '$',
  'end$',
  '$x',
  '$&$&$1$`',
];

const SEARCHES = [
  '"o"',
  '"lo w"',
  '""',
  '"absent"',
  '/o/',
  '/o/g',
  '/(l)(o)/g',
  '/(?<word>\\w+)/g',
  '/(x)?o/g',
  '/$/g',
  '/(?:)/g',
  '/(l)(l)(o)(.)(w)(o)(r)(l)(d)(!)(?<word>.)/',
];

describe('replace and replaceAll in a realm with memory accounting', () => {
  // With this limit, a template with a $ on this text goes through the pass that counts it
  const counted = createRealm(16384);
  const quick = createRealm(64 * 1024 * 1024);

  describe.each([
    ['counted', counted],
    ['quick', quick],
  ])('give the results of the built-ins (%s)', (_name, context) => {
    const cases: Array<[string, string, string]> = [];
    for (const search of SEARCHES) {
      for (const template of TEMPLATES) {
        for (const method of ['replace', 'replaceAll']) cases.push([method, search, template]);
      }
    }

    it.each(cases)('%s(%s, %j)', (method, search, template) => {
      const setup = `var text = 'hello world, hello moon!'.repeat(4); var search = ${search}; var template = ${JSON.stringify(template)};`;
      const expected = outcome(context, setup, `native.${method}.call(text, search, template)`);
      const actual = outcome(context, setup, `text.${method}(search, template)`);
      expect(actual).toBe(expected);
    });

    it.each([
      ['a function of the match', '/(l+)/g', 'function (match, group, at) { return "<" + group + at + ">"; }'],
      [
        'a function with named groups',
        '/(?<v>[aeiou])/g',
        'function () { return JSON.stringify(arguments[arguments.length - 1]); }',
      ],
      ['a function that returns a number', '"o"', 'function () { return 7; }'],
      ['an object with toString', '"o"', '{ toString: function () { return "$&!"; } }'],
    ])('%s', (_label, search, replacement) => {
      for (const method of ['replace', 'replaceAll']) {
        const setup = `var text = 'hello world, hello moon!'; var search = ${search}; var replacement = ${replacement};`;
        const expected = outcome(context, setup, `native.${method}.call(text, search, replacement)`);
        expect(outcome(context, setup, `text.${method}(search, replacement)`)).toBe(expected);
      }
    });
  });

  it('charges the text a replacement adds', () => {
    const context = createRealm(1024 * 1024);
    const length = vm.runInContext(
      'var before = charged; var r = "ab".repeat(10000).replaceAll("a", "xyz"); charged - before >= (r.length - 20000) * 2 - 4096 ? r.length : -1',
      context,
    );
    expect(length).toBe(40000);
  });

  it('refuses a replacement whose text would be larger than the memory limit', () => {
    const context = createRealm(1024 * 1024);
    const result = vm.runInContext(
      'var s = "x".repeat(100000); try { s.replace(s, "$&".repeat(200)).length; } catch (e) { e.message; }',
      context,
    );
    expect(result).toMatch(/would exceed memory limit|Memory limit exceeded/);
  });

  it('refuses a replacement function whose results add up past the memory limit', () => {
    const context = createRealm(1024 * 1024);
    const result = vm.runInContext(
      'var big = "y".repeat(10000); var calls = 0; try { "x".repeat(1000).replaceAll("x", function () { calls++; return big; }); } catch (e) { e.message + " after " + calls; }',
      context,
    );
    expect(result).toMatch(/after (5[0-9]|60)$/);
  });
});

describe('split, replace and replaceAll call and convert like the built-ins', () => {
  // Each case returns what the method answered and the order in which code of the script ran; METHOD is the method called
  const cases: Array<[string, string, string]> = [
    [
      'a separator with its own split method gets the limit as it is',
      'split',
      'var sep = {}; sep[Symbol.split] = function (text, limit) { return [typeof text, limit === undefined]; }; return [METHOD.call("x", sep), log];',
    ],
    [
      'a separator with its own split method gets the receiver as it is',
      'split',
      'var sep = {}; sep[Symbol.split] = function (text, limit) { return [typeof text, limit]; }; return [METHOD.call(42, sep, { valueOf: function () { log.push("limit"); return 1; } }), log];',
    ],
    [
      'the receiver is converted before the limit, then the separator',
      'split',
      'var state = "old"; var receiver = { toString: function () { log.push("receiver"); return state; } }; var limit = { valueOf: function () { log.push("limit"); state = "new"; return 5; } }; var sep = { toString: function () { log.push("separator"); return "-"; } }; return [METHOD.call(receiver, sep, limit), log];',
    ],
    [
      'a search value with its own replace method gets the receiver and the replacement as they are',
      'replace',
      'var receiver = { toString: function () { log.push("receiver"); return "abc"; } }; var fn = function () { return "z"; }; var search = {}; search[Symbol.replace] = function (r, v) { return [r === receiver, v === fn]; }; return [METHOD.call(receiver, search, fn), log];',
    ],
    [
      'replaceAll hands a search value with its own replace method the same',
      'replaceAll',
      'var receiver = { toString: function () { log.push("receiver"); return "abc"; } }; var value = { toString: function () { log.push("value"); return "v"; } }; var search = {}; search[Symbol.replace] = function (r, v) { return [r === receiver, v === value]; }; return [METHOD.call(receiver, search, value), log];',
    ],
    [
      'an ordinary search object is converted before the replacement',
      'replace',
      'var state = "before"; var search = { toString: function () { log.push("search"); state = "after"; return "x"; } }; var value = { toString: function () { log.push("value"); return state; } }; return [METHOD.call("x", search, value), log];',
    ],
    [
      'replaceAll converts an ordinary search object before the replacement too',
      'replaceAll',
      'var state = "before"; var search = { toString: function () { log.push("search"); state = "after"; return "x"; } }; var value = { toString: function () { log.push("value"); return state; } }; return [METHOD.call("xx", search, value), log];',
    ],
    ['replaceAll refuses a RegExp without the g flag', 'replaceAll', 'return [METHOD.call("xx", /x/, "y"), log];'],
    [
      'replaceAll reads flags of a search object that says it is a RegExp',
      'replaceAll',
      'var search = { flags: "g", toString: function () { return "x"; } }; search[Symbol.match] = true; return [METHOD.call("xx", search, "y"), log];',
    ],
    [
      'a RegExp search writes the same text with a function',
      'replace',
      'return [METHOD.call("a1b22c333", /(\\d+)/g, function (m, d, at) { log.push(at); return "<" + d + ">"; }), log];',
    ],
    [
      'a search method that is not a function is refused',
      'replace',
      'var search = {}; search[Symbol.replace] = 1; return [METHOD.call("x", search, "y"), log];',
    ],
  ];

  describe.each([
    ['counted', 64],
    ['quick', 64 * 1024 * 1024],
  ])('%s', (_name, limit) => {
    it.each(cases)('%s', (_label, method, body) => {
      // A realm for each call: what one leaves pending counts toward the next one's checks
      const run = (fn: string) =>
        vm.runInContext(
          `(function () { var log = []; var METHOD = ${fn}; try { return JSON.stringify((function () { ${body} })()); } catch (e) { return e.name + ': ' + native.replace.call(e.message, /^.* is not a function$/, 'not a function'); } })()`,
          createRealm(limit),
        );
      expect(run(`String.prototype.${method}`)).toBe(run(`native.${method}`));
    });
  });
});

describe('replace and replaceAll count the text that stays', () => {
  it.each([
    ['a function', 'function (m) { return m; }'],
    ['a template', '"$&"'],
  ])('a replacement as long as its match fits under the limit (%s)', (_label, replacement) => {
    const context = createRealm(1024 * 1024);
    const length = vm.runInContext(
      `var s = "x".repeat(400000); try { s.replace(s, ${replacement}).length; } catch (e) { e.code || e.message; }`,
      context,
    );
    expect(length).toBe(400000);
  });

  it.each([
    ['a function', (length: number) => `function () { return "y".repeat(${length}); }`],
    ['a template', (length: number) => `"$&" + "y".repeat(${length - 40})`],
  ])('with a 100-byte limit, a 40-char result is written and a 51-char one is refused (%s)', (_label, replacement) => {
    const context = createRealm(100);
    const fits = vm.runInContext(
      `var s = "x".repeat(40); try { s.replace(s, ${replacement(40)}).length; } catch (e) { e.code || e.message; }`,
      context,
    );
    expect(fits).toBe(40);
    const refused = vm.runInContext(
      `var s = "x".repeat(40); try { s.replace(s, ${replacement(51)}).length; } catch (e) { e.code || e.message; }`,
      context,
    );
    expect(refused).toMatch(/MEMORY_LIMIT_EXCEEDED|would exceed memory limit/);
  });

  it('measures a search object that converts to a long text before the replacement is made', () => {
    const context = createRealm(1024 * 1024);
    const result = vm.runInContext(
      `var s = "x".repeat(100000);
       try { s.replace({ toString: function () { return s; } }, "$&".repeat(200)).length; } catch (e) { e.code || e.message; }`,
      context,
    );
    expect(result).toMatch(/MEMORY_LIMIT_EXCEEDED|would exceed memory limit/);
    // Refused at the check: nothing near the 20,000,000 chars the replacement would make was charged
    expect(vm.runInContext('charged', context)).toBeLessThan(4 * 1024 * 1024);
  });
});

describe('after a refusal the script caught', () => {
  // The run's first refusal, made elsewhere (a text the host refused)
  const FIRST = 'try { __host_memory_track__(2000000); } catch (e) {}';
  // Less than one batch of 4,096 bytes: at most 511 elements of 8 bytes
  const ONE_BATCH = 511;

  it('lets a small value be made, as one batch', () => {
    const context = createRealm(1024 * 1024, true);
    const made = vm.runInContext(
      `${FIRST} var small = ['blocked', 'code']; small.push(1); small.concat([2, 3]).length`,
      context,
    );
    expect(made).toBe(5);
    expect(vm.runInContext('refusals', context)).toBe(1);
  });

  it.each([
    ['push', 'a.push(i)'],
    ['unshift', 'a.unshift(i)'],
    ['splice', 'a.splice(0, 0, i)'],
  ])('lets a loop that catches each refusal add at most one batch to an array through %s', (_how, add) => {
    const context = createRealm(1024 * 1024, true);
    const grew = vm.runInContext(
      `var a = [0]; ${FIRST} for (var i = 0; i < 5000; i++) { try { ${add}; } catch (e) {} } a.length - 1`,
      context,
    );
    expect(grew).toBeGreaterThan(0);
    expect(grew).toBeLessThanOrEqual(ONE_BATCH);
  });

  it('lets that loop add at most one batch over several arrays', () => {
    const context = createRealm(1024 * 1024, true);
    const grew = vm.runInContext(
      `var lists = [[0], [0], [0], [0]]; ${FIRST}
       for (var i = 0; i < 5000; i++) { try { lists[i % 4].push(i); } catch (e) {} }
       lists[0].length + lists[1].length + lists[2].length + lists[3].length - 4`,
      context,
    );
    expect(grew).toBeGreaterThan(0);
    expect(grew).toBeLessThanOrEqual(ONE_BATCH);
  });

  it('lets a loop that catches each refusal keep less than one batch of text', () => {
    const context = createRealm(1024 * 1024, true);
    const grew = vm.runInContext(
      `var s = 'ab'; ${FIRST} for (var i = 0; i < 5000; i++) { try { s = s.concat('cd'); } catch (e) {} } s.length - 2`,
      context,
    );
    expect(grew).toBeGreaterThan(0);
    expect(grew).toBeLessThan(2048);
  });

  it.each([
    ['Array.from', 'Array.from.call(Kind, { length: 3 })', 0],
    ['concat', 'empty.concat([1, 2, 3])', 0],
    // The first slot is the copy of the receiver's one slot, which is not counted
    ['flat', 'nested.flat()', 1],
  ])(
    'after a second refusal, %s adds nothing counted to an object a constructor of the script made',
    (_how, call, copied) => {
      const context = createRealm(1024 * 1024, true);
      const added = vm.runInContext(
        `var made = [];
       // Recorded with a write the accounting does not see in a bare realm
       class Kind extends Array { constructor(...items) { super(...items); made[made.length] = this; } }
       var empty = new Kind();
       var nested = new Kind([1, 2, 3]);
       ${FIRST} try { __host_memory_track__(8); } catch (e) {}
       made.length = 0;
       var outcome = 'made';
       try { ${call}; } catch (e) { outcome = 'refused'; }
       JSON.stringify([outcome, made.map(function (each) { return each.length; })])`,
        context,
      );
      expect(vm.runInContext('refusals', context)).toBeGreaterThanOrEqual(2);
      const [outcome, lengths] = JSON.parse(added) as [string, number[]];
      expect(outcome).toBe('refused');
      for (const length of lengths) expect(length).toBeLessThanOrEqual(copied as number);
    },
  );
});

describe('what the accounting holds back', () => {
  it('is still held back in a batch after one refusal, and charged at once after two', () => {
    const context = createRealm(1024 * 1024);
    vm.runInContext('accounting.noteRefusal(1)', context);
    // 200 chars added (400 bytes): below the batch
    vm.runInContext('"ab".repeat(100).replaceAll("a", "xyz")', context);
    expect(vm.runInContext('charged', context)).toBe(0);
    vm.runInContext('accounting.noteRefusal(2)', context);
    vm.runInContext('"ab".repeat(100).replaceAll("a", "xyz")', context);
    expect(vm.runInContext('charged', context)).toBe(800);
  });

  it('is charged by chargePending of the setup, once', () => {
    const context = createRealm(1024 * 1024);
    // 200 chars added (400 bytes): below the amount that is charged right away
    const before = vm.runInContext('"ab".repeat(100).replaceAll("a", "xyz").length; charged', context);
    expect(before).toBe(0);
    vm.runInContext('accounting.chargePending()', context);
    expect(vm.runInContext('charged', context)).toBe(400);
    vm.runInContext('accounting.chargePending()', context);
    expect(vm.runInContext('charged', context)).toBe(400);
  });

  it('counts toward a check of the size of the next result', () => {
    const context = createRealm(1000);
    // 100 pending bytes and a 450-char result: 1,000 bytes, then 1,002 with one more char
    const fits = vm.runInContext(
      'var s = "ab".repeat(25).replaceAll("a", "xyz"); "y".repeat(450).replace("y", function () { return "z"; }).length',
      context,
    );
    expect(fits).toBe(450);
    const result = vm.runInContext(
      'try { "y".repeat(451).replace("y", function () { return "z"; }).length; } catch (e) { e.code || e.message; }',
      context,
    );
    expect(result).toMatch(/MEMORY_LIMIT_EXCEEDED|would exceed memory limit/);
  });

  it('is nothing without a memory limit', () => {
    const context = createRealm(0);
    vm.runInContext('"ab".repeat(100).replaceAll("a", "xyz"); accounting.chargePending()', context);
    expect(vm.runInContext('charged', context)).toBe(0);
  });
});

describe('encodeURI, encodeURIComponent and escape in a realm with memory accounting', () => {
  const SAMPLES = [
    '',
    'plain-text_with.marks!~*()',
    "reserved ;/?:@&=+$,# and 'quotes'",
    'café 中文 😀',
    '\u0000\u001f\u007f\u0080߿ࠀ￿',
    'percent % and space',
  ];
  const MOST: Record<string, number> = { encodeURI: 9, encodeURIComponent: 9, escape: 6 };
  const cases: Array<[string, string]> = [];
  for (const name of Object.keys(MOST)) {
    for (const sample of SAMPLES) cases.push([name, sample]);
    cases.push([name, '\ud800 lone']);
  }

  it.each(cases)('%s(%j) gives the result of the built-in', (name, sample) => {
    const text = sample.repeat(250);
    // Just under the size that makes the text be counted first, and with a limit where it is not
    for (const limit of [text.length * MOST[name] * 2 - 2, 64 * 1024 * 1024]) {
      const context = createRealm(limit);
      const setup = `var text = ${JSON.stringify(text)};`;
      expect(outcome(context, setup, `${name}(text)`)).toBe(outcome(context, setup, `native.${name}(text)`));
    }
  });

  it('counts the chars it adds', () => {
    const context = createRealm(1024 * 1024);
    const length = vm.runInContext(
      'var before = charged; var r = encodeURIComponent("\\u4e2d".repeat(10000)); charged - before >= (r.length - 10000) * 2 - 4096 ? r.length : -1',
      context,
    );
    expect(length).toBe(90000);
  });

  it.each(['encodeURI', 'encodeURIComponent', 'escape'])(
    '%s refuses text larger than the memory limit without calling the built-in, and calls it for text that fits',
    (name) => {
      const context = createRealm(1024 * 1024);
      const result = vm.runInContext(
        `try { ${name}("\\u4e2d".repeat(100000)); 'made'; } catch (e) { e.message; }`,
        context,
      );
      expect(result).toMatch(/would exceed memory limit|Memory limit exceeded/);
      expect(vm.runInContext(`encoderCalls.${name}`, context)).toBe(0);
      // Measured too, and within the limit: a fresh run, as the refusal used the first one's budget
      const fresh = createRealm(1024 * 1024);
      const fits = vm.runInContext(`${name}("\\u4e2d".repeat(50000)).length`, fresh);
      expect(fits).toBe(name === 'escape' ? 300000 : 450000);
      expect(vm.runInContext(`encoderCalls.${name}`, fresh)).toBe(1);
    },
  );

  it.each(['encodeURI', 'encodeURIComponent'])(
    '%s answers a surrogate without its pair with the URIError of the built-in, also past the limit',
    (name) => {
      const context = createRealm(100);
      const setup = 'var text = "\\ud800\\ud800\\ud800\\ud800\\ud800\\ud800";';
      const expected = outcome(context, setup, `native.${name}(text)`);
      expect(expected).toBe('error URIError: URI malformed');
      expect(outcome(context, setup, `${name}(text)`)).toBe(expected);
    },
  );
});
