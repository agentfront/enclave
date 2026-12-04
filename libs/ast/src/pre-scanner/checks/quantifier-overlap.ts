/**
 * Adjacent quantifiers that can match the same character (`\s+.+`, `[^<(]+?\s*`, `\w+_\w+`).
 *
 * When two unbounded quantifiers follow each other and some character can be taken by either, an
 * input made of that character can be split between them in as many ways as it is long. A match
 * that fails at the end then tries every split: quadratic time in the length of the input.
 *
 * The pattern is read left to right, with an explicit stack for groups, so the time is linear in its
 * length whatever it is. Each atom gets an approximate character set: the ASCII characters exactly,
 * the characters above U+007F as two classes (white space, and the rest). Where the approximation is
 * unsure (a backreference, `\p{...}`), the set is larger, so an overlap is reported rather than
 * missed. The pattern is read as its flags define it (`i`, `s`, `u`, `v`). Where they are not known,
 * it is read in each way the flags can make it differ, each reading whole (an escape that is a range
 * endpoint reads the same way at both ends): without `u` and with `v` (which reads `\141`, `\u{...}`
 * and `\p{...}` differently), and each again as `i` reads it.
 *
 * @module pre-scanner/checks/quantifier-overlap
 */

/** Four 32-bit words for U+0000-U+007F, then the flags below for the characters above. */
type CharSet = readonly number[];

const SPACE_SOME = 1; // some non-ASCII white space (U+00A0, U+2028, U+FEFF, ...)
const SPACE_ALL = 2; // all of it
const OTHER_SOME = 4; // some other non-ASCII character
const OTHER_ALL = 8; // all of them
const UNMODELLED = 16; // not worked out (a Unicode property): its complement is not known either
// U+017F and U+212A, which `i` with `u` folds to `s` and `k`: kept apart so `[^a-z]` with `iu` stays exact
const FOLD_SOME = 32; // one of them (or both)
const FOLD_ALL = 64; // both
const NON_ASCII = SPACE_SOME | SPACE_ALL | OTHER_SOME | OTHER_ALL | FOLD_SOME | FOLD_ALL;

/** The white space above U+007F that `\s` matches, as runs of code points. */
const NON_ASCII_SPACE: ReadonlyArray<readonly [number, number]> = [
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
  [0xfeff, 0xfeff],
];

// Module constants rather than globals: the scan reads them for every atom
const UNBOUNDED = Infinity;
const EMPTY: CharSet = [0, 0, 0, 0, 0];
const ANY_UNMODELLED: CharSet = [~0 >>> 0, ~0 >>> 0, ~0 >>> 0, ~0 >>> 0, NON_ASCII | UNMODELLED];
const ANY: CharSet = [~0 >>> 0, ~0 >>> 0, ~0 >>> 0, ~0 >>> 0, NON_ASCII];

function addRange(set: number[], lo: number, hi: number): void {
  for (let w = lo >> 5; w < 4 && w <= hi >> 5; w++) {
    const from = lo > w * 32 ? lo - w * 32 : 0;
    const to = hi < w * 32 + 31 ? hi - w * 32 : 31;
    // The bits from..to of the word
    set[w] = (set[w] | ((~0 >>> (31 - to)) & (~0 << from))) >>> 0;
  }
  if (hi < 128) return;
  const from = lo > 128 ? lo : 128;
  // Inside one run of white space, or one of the two folding characters, it has no other character
  let noOther = (from === 0x17f && hi === 0x17f) || (from === 0x212a && hi === 0x212a);
  if (from <= 0x17f && hi >= 0x17f) set[4] |= FOLD_SOME;
  if (from <= 0x212a && hi >= 0x212a) set[4] |= from <= 0x17f ? FOLD_SOME | FOLD_ALL : FOLD_SOME;
  for (const [a, b] of NON_ASCII_SPACE) {
    if (from <= b && hi >= a) set[4] |= SPACE_SOME;
    if (from >= a && hi <= b) noOther = true;
  }
  if (from <= 0xa0 && hi >= 0xfeff) set[4] |= SPACE_ALL;
  if (!noOther) set[4] |= OTHER_SOME;
  if (from === 128 && hi >= 0x10ffff) set[4] |= OTHER_ALL;
}

function makeSet(...ranges: Array<[number, number]>): CharSet {
  const set = [0, 0, 0, 0, 0];
  for (const [lo, hi] of ranges) addRange(set, lo, hi);
  return set;
}

