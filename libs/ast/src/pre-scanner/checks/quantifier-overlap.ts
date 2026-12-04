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
 * missed. The pattern is read as its flags define it (`i`, `s`, `u`, `v`); where they are not known,
 * it is read twice: as written, and as `i` reads it.
 *
 * @module pre-scanner/checks/quantifier-overlap
 */

/** Four 32-bit words for U+0000-U+007F, then the flags below for the characters above. */
type CharSet = readonly number[];

const SPACE_SOME = 1; // some non-ASCII white space (U+00A0, U+2028, U+FEFF, ...)
const SPACE_ALL = 2; // all of it
const OTHER_SOME = 4; // some other non-ASCII character
const OTHER_ALL = 8; // all of them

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
const ANY: CharSet = [~0 >>> 0, ~0 >>> 0, ~0 >>> 0, ~0 >>> 0, SPACE_SOME | SPACE_ALL | OTHER_SOME | OTHER_ALL];

function addRange(set: number[], lo: number, hi: number): void {
  for (let w = lo >> 5; w < 4 && w <= hi >> 5; w++) {
    const from = lo > w * 32 ? lo - w * 32 : 0;
    const to = hi < w * 32 + 31 ? hi - w * 32 : 31;
    // The bits from..to of the word
    set[w] = (set[w] | ((~0 >>> (31 - to)) & (~0 << from))) >>> 0;
  }
  if (hi < 128) return;
  const from = lo > 128 ? lo : 128;
  let onlySpace = false;
  for (const [a, b] of NON_ASCII_SPACE) {
    if (from <= b && hi >= a) set[4] |= SPACE_SOME;
    if (from >= a && hi <= b) onlySpace = true;
  }
  if (from <= 0xa0 && hi >= 0xfeff) set[4] |= SPACE_ALL;
  if (!onlySpace) set[4] |= OTHER_SOME;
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
      (f & OTHER_SOME ? 0 : OTHER_ALL),
  ];
}

function union(a: CharSet, b: CharSet): CharSet {
  if (a === EMPTY) return b;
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
    (a[4] & b[4] & (SPACE_SOME | OTHER_SOME)) !== 0
  );
}

const hasLetter = (set: CharSet): boolean => ((set[2] | set[3]) & 0x07fffffe) !== 0;

