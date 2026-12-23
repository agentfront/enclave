/**
 * Replaces the configured header values in the error text of a generated tool.
 *
 * @packageDocumentation
 */

import { REDACTED_SECRET } from '../tool-registry';

/**
 * The shortest text that is replaced. A shorter one is no credential, and replacing every `2` of
 * an answer because of an `X-Version: 2` would leave nothing to read.
 */
const MIN_CREDENTIAL_LENGTH = 4;

/** Headers whose value has parts that are credentials of their own: `Token token="..."`, `sid=...; theme=dark`. */
const HEADERS_WITH_PARTS = new Set(['authorization', 'proxy-authorization', 'cookie']);

/** Headers that describe the request. Their values are words an answer needs, such as `application/json`. */
const DESCRIPTIVE_HEADERS = new Set(['accept', 'accept-language', 'content-type', 'user-agent']);

/** Values of a switch (`X-Debug: true`) */
const SWITCH_VALUES = new Set(['true', 'false']);

/** The names HTML has for the characters a page has to escape */
const HTML_NAMES: Readonly<Record<string, string>> = { '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot', "'": 'apos' };

/** `&#x2F;` or `&#47;` */
const HTML_NUMBER = /&#(?:x([\da-f]{1,6})|(\d{1,7}));/iy;