function negate(s: CharSet): CharSet {
  const f = s[4];
  return [
    ~s[0] >>> 0,
    ~s[1] >>> 0,
    ~s[2] >>> 0,
    ~s[3] >>> 0,
    (f & SPACE_ALL ? 0 : SPACE_SOME) |
      (f & SPACE_SOME ? 0 : SPACE_ALL) |
      (f & OTHER_ALL ? 0 : OTHER_SOME) |
      (f & OTHER_SOME ? 0 : OTHER_ALL) |
      (f & FOLD_ALL ? 0 : FOLD_SOME) |
      (f & FOLD_SOME ? 0 : FOLD_ALL),
  ];
}

function union(a: CharSet, b: CharSet): CharSet {
  if (a === EMPTY || a === b) return b;
  if (b === EMPTY) return a;
  return [(a[0] | b[0]) >>> 0, (a[1] | b[1]) >>> 0, (a[2] | b[2]) >>> 0, (a[3] | b[3]) >>> 0, a[4] | b[4]];
}

function intersect(a: CharSet, b: CharSet): CharSet {
  return [(a[0] & b[0]) >>> 0, (a[1] & b[1]) >>> 0, (a[2] & b[2]) >>> 0, (a[3] & b[3]) >>> 0, a[4] & b[4]];
}

function intersects(a: CharSet, b: CharSet): boolean {
  return (
    (a[0] & b[0]) !== 0 ||
    (a[1] & b[1]) !== 0 ||
    (a[2] & b[2]) !== 0 ||
    (a[3] & b[3]) !== 0 ||
    (a[4] & b[4] & (SPACE_SOME | OTHER_SOME | FOLD_SOME)) !== 0
  );
}

const hasLetter = (set: CharSet): boolean => ((set[2] | set[3]) & 0x07fffffe) !== 0;

/** Adds the other case of each ASCII letter, as the `i` flag does. */
function foldCase(set: number[], unicode: boolean): void {
  // With `u` (or `v`), `s` and `k` also match U+017F and U+212A
  if (unicode) {
    const letters = set[2] | set[3];
    if (letters & ((1 << 11) | (1 << 19))) set[4] |= FOLD_SOME;
    if ((letters & (1 << 11)) !== 0 && (letters & (1 << 19)) !== 0) set[4] |= FOLD_ALL;
  }
  for (let c = 65; c <= 90; c++) {
    const upper = (set[2] >>> (c & 31)) & 1;
    const lower = (set[3] >>> (c & 31)) & 1;
    if (upper | lower) {
      set[2] = (set[2] | (1 << (c & 31))) >>> 0;
      set[3] = (set[3] | (1 << (c & 31))) >>> 0;
    }
  }
}

const DIGIT = makeSet([48, 57]);
const WORD = makeSet([48, 57], [65, 90], [95, 95], [97, 122]);
const SPACE = (() => {
  const set = makeSet([9, 13], [32, 32]);
  return [set[0], set[1], set[2], set[3], SPACE_SOME | SPACE_ALL];
})();
const DOT = makeSet([0, 9], [11, 12], [14, 0x2027], [0x202a, 0x10ffff]);
const CLASS_ESCAPES: Record<string, CharSet> = {
  d: DIGIT,
  D: negate(DIGIT),
  w: WORD,
  W: negate(WORD),
  s: SPACE,
  S: negate(SPACE),
};
const CONTROL_ESCAPES: Record<string, number> = { t: 9, n: 10, v: 11, f: 12, r: 13, '0': 0 };
/** With `i` and `u` (or `v`), `\w` also matches U+017F and U+212A, the other cases of `s` and `k`. */
const WORD_IU: CharSet = [WORD[0], WORD[1], WORD[2], WORD[3], FOLD_SOME | FOLD_ALL];
const CLASS_ESCAPES_IU: Record<string, CharSet> = { ...CLASS_ESCAPES, w: WORD_IU, W: negate(WORD_IU) };

/** How a scan reads the pattern. */
interface Reading {
  ignoreCase: boolean;
  dotAll: boolean;
  /**
   * `u` or `v`: code points rather than code units, Unicode case folding, `\u{...}` and `\p{...}`
   * escapes; without it a legacy octal escape (`\141`), and `\u{` and `\p{` are letters
   */
  unicode: boolean;
  /** `v`: set operations and nested classes, which are not modelled (such a class matches anything) */
  sets: boolean;
}