/** Adds the other case of each ASCII letter, as the `i` flag does. */
function foldCase(set: number[], unicode: boolean): void {
  // With `u` (or `v`), `s` and `k` also match U+017F and U+212A
  if (unicode && (set[2] | set[3]) & ((1 << 11) | (1 << 19))) set[4] |= OTHER_SOME;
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
const WORD_IU: CharSet = [WORD[0], WORD[1], WORD[2], WORD[3], OTHER_SOME];
const CLASS_ESCAPES_IU: Record<string, CharSet> = { ...CLASS_ESCAPES, w: WORD_IU, W: negate(WORD_IU) };

/** How a scan reads the pattern. */
interface Reading {
  /** The flags are known: `\u{...}` and `\p{...}` are what `u` makes them, or literal letters without it */
  exact: boolean;
  ignoreCase: boolean;
  dotAll: boolean;
  /** `u` or `v`: code points rather than code units, Unicode case folding */
  unicode: boolean;
  /** `v`: set operations and nested classes, which are not modelled (such a class matches anything) */
  sets: boolean;
}

const UNKNOWN: Reading = { exact: false, ignoreCase: false, dotAll: false, unicode: false, sets: false };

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

/**
 * The alternative being read. Its tail is the quantifiers live at this point. Those that went past a
 * required item they can match themselves (`\w+` past the `_` of `\w+_\w+`) are in `carried`: they
 * meet a later quantifier only where it can match one of those required characters (`passed`) too,
 * since the input that splits between the two is made of them.
 */
interface Sequence extends Item {
  carried: Reach;
  passed: CharSet;
}

interface Frame {
  start: number;
  zeroWidth: boolean;
  /** The alternatives already closed by `|`. */
  alt: Item | null;
  seq: Sequence;
}

const newSequence = (): Sequence => ({
  nullable: true,
  first: EMPTY,
  last: EMPTY,
  head: NOWHERE,
  tail: NOWHERE,
  carried: NOWHERE,
  passed: EMPTY,
});

/** The quantifiers live at the end of what the sequence has read so far. */
function live(seq: Sequence): Reach {
  if (!seq.carried.list) return seq.tail;
  return join(seq.tail, { set: intersect(seq.carried.set, seq.passed), list: seq.carried.list });
}

/** The two quantifiers found, as their text in the pattern. */
export interface QuantifierOverlap {
  first: string;
  second: string;
}

class Overlap extends Error {
  constructor(
    readonly earlier: Reach,
    readonly later: Reach,
  ) {
    super('overlap');
  }
}

function findQuantifier(
  list: Quantified | null,
  against: CharSet,
): { set: CharSet; start: number; end: number } | null {
  const stack: Quantified[] = list ? [list] : [];
  for (let node = stack.pop(); node; node = stack.pop()) {
    if ('left' in node) stack.push(node.right, node.left);
    else if (intersects(node.set, against)) return node;
  }
  return null;
}

/**
 * Finds two unbounded quantifiers (`+`, `*`, `{n,}`, lazy or not) that follow each other, with only
 * items that can match the empty string, or that the first quantifier can match itself, between them,
 * and that can match a common character. Returns null when there are none.
 */
export function findOverlappingQuantifiers(pattern: string, flags?: string): QuantifierOverlap | null {
  try {
    if (flags === undefined) {
      // The flags are not known: the pattern is read as it is written, then as `i` reads it (where it
      // has a letter for `i` to change)
      if (scan(pattern, UNKNOWN)) scan(pattern, { ...UNKNOWN, ignoreCase: true });
    } else {
      const unicode = flags.includes('u') || flags.includes('v');
      scan(pattern, {
        exact: true,
        ignoreCase: flags.includes('i'),
        dotAll: flags.includes('s'),
        unicode,
        sets: flags.includes('v'),
      });
    }
    return null;
  } catch (error) {
    if (!(error instanceof Overlap)) throw error;
    const a = findQuantifier(error.earlier.list, error.later.set);
    const b = a && findQuantifier(error.later.list, a.set);
    const text = (q: { start: number; end: number } | null) => {
      const s = q ? pattern.slice(q.start, q.end) : '?';
      return s.length > 40 ? `${s.slice(0, 37)}...` : s;
    };
    return { first: text(a), second: text(b) };
  }
}

function addItem(seq: Sequence, item: Item): void {
  const before = live(seq);
  if (intersects(before.set, item.head.set)) throw new Overlap(before, item.head);
  if (seq.nullable) {
    seq.head = join(seq.head, item.head);
    seq.first = union(seq.first, item.first);
  }
  if (item.nullable) {
    seq.tail = join(seq.tail, item.tail);
    seq.last = union(seq.last, item.last);
    return;
  }
  const reach = union(seq.tail.set, seq.carried.set);
  if (intersects(reach, item.first) && intersects(reach, item.last)) {
    // A required item that the live quantifiers can match themselves leaves them live
    seq.carried = join(seq.carried, seq.tail);
    seq.passed = union(seq.passed, intersect(reach, union(item.first, item.last)));
  } else {
    seq.carried = NOWHERE;
    seq.passed = EMPTY;
  }
  seq.tail = item.tail;
  seq.last = item.last;
  seq.nullable = false;
}

/** Ends the alternative being read; returns the group's alternatives so far, as one item. */
function closeAlternative(frame: Frame): Item {
  const { alt, seq } = frame;
  const tail = live(seq);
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

/** Throws Overlap where it finds one; returns whether a literal or a class had an ASCII letter. */
function scan(p: string, reading: Reading): boolean {
  const { exact, ignoreCase, dotAll, unicode, sets } = reading;
  const classEscapes = ignoreCase && unicode ? CLASS_ESCAPES_IU : CLASS_ESCAPES;
  const n = p.length;
  let letters = false;
  const frames: Frame[] = [{ start: 0, zeroWidth: false, alt: null, seq: newSequence() }];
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
    if (c in classEscapes) return classEscapes[c];
    if (c in CONTROL_ESCAPES) return CONTROL_ESCAPES[c];
    if (inClass && c === 'b') return 8;
    if ((c === 'p' || c === 'P') && (unicode || !exact)) {
      // A Unicode property: its characters are not known here
      const close = p[i] === '{' ? closing('}') : -1;
      if (close > 0) i = close + 1;
      return ANY;
    }
    if (c === 'c' && /[a-zA-Z]/.test(p[i] ?? '')) return p.charCodeAt(i++) & 31;
    const fixed = c === 'x' ? hex(i, 2) : c === 'u' ? hex(i, 4) : -1;
    if (fixed >= 0) {
      i += c === 'x' ? 2 : 4;
      return fixed;
    }
    if (c === 'u' && p[i] === '{' && (unicode || !exact)) {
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
    if (sets && setOperationClass()) return ANY;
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
    if (ignoreCase) foldCase(set, unicode);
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
      const m = /^\{(\d+)(,(\d*))?\}/.exec(p.slice(i, i + 32));
      if (!m) return null;
      i += m[0].length;
      min = Number(m[1]);
      max = m[2] === undefined ? min : m[3] === '' ? UNBOUNDED : Number(m[3]);
    } else return null;
    if (p[i] === '?') i++;
    return { min, max };
  };

  const finish = (item: Item, start: number): void => {
    const q = quantifier();
    if (q) {
      // A repeated part also follows itself: its tail meets its own head
      if (q.max >= 2 && intersects(item.tail.set, item.head.set)) throw new Overlap(item.tail, item.head);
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
    addItem(frames[frames.length - 1].seq, item);
  };

  const closeGroup = (): { item: Item; start: number } => {
    const frame = frames[frames.length - 1];
    frames.length--;
    const item = closeAlternative(frame);
    return { item: frame.zeroWidth ? ZERO_WIDTH : item, start: frame.start };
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
      frames.push({ start, zeroWidth, alt: null, seq: newSequence() });
    } else if (c === ')') {
      if (frames.length > 1) {
        const group = closeGroup();
        finish(group.item, group.start);
      }
    } else if (c === '|') {
      closeAlternative(frames[frames.length - 1]);
    } else if (c === '^' || c === '$') {
      addItem(frames[frames.length - 1].seq, ZERO_WIDTH);
    } else {
      let set: CharSet;
      let nullable = false;
      if (c === '.') set = dotAll ? ANY : DOT;
      else if (c === '[') set = bracketClass();
      else if (c === '\\' && (p[i] === 'b' || p[i] === 'B')) {
        i++;
        addItem(frames[frames.length - 1].seq, ZERO_WIDTH);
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
  while (frames.length > 1) addItem(frames[frames.length - 2].seq, closeGroup().item);
  return letters;
}
