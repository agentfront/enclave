jest.mock('acorn', () => {
  throw new Error('@enclave-vm/ast/redos loaded acorn');
});
jest.mock('acorn-walk', () => {
  throw new Error('@enclave-vm/ast/redos loaded acorn-walk');
});
jest.mock('astring', () => {
  throw new Error('@enclave-vm/ast/redos loaded astring');
});

import { REDOS_PATTERNS, REDOS_THRESHOLDS, analyzeForReDoS, calculateStarHeight } from '../redos';

describe('@enclave-vm/ast/redos', () => {
  it('analyzes patterns without loading the parser', () => {
    const nested = analyzeForReDoS('(a+)+', 'catastrophic');
    expect(nested.vulnerable).toBe(true);
    expect(nested.score).toBeGreaterThanOrEqual(REDOS_THRESHOLDS.BLOCK);
    expect(analyzeForReDoS('[a-z]+', 'polynomial').vulnerable).toBe(false);
    expect(calculateStarHeight('(a*)*')).toBe(2);
  });
});

describe('adjacent quantifiers that can match the same character', () => {
  const OVERLAP = REDOS_PATTERNS.OVERLAPPING_QUANTIFIERS;

  it.each([
    // An HTTP Authorization header: `\s+` and `.+` both take a tab
    ['^Bearer\\s+(.+)$', '\\s+', '.+'],
    ['^Basic\\s+(.+)$', '\\s+', '.+'],
    // A wrangler.toml line
    ['^\\s*binding\\s*=\\s*(.*)$', '\\s*', '.*'],
    // An author string: `Name <email> (url)`
    ['([^<(]+?)\\s*(<[^>]*>)?\\s*(\\([^)]*\\))?', '[^<(]+?', '\\s*'],
    // Markdown headings and list items
    ['^(#{1,6})\\s+(.*)$', '\\s+', '.*'],
    ['^\\s*[-*+]\\s+(.*)$', '\\s+', '.*'],
    // The shapes, each on its own
    ['\\s+.+', '\\s+', '.+'],
    ['\\s*.*', '\\s*', '.*'],
    ['\\s+.*', '\\s+', '.*'],
    ['[^<(]+?\\s*', '[^<(]+?', '\\s*'],
    ['\\s*\\s*', '\\s*', '\\s*'],
    ['.*\\s*', '.*', '\\s*'],
    ['(a|b)+.+', '(a|b)+', '.+'],
    ['[a-z]+[a-z]+', '[a-z]+', '[a-z]+'],
    ['a{2,}a+', 'a{2,}', 'a+'],
    // Only optional items between the two
    ['\\s+a?(?:,\\s*)?.+', '\\s+', '.+'],
    ['(?:\\s+|x).+', '\\s+', '.+'],
    // A required item that the first quantifier takes as well
    ['^\\w+_\\w+$', '\\w+', '\\w+'],
    ['\\w+ab\\w+', '\\w+', '\\w+'],
    ['\\s+\\t.+', '\\s+', '.+'],
    // White space above U+007F
    ['\\u00a0+\\s+', '\\u00a0+', '\\s+'],
  ])('reports %s', (pattern, first, second) => {
    const result = analyzeForReDoS(pattern, 'polynomial');
    expect(result).toMatchObject({ vulnerable: true, score: OVERLAP.baseScore, vulnerabilityType: OVERLAP.name });
    expect(result.explanation).toContain(`${first} and ${second}`);
  });

  it.each([
    // The linear rewrites of the patterns above
    '^Bearer[ \\t]+(\\S.*)$',
    '^Basic[ \\t]+(\\S.*)$',
    '^(#{1,6})[ \\t]+(\\S.*)?$',
    '^\\s*binding\\s*=[ \\t]*(\\S.*)?$',
    // Quantifiers whose characters do not meet
    '\\s+\\S+',
    '[ \\t]+\\S',
    '\\s+(\\S.*)',
    '\\d+-\\d+',
    '[a-z]+[0-9]+',
    '^\\S+\\s+\\S+$',
    '[^a-z]+[a-z]+',
    '[^\\s\\S]+.+',
    '[\\u4e00-\\u9fff]+\\s+',
    '^[a-z]+:[0-9]+$',
    // A required item that only the first quantifier can match: the split is fixed by it
    '^\\s*name\\s*=\\s*"(.*)"\\s*$',
    '^[\\w.-]+\\.\\w+$',
    '[a-z]+a1[a-z]+',
    // A bounded quantifier is not one of the two
    'a{1,5}a+',
    '^\\s*$',
    '^\\s+|\\s+$',
    '[\\s\\S]*?-->',
  ])('passes %s', (pattern) => {
    const result = analyzeForReDoS(pattern, 'polynomial');
    expect(result.vulnerabilityType).not.toBe(OVERLAP.name);
    expect(result.vulnerable).toBe(false);
  });

  it('reads the pattern as the `i` flag would as well where the flags are not given', () => {
    expect(analyzeForReDoS('^[A-Z]+[a-z]+$', 'polynomial').vulnerabilityType).toBe(OVERLAP.name);
  });

  describe('with the flags given', () => {
    const type = (pattern: string | RegExp, flags?: string) =>
      analyzeForReDoS(pattern, 'polynomial', flags).vulnerabilityType;

    it('folds case only with `i`', () => {
      expect(type('^[A-Z]+[a-z]+$', '')).toBeUndefined();
      expect(type('^[A-Z]+[a-z]+$', 'g')).toBeUndefined();
      expect(type('^[A-Z]+[a-z]+$', 'i')).toBe(OVERLAP.name);
      expect(type('^[A-Z]+[a-z]+$')).toBe(OVERLAP.name);
    });

    it('takes the flags of a RegExp, unless they are given', () => {
      expect(type(/^[A-Z]+[a-z]+$/)).toBeUndefined();
      expect(type(/^[A-Z]+[a-z]+$/i)).toBe(OVERLAP.name);
      expect(type(/^[A-Z]+[a-z]+$/i, '')).toBeUndefined();
      expect(analyzeForReDoS(/^Bearer\s+(.+)$/, 'polynomial').pattern).toBe('^Bearer\\s+(.+)$');
    });

    it.each([
      ['.+\\n+', '.+', '\\n+'],
      ['\\n*.*', '\\n*', '.*'],
      ['^.*\\n\\s*$', '.*', '\\s*'],
      ['[^x]*.+', '[^x]*', '.+'],
    ])('lets `.` match a line terminator only with `s`: %s', (pattern, first, second) => {
      if (pattern !== '[^x]*.+') expect(type(pattern, '')).toBeUndefined();
      const result = analyzeForReDoS(pattern, 'polynomial', 's');
      expect(result.vulnerabilityType).toBe(OVERLAP.name);
      expect(result.explanation).toContain(`${first} and ${second}`);
    });

    it('reads `\\u{...}` and `\\p{...}` as escapes only with `u` or `v`', () => {
      // Without `u`, `\\u{2}` is `uu` and `\\p{L}` the text `p{L}`
      expect(type('\\u{61}+a+', '')).toBeUndefined();
      expect(type('\\u{61}+a+', 'u')).toBe(OVERLAP.name);
      expect(type('\\p{L}+\\s+', '')).toBeUndefined();
      // A Unicode property is not modelled: it may match anything
      expect(type('\\p{L}+\\s+', 'u')).toBe(OVERLAP.name);
    });

    it('folds U+017F and U+212A to `s` and `k` with `i` and `u` only', () => {
      expect(type('\\u017f+s+', 'iu')).toBe(OVERLAP.name);
      expect(type('\\u017f+s+', 'i')).toBeUndefined();
      expect(type('\\w+\\u212a+', 'iu')).toBe(OVERLAP.name);
      expect(type('\\w+\\u212a+', 'i')).toBeUndefined();
    });

    it('reads a surrogate pair as one character with `u`', () => {
      expect(type('\u{1F600}+\u{1F600}+', 'u')).toBe(OVERLAP.name);
      expect(type('\u{1F600}+x+', 'u')).toBeUndefined();
    });

    it('takes a `v` class with set operations for one that may match anything', () => {
      expect(type('[\\w--\\d]+\\d+', 'v')).toBe(OVERLAP.name);
      expect(type('[[a-z]]+[0-9]+', 'v')).toBe(OVERLAP.name);
      expect(type('[a-z]+[0-9]+', 'v')).toBeUndefined();
    });

    it('reads a JSON Schema pattern (no flags) as written', () => {
      expect(type('^Bearer\\s+(.+)$', '')).toBe(OVERLAP.name);
      expect(type('^Bearer[ \\t]+(\\S.*)$', '')).toBeUndefined();
    });
  });

  describe('cases from the review', () => {
    const result = (pattern: string, flags = '') => analyzeForReDoS(pattern, 'polynomial', flags);

    it('keeps a negated class that holds an unmodelled escape unknown, not empty', () => {
      // `\\p{ASCII}` is read as any character: its complement is not known, so it is not empty
      expect(result('[^\\p{ASCII}]+[^\\x00-\\x7f]+', 'u').vulnerabilityType).toBe(OVERLAP.name);
      expect(result('[^\\p{L}]+\\s+', 'u').vulnerabilityType).toBe(OVERLAP.name);
      // A negated class that is known stays exact
      expect(result('[^\\s\\S]+.+').vulnerabilityType).toBeUndefined();
    });

    it('reads a brace count of any length, and one too large for a number as unbounded', () => {
      const zeros = '0'.repeat(40);
      expect(result(`\\s{${zeros}1,}.+`)).toMatchObject({ vulnerabilityType: OVERLAP.name });
      expect(result(`\\s+.{${zeros}1,}`).vulnerabilityType).toBe(OVERLAP.name);
      expect(result(`\\s{0,${'9'.repeat(400)}}.+`).vulnerabilityType).toBe(OVERLAP.name);
      // A count of zero, however it is written, matches nothing
      expect(result(`a+a{${zeros}}a+`).vulnerabilityType).toBe(OVERLAP.name);
      expect(result(`a{${zeros}}a+`).vulnerabilityType).toBeUndefined();
      expect(result('\\s{1,99}.+').vulnerabilityType).toBeUndefined();
    });

    it('checks each required item against both quantifiers', () => {
      // `[bc]+` cannot match the required `a`, so the input cannot be split between the two
      expect(result('^[ab]+ab[bc]+$').vulnerabilityType).toBeUndefined();
      expect(result('^[ab]+a[ab]+$').vulnerabilityType).toBe(OVERLAP.name);
      expect(result('\\w+ab\\w+').vulnerabilityType).toBe(OVERLAP.name);
    });

    it('drops a group repeated zero times', () => {
      expect(result('^(?:a+){0}a+$').vulnerabilityType).toBeUndefined();
      expect(result('^(?:a+){0,0}a+$').vulnerabilityType).toBeUndefined();
      expect(result('(?:\\s+.+){0}x').vulnerabilityType).toBeUndefined();
      // Once is enough for both
      expect(result('^(?:a+){0,1}a+$').vulnerabilityType).toBe(OVERLAP.name);
      expect(result('(?:\\s+.+){0,1}x').vulnerabilityType).toBe(OVERLAP.name);
    });

    it('reads a legacy octal escape without `u`, and both readings where the flags are not known', () => {
      // `\\141` is `a`, `\\01` is U+0001
      expect(result('^[\\141]+[a]+$').vulnerabilityType).toBe(OVERLAP.name);
      expect(result('^[\\141]+[4]+$').vulnerabilityType).toBeUndefined();
      expect(result('[\\01]+[\\x01]+').vulnerabilityType).toBe(OVERLAP.name);
      expect(result('[\\01]+[\\x00]+').vulnerabilityType).toBeUndefined();
      expect(result('[\\01]+1+').vulnerabilityType).toBeUndefined();
      // Three digits up to 0o377; `\\477` is `\\47` and `7`
      expect(result('[\\377]+[\\xff]+').vulnerabilityType).toBe(OVERLAP.name);
      expect(result('[\\477]+7+').vulnerabilityType).toBe(OVERLAP.name);
      // Outside a class, `\\01` is U+0001 too
      expect(result('[\\x01]+\\01+').vulnerabilityType).toBe(OVERLAP.name);
      // `\\8` and `\\9` are the digits
      expect(result('[\\8]+8+').vulnerabilityType).toBe(OVERLAP.name);
      expect(result('[\\9]+9+').vulnerabilityType).toBe(OVERLAP.name);
      expect(result('[\\8]+[\\x08]+').vulnerabilityType).toBeUndefined();
      // With `u`, `\\0` is U+0000, as before
      expect(result('[\\0]+[\\x00]+', 'u').vulnerabilityType).toBe(OVERLAP.name);
      expect(result('^[\\141]+[a]+$', 'u').vulnerabilityType).toBeUndefined();
      // Flags not known: the octal reading and the digits are both there
      expect(analyzeForReDoS('^[\\141]+[a]+$', 'polynomial').vulnerabilityType).toBe(OVERLAP.name);
      expect(analyzeForReDoS('^[\\141]+[4]+$', 'polynomial').vulnerabilityType).toBe(OVERLAP.name);
    });

    it('keeps each reading whole where the flags are not known, so a range reads the same at both ends', () => {
      const unknown = (pattern: string) => analyzeForReDoS(pattern, 'polynomial').vulnerabilityType;
      // `\\141-z` is `a-z` without `u`
      expect(unknown('[\\141-z]+[m]+')).toBe(OVERLAP.name);
      expect(result('[\\141-z]+[m]+')).toMatchObject({ vulnerabilityType: OVERLAP.name });
      // Only the octal reading (`a-b`) meets `a`; only the digit reading (`1`, `4`, `1-1`, `4`, `2`) meets `4`
      expect(result('[\\141-\\142]+[a]+').vulnerabilityType).toBe(OVERLAP.name);
      expect(result('[\\141-\\142]+[4]+').vulnerabilityType).toBeUndefined();
      expect(unknown('[\\141-\\142]+[a]+')).toBe(OVERLAP.name);
      expect(unknown('[\\141-\\142]+[4]+')).toBe(OVERLAP.name);
      // `\\061-\\071` is the digits 1 to 9 as octal codes
      expect(result('[\\061-\\071]+[5]+').vulnerabilityType).toBe(OVERLAP.name);
      expect(unknown('[\\061-\\071]+[5]+')).toBe(OVERLAP.name);
      // `\\u{61}-z` is `a-z` with `u`, and `u`, `{`, `6`, `1`, `}-z` without
      expect(unknown('[\\u{61}-z]+m+')).toBe(OVERLAP.name);
      expect(result('[\\u{61}-z]+m+').vulnerabilityType).toBeUndefined();
      expect(unknown('[\\u{61}-z]+u+')).toBe(OVERLAP.name);
      // `i` with `u`: U+017F is `s`
      expect(unknown('\\u017f+s+')).toBe(OVERLAP.name);
      // and `[^a-z]` matches neither U+017F nor U+212A, which `[a-z]` does
      expect(unknown('[^a-z]+[a-z]+')).toBeUndefined();
      expect(result('[^a-z]+[a-z]+', 'iu').vulnerabilityType).toBeUndefined();
      expect(result('\\W+\\u212a+', 'iu').vulnerabilityType).toBeUndefined();
      expect(result('\\W+\\u212a+', 'u').vulnerabilityType).toBe(OVERLAP.name);
    });

    it('reads a class with `v` set operations as `v` would where the flags are not known', () => {
      const unknown = (pattern: string) => analyzeForReDoS(pattern, 'polynomial').vulnerabilityType;
      // With `v`, `[0--9]` is `0` without `9` (just `0`), so `[^0--9]` takes `.`. Without `v` the pattern
      // is not valid (the range `0--` is out of order); read as a range, `[^0--9]` leaves `.` out
      expect(unknown('^[^0--9]+[.]+$')).toBe(OVERLAP.name);
      expect(result('^[^0--9]+[.]+$', 'v').vulnerabilityType).toBe(OVERLAP.name);
      expect(result('^[^0--9]+[.]+$').vulnerabilityType).toBeUndefined();
      // With `v`, `[0&&9]` is empty, so `[^0&&9]` takes `&`; without, it is `0`, `&`, `9`
      expect(unknown('^[^0&&9]+[&]+$')).toBe(OVERLAP.name);
      expect(result('^[^0&&9]+[&]+$', 'v').vulnerabilityType).toBe(OVERLAP.name);
      expect(result('^[^0&&9]+[&]+$').vulnerabilityType).toBeUndefined();
      // `\\q{...}`
      expect(unknown('^[^\\q{x}]+x+$')).toBe(OVERLAP.name);
      // Ordinary classes are read as before
      expect(unknown('^[0-9]+[a-z]+$')).toBeUndefined();
      expect(unknown('^[^0-9]+[5]+$')).toBeUndefined();
    });

    it('names the quantifiers that make the overlap', () => {
      expect(result('(?:b+|a+)a(?:b+|a+)').explanation).toContain('a+ and a+');
    });
  });

  it('is looked for at the polynomial level only', () => {
    expect(analyzeForReDoS('^Bearer\\s+(.+)$', 'catastrophic')).toMatchObject({ vulnerable: false, score: 0 });
  });

  it('warns but does not block, and leaves a stronger type its name', () => {
    expect(OVERLAP.baseScore).toBeGreaterThanOrEqual(REDOS_THRESHOLDS.WARN);
    expect(OVERLAP.baseScore).toBeLessThan(REDOS_THRESHOLDS.BLOCK);
    expect(analyzeForReDoS('.*a.*', 'polynomial').vulnerabilityType).toBe(REDOS_PATTERNS.MULTIPLE_GREEDY.name);
    expect(analyzeForReDoS('(a+)+.+', 'polynomial').vulnerabilityType).toBe(REDOS_PATTERNS.NESTED_QUANTIFIER.name);
  });

  it('reads the whole pattern, not its first 500 characters', () => {
    const result = analyzeForReDoS(`${'\\d+-'.repeat(200)}\\s+.+`, 'polynomial');
    expect(result.vulnerabilityType).toBe(OVERLAP.name);
  });

  it.each([
    ['', ''],
    ['an unclosed group', '(\\s+'],
    ['an unopened group', '\\s+)'],
    ['an unclosed class', '[\\s'],
    ['a trailing backslash', '\\s+\\'],
    ['a brace that is not a quantifier', 'a{x}+'],
  ])('does not throw on %s', (_name, pattern) => {
    expect(() => analyzeForReDoS(pattern, 'polynomial')).not.toThrow();
  });

  it.each([
    ['a long sequence', '\\d+-'],
    ['many alternatives', '\\d+|'],
    ['many optional items', 'a?'],
    ['many classes', '[\\x00-\\x2f]+:'],
    ['many groups', '(?:-\\w+)?'],
    ['groups nested deeply', '('],
    ['openings without an end', '\\p{'],
    ['named groups without an end', '(?<'],
    ['`v` classes without an end', '[[a'],
    ['brace counts', 'a{0,1}{1'],
    ['many required items', '\\w+abcdefghijklmnop-'],
    ['octal escapes', '[\\141\\0123]+-'],
  ])('takes linear time on %s 100,000 characters long', (_name, unit) => {
    const pattern = unit.repeat(Math.ceil(100_000 / unit.length)).slice(0, 100_000);
    for (const flags of [undefined, '', 'isuv']) {
      analyzeForReDoS(pattern, 'polynomial', flags);
      // Processor time, the best of three runs, so that a busy machine does not count.
      // A linear analysis takes 5 to 80 ms, on a CI runner too; a quadratic one takes seconds.
      let best = Infinity;
      for (let run = 0; run < 3; run++) {
        const start = process.cpuUsage();
        analyzeForReDoS(pattern, 'polynomial', flags);
        const { user, system } = process.cpuUsage(start);
        best = Math.min(best, (user + system) / 1000);
      }
      expect(best).toBeLessThan(250);
    }
  });
});