/**
 * The readings where the flags are not known (`.` without `s`, as before). `v` reads a class like `u`
 * does, or as anything where it has set operations, so it stands for `u` too.
 */
const LEGACY: Reading = { ignoreCase: false, dotAll: false, unicode: false, sets: false };
const UNICODE_SETS: Reading = { ignoreCase: false, dotAll: false, unicode: true, sets: true };

/** An unbounded quantifier, kept in a tree of joins so that merging lists costs nothing. */
type Quantified = { set: CharSet; start: number; end: number } | { left: Quantified; right: Quantified };
/** The quantifiers of a part of the pattern that can reach its start (head) or its end (tail). */
interface Reach {
  set: CharSet;
  list: Quantified | null;
}
const NOWHERE: Reach = { set: EMPTY, list: null };

function join(a: Reach, b: Reach): Reach {
  if (!a.list) return b;
  if (!b.list) return a;
  return { set: union(a.set, b.set), list: { left: a.list, right: b.list } };
}

/** What a sequence, a group or an atom looks like from outside. */
interface Item {
  nullable: boolean;
  first: CharSet;
  last: CharSet;
  head: Reach;
  tail: Reach;
}
const ZERO_WIDTH: Item = { nullable: true, first: EMPTY, last: EMPTY, head: NOWHERE, tail: NOWHERE };

/** How many required items a sequence keeps one by one; past that it keeps their union (more reports). */
const MAX_PASSED = 8;

/**
 * The alternative being read. Its tail is the quantifiers live at this point. Those that went past
 * required items they can match themselves (`\w+` past the `_` of `\w+_\w+`) are in `carried`: they meet
 * a later quantifier only where it can match each of those items too (`passed`, the characters of each
 * that the quantifiers before it can match), since the input that splits between the two is made of
 * them. Past MAX_PASSED distinct items, `passed` is null and only their union (`passedUnion`) is kept.
 */
interface Sequence extends Item {
  carried: Reach;
  passed: CharSet[] | null;
  passedUnion: CharSet;
}

interface Frame {
  start: number;
  zeroWidth: boolean;
  /** The alternatives already closed by `|`. */
  alt: Item | null;
  seq: Sequence;
  /** An overlap found inside the group, reported once its quantifier shows it can run at all */
  pending: Overlap | null;
}

const newSequence = (): Sequence => ({
  nullable: true,
  first: EMPTY,
  last: EMPTY,
  head: NOWHERE,
  tail: NOWHERE,
  carried: NOWHERE,
  passed: [],
  passedUnion: EMPTY,
});

/** Whether `set` can match each of the required items (their union, past MAX_PASSED). */
function matchesEach(passed: CharSet[] | null, passedUnion: CharSet, set: CharSet): boolean {
  return passed ? passed.every((item) => intersects(item, set)) : intersects(passedUnion, set);
}

/** The quantifiers live at the end of a sequence, for the items after it (outside its group). */
function exportedTail(seq: Sequence): Reach {
  if (!seq.carried.list) return seq.tail;
  // One set stands for the carried quantifiers here: the characters of any of the items (more reports)
  return join(seq.tail, { set: intersect(seq.carried.set, seq.passedUnion), list: seq.carried.list });
}

/** The two quantifiers found, as their text in the pattern. */
export interface QuantifierOverlap {
  first: string;
  second: string;
}

/** The required items between two quantifiers, each of which both match (see Sequence) */
interface Passed {
  passed: CharSet[] | null;
  passedUnion: CharSet;
}

class Overlap extends Error {
  constructor(
    readonly earlier: Reach,
    readonly later: Reach,
    /** Null where nothing is required between them, and they share a character */
    readonly through: Passed | null = null,
  ) {
    super('overlap');
  }
}

type Leaf = { set: CharSet; start: number; end: number };

function findQuantifier(list: Quantified | null, accepts: (set: CharSet) => boolean): Leaf | null {
  const stack: Quantified[] = list ? [list] : [];
  for (let node = stack.pop(); node; node = stack.pop()) {
    if ('left' in node) stack.push(node.right, node.left);
    else if (accepts(node.set)) return node;
  }
  return null;
}

