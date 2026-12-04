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

  it('reads the pattern as the `i` flag would as well: the flags are not part of it', () => {
    expect(analyzeForReDoS('^[A-Z]+[a-z]+$', 'polynomial').vulnerabilityType).toBe(OVERLAP.name);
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
  ])('takes linear time on %s 100,000 characters long', (_name, unit) => {
    const pattern = unit.repeat(Math.ceil(100_000 / unit.length)).slice(0, 100_000);
    analyzeForReDoS(pattern, 'polynomial');
    // The best of three runs: a quadratic analysis takes seconds here, not milliseconds
    let best = Infinity;
    for (let run = 0; run < 3; run++) {
      const start = performance.now();
      analyzeForReDoS(pattern, 'polynomial');
      best = Math.min(best, performance.now() - start);
    }
    expect(best).toBeLessThan(50);
  });
});