/** The start of one that the end of a text cuts off */
const CUT_HTML_NUMBER = /&(?:#(?:x[\da-f]{0,6}|\d{0,7})?)?$/iy;

/** The most chars one char of a credential is written with, as in `&#x00002f;`. */
const MAX_WRITTEN_CHAR_LENGTH = 10;

/** The chars an escape can begin with, or that can stand for another char */
const ESCAPES = new Set(['%', '+', '\\', '&', '\ufffd']);

/** The answer of {@link writtenLength} when the text ends before it can be told. */
const CUT_OFF = -1;

/** How often a char of a credential is looked for in one text, at most. An ordinary answer needs a fraction of it. */
const MAX_READINGS = 2 ** 18;

/**
 * The texts the credentials of a request can be recognised by, the longest first: the value of
 * each header, what follows its scheme (`Bearer`, `Token`), and what `Basic` encodes, as a pair,
 * its user name and its password.
 *
 * @param headers - The configured headers. The ones that describe the request and switches are left out
 * @param authHeaders - The headers that carry `auth`: each of them is a credential, whatever its name
 */
export function credentialsOf(headers: Record<string, string>, authHeaders: Record<string, string> = {}): string[] {
  const credentials = new Set<string>();
  for (const [name, header] of Object.entries(headers)) {
    if (DESCRIPTIVE_HEADERS.has(name.toLowerCase())) continue;
    if (SWITCH_VALUES.has(String(header).trim().toLowerCase())) continue;
    addCredentials(credentials, name, header);
  }
  for (const [name, header] of Object.entries(authHeaders)) addCredentials(credentials, name, header);
  return [...credentials]
    .filter((credential) => credential.length >= MIN_CREDENTIAL_LENGTH)
    .sort((a, b) => b.length - a.length);
}

function addCredentials(credentials: Set<string>, name: string, header: string): void {
  const value = String(header).trim();
  credentials.add(value);

  const [, scheme, rest] = /^([a-z][\w-]*)\s+(.+)$/is.exec(value) ?? [];
  if (scheme !== undefined && rest !== undefined) {
    credentials.add(rest);
    if (scheme.toLowerCase() === 'basic') {
      const decoded = Buffer.from(rest, 'base64').toString('utf8');
      const [userName] = decoded.split(':', 1);
      credentials.add(decoded);
      credentials.add(userName);
      credentials.add(decoded.slice(decoded.indexOf(':') + 1));
    }
  }

  if (HEADERS_WITH_PARTS.has(name.toLowerCase())) {
    for (const part of value.split(/[\s,;]+/)) {
      const assigned = part.slice(part.indexOf('=') + 1);
      if (assigned !== part) credentials.add(assigned.replace(/^"|"$/g, ''));
    }
  }
}

/** How many chars after a position must be known to recognise each of `credentials` that starts there. */
export function longestWriting(credentials: string[]): number {
  return (credentials[0]?.length ?? 0) * MAX_WRITTEN_CHAR_LENGTH;
}

/**
 * The first `limit` chars of `text` with every credential in them replaced, in whole also when it
 * goes on after the limit. The text ends where {@link MAX_READINGS} are used up.
 *
 * @param credentials - as {@link credentialsOf} returns them
 * @param complete - false when `text` is the start of a longer one: an end that may be the start of
 *   a credential is then left out
 */
export function redactCredentials(
  text: string,
  credentials: string[],
  { limit = text.length, complete = true }: { limit?: number; complete?: boolean } = {},
): string {
  const written = credentials.map((credential) => Array.from(credential, writingsOf));
  const end = Math.min(limit, text.length);
  const readings = { left: MAX_READINGS };
  let redacted = '';
  let i = 0;
  scan: while (i < end) {
    for (const credential of written) {
      const length = writtenLength(text, i, credential, readings);
      if (readings.left < 0) return redacted;
      if (length === CUT_OFF) {
        if (complete) continue;
        return redacted;
      }
      if (length > 0) {
        redacted += REDACTED_SECRET;
        i += length;
        continue scan;
      }
    }
    redacted += text[i];
    i++;
  }
  return redacted;
}

/** The ways a char of a credential is written in an answer. */
interface Writings {
  char: string;
  /** Texts in which an upper case letter is not a lower case one */
  exact: string[];
  /** Escapes, in lower case */
  escapes: string[];
}

function writingsOf(char: string): Writings {
  const percent = (encoding: 'utf8' | 'latin1'): string =>
    Array.from(Buffer.from(char, encoding), (byte) => `%${hex(byte, 2)}`).join('');
  // As it is; in JSON, which writes `\"`, `\\` and `\t`, and may write `\/`
  const exact = [char, `\\${char}`, JSON.stringify(char).slice(1, -1)];
  // A space in the query of a URL
  if (char === ' ') exact.push('+');
  // A single byte that was read as UTF-8
  if (char > '\x7f') exact.push('\ufffd');
  // In JSON by its number; in a URL, as UTF-8 or as the single byte a header is sent with
  const escapes = [
    Array.from({ length: char.length }, (_, unit) => `\\u${hex(char.charCodeAt(unit), 4)}`).join(''),
    percent('utf8'),
  ];
  if (char <= '\xff') escapes.push(percent('latin1'));
  if (HTML_NAMES[char] !== undefined) escapes.push(`&${HTML_NAMES[char]};`);
  return { char, exact, escapes };
}

/**
 * The number of chars `text` writes `credential` with at `start`: 0 when it does not stand there,
 * {@link CUT_OFF} when the text ends before the credential does. It takes from `readings` what it needs.
 */
function writtenLength(text: string, start: number, credential: Writings[], readings: { left: number }): number {
  if (!ESCAPES.has(text[start]) && !text.startsWith(credential[0].char, start)) return 0;
  // A `%` can be itself and the start of an escape: both are followed
  let places = [start];
  let isCut = false;
  for (const writings of credential) {
    readings.left -= places.length;
    if (readings.left < 0) return CUT_OFF;
    const next = new Set<number>();
    for (const at of places) isCut = addPlacesAfter(next, text, at, writings) || isCut;
    if (next.size === 0) return isCut ? CUT_OFF : 0;
    places = [...next];
  }
  return Math.max(...places) - start;
}

/**
 * Add the places after a char of a credential that stands at `at`, for each way to read it there.
 *
 * @returns Whether `text` can end in the middle of the char
 */
function addPlacesAfter(places: Set<number>, text: string, at: number, writings: Writings): boolean {
  const { char, exact, escapes } = writings;
  const first = text[at];
  if (first === undefined) return true;
  if (!ESCAPES.has(first)) {
    if (text.startsWith(char, at)) places.add(at + char.length);
    return false;
  }

  let isCut = false;
  const read = (forms: string[], source: string): void => {
    for (const form of forms) {
      if (source.startsWith(form)) places.add(at + form.length);
      else if (form.startsWith(source)) isCut = true;
    }
  };
  const ahead = text.slice(at, at + MAX_WRITTEN_CHAR_LENGTH * char.length);
  read(exact, ahead);
  read(escapes, ahead.toLowerCase());

  HTML_NUMBER.lastIndex = at;
  const [number, hexCode, decimalCode] = HTML_NUMBER.exec(text) ?? [];
  if (number !== undefined) {
    const code = hexCode === undefined ? Number(decimalCode) : parseInt(hexCode, 16);
    if (code === char.codePointAt(0)) places.add(at + number.length);
  }
  CUT_HTML_NUMBER.lastIndex = at;
  return isCut || CUT_HTML_NUMBER.test(text);
}

function hex(value: number, digits: number): string {
  return value.toString(16).padStart(digits, '0');
}