/** The two quantifiers that justify an overlap: they share a character, or both match each required item. */
function witnesses(o: Overlap): [Leaf | null, Leaf | null] {
  const { through } = o;
  if (!through) {
    const a = findQuantifier(o.earlier.list, (set) => intersects(set, o.later.set));
    return [a, a && findQuantifier(o.later.list, (set) => intersects(set, a.set))];
  }
  const each = (set: CharSet) => matchesEach(through.passed, through.passedUnion, set);
  return [findQuantifier(o.earlier.list, each), findQuantifier(o.later.list, each)];
}

/**
 * Finds two unbounded quantifiers (`+`, `*`, `{n,}`, lazy or not) that follow each other, with only
 * items that can match the empty string, or that both quantifiers can match themselves, between them,
 * and that can match a common character. Returns null when there are none.
 */
export function findOverlappingQuantifiers(pattern: string, flags?: string): QuantifierOverlap | null {
  try {
    if (flags === undefined) {
      // The flags are not known: each reading, then as `i` reads it. A reading is skipped where the
      // pattern has nothing it reads differently: `i` without a letter, `u`/`v` without an escape or
      // class syntax they change, `i` with `u` without `s`, `k`, `\w` or U+017F/U+212A.
      const legacy = scan(pattern, LEGACY);
      if (legacy.letters) scan(pattern, { ...LEGACY, ignoreCase: true });
      if (legacy.unicodeDiffers) scan(pattern, UNICODE_SETS);
      if (legacy.foldDiffers || (legacy.letters && legacy.unicodeDiffers)) {
        scan(pattern, { ...UNICODE_SETS, ignoreCase: true });
      }
    } else {
      const unicode = flags.includes('u') || flags.includes('v');
      scan(pattern, {
        ignoreCase: flags.includes('i'),
        dotAll: flags.includes('s'),
        unicode,
        sets: flags.includes('v'),
      });
    }
    return null;
  } catch (error) {
    if (!(error instanceof Overlap)) throw error;
    const [a, b] = witnesses(error);
    const text = (q: Leaf | null) => {
      const s = q ? pattern.slice(q.start, q.end) : '?';
      return s.length > 40 ? `${s.slice(0, 37)}...` : s;
    };
    return { first: text(a), second: text(b) };
  }
}

/** Adds an item to the sequence; returns the overlap it makes with the quantifiers before it, if any. */
function addItem(seq: Sequence, item: Item): Overlap | null {
  let found: Overlap | null = null;
  // Only an item that starts with a quantifier can make an overlap with the quantifiers before it
  if (item.head.list) {
    if (intersects(seq.tail.set, item.head.set)) found = new Overlap(seq.tail, item.head);
    else if (seq.carried.list && matchesEach(seq.passed, seq.passedUnion, item.head.set)) {
      found = new Overlap(seq.carried, item.head, {
        // A copy: the sequence adds to its own list in place
        passed: seq.passed && [...seq.passed],
        passedUnion: seq.passedUnion,
      });
    }
  }
  if (seq.nullable) {
    seq.head = join(seq.head, item.head);
    seq.first = union(seq.first, item.first);
  }
  if (item.nullable) {
    seq.tail = join(seq.tail, item.tail);
    seq.last = union(seq.last, item.last);
    return found;
  }
  const reach = union(seq.tail.set, seq.carried.set);
  if (intersects(reach, item.first) && intersects(reach, item.last)) {
    // A required item that the live quantifiers can match themselves leaves them live
    const chars = intersect(reach, union(item.first, item.last));
    seq.carried = join(seq.carried, seq.tail);
    seq.passedUnion = union(seq.passedUnion, chars);
    if (seq.passed && !seq.passed.some((known) => sameSet(known, chars))) {
      if (seq.passed.length < MAX_PASSED) seq.passed.push(chars);
      else seq.passed = null;
    }
  } else {
    seq.carried = NOWHERE;
    seq.passed = [];
    seq.passedUnion = EMPTY;
  }
  seq.tail = item.tail;
  seq.last = item.last;
  seq.nullable = false;
  return found;
}

function sameSet(a: CharSet, b: CharSet): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3] && a[4] === b[4];
}

/** Ends the alternative being read; returns the group's alternatives so far, as one item. */
function closeAlternative(frame: Frame): Item {
  const { alt, seq } = frame;
  const tail = exportedTail(seq);
  const merged: Item = alt
    ? {
        nullable: alt.nullable || seq.nullable,
        first: union(alt.first, seq.first),
        last: union(alt.last, seq.last),
        head: join(alt.head, seq.head),
        tail: join(alt.tail, tail),
      }
    : { nullable: seq.nullable, first: seq.first, last: seq.last, head: seq.head, tail };
  frame.alt = merged;
  frame.seq = newSequence();
  return merged;
}

/** What a scan saw that another reading of the pattern would read differently. */
interface Seen {
  /** An ASCII letter in a literal or a class (`i` changes it) */
  letters: boolean;
  /** An escape (`\0`-`\9` in a class, `\p`, `\u{`, `\q`), a surrogate, or `[`, `--`, `&&` in a class */
  unicodeDiffers: boolean;
  /** `s`, `k`, `\w`, `\W`, U+017F or U+212A, which `i` with `u` reads differently */
  foldDiffers: boolean;
}

/** Throws Overlap where it finds one; returns what it saw. */
function scan(p: string, reading: Reading): Seen {
  const { ignoreCase, dotAll, unicode, sets } = reading;
  const classEscapes = ignoreCase && unicode ? CLASS_ESCAPES_IU : CLASS_ESCAPES;
  const n = p.length;
  let letters = false;
  let unicodeDiffers = false;
  let foldDiffers = false;
  /** `s`, `S`, `k`, `K`, U+017F or U+212A in a set */
  const folds = (set: CharSet): boolean =>
    ((set[2] | set[3]) & ((1 << 11) | (1 << 19))) !== 0 || (set[4] & FOLD_SOME) !== 0;
  const frames: Frame[] = [{ start: 0, zeroWidth: false, alt: null, seq: newSequence(), pending: null }];
  let i = 0;

  const hex = (from: number, count: number): number => {
    const digits = p.slice(from, from + count);
    return digits.length === count && /^[0-9a-fA-F]+$/.test(digits) ? parseInt(digits, 16) : -1;
  };
  /** Where `ch` closes a short construct opened at i (`\p{...}`, `(?<name>`): looked for in a bounded window. */
  const closing = (ch: string): number => {
    const at = p.slice(i, i + 64).indexOf(ch);
    return at < 0 ? -1 : i + at;
  };
  const skipPast = (ch: string): void => {
    const close = closing(ch);
    i = close < 0 ? i + 1 : close + 1;
  };

  /** Reads the escape after the backslash at i - 1: a character code, or a set for a class escape. */
  const escape = (inClass: boolean): number | CharSet => {
    if (i >= n) return 92;
    const c = p[i++];
    if (c === 'w' || c === 'W') foldDiffers = true;
    if (c in classEscapes) return classEscapes[c];
    if ((c >= '0' && c <= '9') || c === 'p' || c === 'P' || c === 'q' || (c === 'u' && p[i] === '{')) {
      unicodeDiffers = true;
    }
    if (!unicode && c >= '0' && c <= '7') {
      // Without `u`, a legacy octal escape (`\141` is `a`, `\01` U+0001): up to three digits, at most
      // 0o377. Outside a class only `\0` reaches here; `\1`-`\9` are read as backreferences.
      let code = c.charCodeAt(0) - 48;
      for (let k = c <= '3' ? 2 : 1; k > 0 && p[i] >= '0' && p[i] <= '7'; k--) code = code * 8 + p.charCodeAt(i++) - 48;
      return code;
    }
    if (c in CONTROL_ESCAPES) return CONTROL_ESCAPES[c];
    if (inClass && c === 'b') return 8;
    if ((c === 'p' || c === 'P') && unicode) {
      // A Unicode property: its characters are not known here
      const close = p[i] === '{' ? closing('}') : -1;
      if (close > 0) i = close + 1;
      return ANY_UNMODELLED;
    }
    if (c === 'c' && /[a-zA-Z]/.test(p[i] ?? '')) return p.charCodeAt(i++) & 31;
    const fixed = c === 'x' ? hex(i, 2) : c === 'u' ? hex(i, 4) : -1;
    if (fixed >= 0) {
      i += c === 'x' ? 2 : 4;
      return fixed;
    }
    if (c === 'u' && p[i] === '{' && unicode) {
      const close = closing('}');
      const code = close > 0 ? hex(i + 1, close - i - 1) : -1;
      if (code >= 0) {
        i = close + 1;
        return code > 0x10ffff ? 0x10ffff : code;
      }
    }
    return literal(i - 1);
  };

  /** The character at `at`, a whole surrogate pair with `u`; moves i past it. */
  const literal = (at: number): number => {
    const code = unicode ? (p.codePointAt(at) ?? 0) : p.charCodeAt(at);
    if (code >= 0xd800 && code <= 0xdfff) unicodeDiffers = true;
    i = at + (code > 0xffff ? 2 : 1);
    return code;
  };

  /** Adds lo..hi, and with `i` and `u` the ASCII letter U+017F (`s`) or U+212A (`k`) folds to. */
  const addTo = (set: number[], lo: number, hi: number): void => {
    addRange(set, lo, hi);
    if (!(ignoreCase && unicode)) return;
    if (lo <= 0x17f && hi >= 0x17f) addRange(set, 115, 115);
    if (lo <= 0x212a && hi >= 0x212a) addRange(set, 107, 107);
  };

  const charSet = (code: number): CharSet => {
    const set = [0, 0, 0, 0, 0];
    addTo(set, code, code);
    letters ||= hasLetter(set);
    foldDiffers ||= folds(set);
    if (ignoreCase) foldCase(set, unicode);
    return set;
  };

  /** With `v`, a class with a nested class, `--`, `&&` or `\q{...}` matches anything here; i is moved past it. */
  const setOperationClass = (): boolean => {
    let depth = 1;
    let operations = false;
    let k = i;
    for (; k < n && depth > 0; k++) {
      const c = p[k];
      if (c === '\\') {
        operations ||= p[k + 1] === 'q';
        k++;
      } else if (c === '[') {
        depth++;
        operations = true;
      } else if (c === ']') depth--;
      else if ((c === '-' || c === '&') && p[k + 1] === c) operations = true;
    }
    if (operations) i = k;
    return operations;
  };

  const bracketClass = (): CharSet => {
    if (sets && setOperationClass()) return ANY_UNMODELLED;
    const negated = p[i] === '^';
    if (negated) i++;
    const set = [0, 0, 0, 0, 0];
    const add = (atom: number | CharSet) => {
      if (typeof atom === 'number') addTo(set, atom, atom);
      else for (let k = 0; k < 5; k++) set[k] = (set[k] | atom[k]) >>> 0;
    };
    const classAtom = (): number | CharSet => {
      if (p[i] !== '\\') return literal(i);
      i++;
      return escape(true);
    };
    // `v` reads `[`, `--`, `&&` and `\q` in a class differently: look for them in the text of the class
    // before its atoms and ranges are read (a range takes `-` and its end), up to the `]` that ends it here
    for (let k = i; k < n && p[k] !== ']'; k++) {
      const c = p[k];
      if (c === '[' || ((c === '-' || c === '&') && p[k + 1] === c) || (c === '\\' && p[k + 1] === 'q')) {
        unicodeDiffers = true;
      }
      if (c === '\\') k++;
    }
    while (i < n && p[i] !== ']') {
      const from = classAtom();
      if (p[i] === '-' && i + 1 < n && p[i + 1] !== ']') {
        i++;
        const to = classAtom();
        if (typeof from === 'number' && typeof to === 'number')
          addTo(set, from < to ? from : to, from < to ? to : from);
        else [from, 45, to].forEach(add);
      } else add(from);
    }
    i++;
    letters ||= hasLetter(set);
    foldDiffers ||= folds(set);
    if (ignoreCase) foldCase(set, unicode);
    // The complement of a set that is not known (`[^\p{ASCII}]`) is not known either
    if (negated && set[4] & UNMODELLED) return ANY_UNMODELLED;
    return negated ? negate(set) : set;
  };

  /** `*`, `+`, `?` or `{n}`, `{n,}`, `{n,m}` at i, with its lazy `?`; null when there is none. */
  const quantifier = (): { min: number; max: number } | null => {
    let min: number;
    let max: number;
    const c = p[i];
    if (c === '*' || c === '+' || c === '?') {
      i++;
      min = c === '+' ? 1 : 0;
      max = c === '?' ? 1 : UNBOUNDED;
    } else if (c === '{') {
      // Digits as long as they run (a count too large for a number is unbounded); not a quantifier
      // without `}`, and then the brace is a literal
      let k = i + 1;
      const digits = (): number => {
        const from = k;
        while (p[k] >= '0' && p[k] <= '9') k++;
        return k > from ? Number(p.slice(from, k)) : -1;
      };
      min = digits();
      if (min < 0) return null;
      max = min;
      if (p[k] === ',') {
        k++;
        max = digits();
        if (max < 0) max = UNBOUNDED;
      }
      if (p[k] !== '}') return null;
      i = k + 1;
    } else return null;
    if (p[i] === '?') i++;
    return { min, max };
  };

  /** An overlap is thrown at the top level; inside a group it waits for the group's quantifier. */
  const report = (found: Overlap | null): void => {
    if (!found) return;
    if (frames.length === 1) throw found;
    const top = frames[frames.length - 1];
    top.pending ??= found;
  };

  const finish = (item: Item, start: number, pending: Overlap | null = null): void => {
    const q = quantifier();
    if (q && q.max === 0) {
      // Repeated zero times, it matches nothing: neither its quantifiers nor what it found count
      report(addItem(frames[frames.length - 1].seq, ZERO_WIDTH));
      return;
    }
    report(pending);
    if (q) {
      // A repeated part also follows itself: its tail meets its own head
      if (q.max >= 2 && intersects(item.tail.set, item.head.set)) report(new Overlap(item.tail, item.head));
      const nullable = item.nullable || q.min === 0;
      if (q.max === UNBOUNDED) {
        const self = { start, end: i };
        item = {
          nullable,
          first: item.first,
          last: item.last,
          head: { set: item.first, list: { set: item.first, ...self } },
          tail: { set: item.last, list: { set: item.last, ...self } },
        };
      } else item = { ...item, nullable };
    }
    report(addItem(frames[frames.length - 1].seq, item));
  };

  const closeGroup = (): { item: Item; start: number; pending: Overlap | null } => {
    const frame = frames[frames.length - 1];
    frames.length--;
    const item = closeAlternative(frame);
    return { item: frame.zeroWidth ? ZERO_WIDTH : item, start: frame.start, pending: frame.pending };
  };

  while (i < n) {
    const start = i;
    const c = p[i++];
    if (c === '(') {
      let zeroWidth = false;
      if (p[i] === '?') {
        const kind = p.slice(i + 1, i + 3);
        zeroWidth = kind[0] === '=' || kind[0] === '!' || kind === '<=' || kind === '<!';
        if (zeroWidth) i += kind[0] === '<' ? 3 : 2;
        else if (kind[0] === '<') skipPast('>');
        else {
          // `(?:` or a modifier group `(?i-m:`
          i++;
          while (/[a-zA-Z-]/.test(p[i] ?? '')) i++;
          if (p[i] === ':') i++;
        }
      }
      frames.push({ start, zeroWidth, alt: null, seq: newSequence(), pending: null });
    } else if (c === ')') {
      if (frames.length > 1) {
        const group = closeGroup();
        finish(group.item, group.start, group.pending);
      }
    } else if (c === '|') {
      closeAlternative(frames[frames.length - 1]);
    } else if (c === '^' || c === '$') {
      report(addItem(frames[frames.length - 1].seq, ZERO_WIDTH));
    } else {
      let set: CharSet;
      let nullable = false;
      if (c === '.') set = dotAll ? ANY : DOT;
      else if (c === '[') set = bracketClass();
      else if (c === '\\' && (p[i] === 'b' || p[i] === 'B')) {
        i++;
        report(addItem(frames[frames.length - 1].seq, ZERO_WIDTH));
        continue;
      } else if (c === '\\' && ((p[i] >= '1' && p[i] <= '9') || (p[i] === 'k' && p[i + 1] === '<'))) {
        // A backreference: any text the group took, possibly none
        if (p[i] === 'k') skipPast('>');
        else while (p[i] >= '0' && p[i] <= '9') i++;
        set = ANY;
        nullable = true;
      } else if (c === '\\') {
        const atom = escape(false);
        set = typeof atom === 'number' ? charSet(atom) : atom;
      } else set = charSet(literal(start));
      finish({ nullable, first: set, last: set, head: NOWHERE, tail: NOWHERE }, start);
    }
  }
  // A group left open (an invalid pattern) is closed where the pattern ends
  while (frames.length > 1) {
    const group = closeGroup();
    report(group.pending);
    report(addItem(frames[frames.length - 1].seq, group.item));
  }
  return { letters, unicodeDiffers, foldDiffers };
}
