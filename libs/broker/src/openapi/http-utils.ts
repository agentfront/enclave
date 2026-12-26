/**
 * HTTP helpers of the OpenAPI integration
 *
 * What the broker reads from a specification host or an upstream is bounded in size, and the
 * headers the embedder configured for one origin are not sent to another.
 *
 * @packageDocumentation
 */

import { redactCredentials } from './credential-redaction';

/**
 * Redirects followed for one request.
 */
const MAX_REDIRECTS = 5;

const REDIRECT_STATUS = [301, 302, 303, 307, 308];

/**
 * A response body is larger than the limit it is read with.
 */
export class ResponseTooLargeError extends Error {
  readonly code = 'RESPONSE_TOO_LARGE';

  constructor(maxBytes: number) {
    super(`Response body exceeds the limit of ${maxBytes} bytes`);
    this.name = 'ResponseTooLargeError';
  }
}

/**
 * Whether two URLs have the same origin. A URL that cannot be parsed has no origin.
 */
export function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * `text` without the slashes at its end, read once from the end.
 */
export function withoutTrailingSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === '/') end--;
  return text.slice(0, end);
}

async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Already closed
  }
}

/**
 * Read a response body as text, up to `maxBytes`. Reading stops at the limit.
 *
 * @throws ResponseTooLargeError when the body is larger
 */
export async function readBodyText(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discard(response);
    throw new ResponseTooLargeError(maxBytes);
  }
  if (!response.body) {
    return '';
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ResponseTooLargeError(maxBytes);
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/** `JSON.parse` that fails with the error text `failure`. */
export function parseJson(text: string, failure: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(failure);
  }
}

/** The start of a response body, and whether the body ends where `text` does. */
export interface BodyStart {
  text: string;
  complete: boolean;
}

/**
 * Read the start of a response body as text: `length` chars, and the `ahead` chars after them as
 * far as they arrive within `aheadMs`. What was read is returned also when reading fails.
 */
export async function readBodyStart(
  response: Response,
  length: number,
  ahead: number,
  aheadMs: number,
): Promise<BodyStart> {
  if (!response.body) {
    return { text: '', complete: true };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const wanted = length + ahead;
  let text = '';
  let complete = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let late: Promise<undefined> | undefined;
  try {
    while (text.length < wanted) {
      if (text.length >= length) {
        late ??= new Promise((resolve) => {
          timer = setTimeout(() => resolve(undefined), aheadMs);
        });
      }
      const chunk = await (late ? Promise.race([reader.read(), late]) : reader.read());
      if (chunk === undefined) break;
      if (chunk.done) {
        text += decoder.decode();
        complete = true;
        break;
      }
      // A char takes up to three bytes
      const bytes = chunk.value.subarray(0, wanted * 3);
      text += decoder.decode(bytes, { stream: true });
      if (bytes.length < chunk.value.length) break;
    }
  } catch {
    // The text ends where reading did
  } finally {
    clearTimeout(timer);
  }
  if (!complete) reader.cancel().catch(() => undefined);
  return { text, complete };
}

/**
 * A request with the headers the embedder configured for its origin.
 */
export interface OriginBoundRequest {
  method: string;
  headers: Record<string, string>;
  /**
   * Headers that are no credential and follow a redirect to any origin, such as the validators of
   * a conditional request (`If-None-Match`, `If-Modified-Since`). Sent with every request.
   */
  portableHeaders?: Record<string, string>;
  /**
   * Send the configured headers again when a redirect comes back to the request's own origin
   * after another (`A → B → A`). Off by default: what B chooses on A is then sent with A's
   * headers.
   */
  restoreOnOrigin?: boolean;
  body?: BodyInit;
  signal?: AbortSignal;
  /** The credentials of the request (see `credentialsOf`): replaced in the error of a request that cannot be sent */
  credentials?: () => string[];
}

/**
 * `fetch` that keeps the request's headers on the origin they were configured for.
 *
 * Redirects are followed here, at most a few. A redirect within the origin of the request is
 * followed with the same headers. A redirect to another origin is followed without them (a
 * content type for a body that is sent again is kept), and they are not restored afterwards.
 */
export async function fetchOriginBound(url: string, request: OriginBoundRequest): Promise<Response> {
  const { origin, username, password } = new URL(url);
  if (username || password) {
    throw new Error('A URL with a user name or a password cannot be requested');
  }
  let current = url;
  let method = request.method;
  let body = request.body;
  const portable = request.portableHeaders ?? {};
  // The headers for the request's own origin, and what is sent at the next hop
  let own = { ...request.headers, ...portable };
  let headers = own;

  for (let hop = 0; ; hop++) {
    const response = await send(
      current,
      { method, headers, body, signal: request.signal, redirect: 'manual' },
      request.credentials,
    );
    const location = REDIRECT_STATUS.includes(response.status) ? response.headers.get('location') : null;
    if (!location) {
      return response;
    }

    await discard(response);
    if (hop >= MAX_REDIRECTS) {
      throw new Error(`Too many redirects (more than ${MAX_REDIRECTS})`);
    }

    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw new Error('Redirect to an invalid URL');
    }
    if ((next.protocol !== 'http:' && next.protocol !== 'https:') || next.username || next.password) {
      throw new Error('Redirect to an unsupported URL');
    }

    // The method and the body a redirect is followed with, as `fetch` itself does it
    if (
      (response.status === 303 && method !== 'GET' && method !== 'HEAD') ||
      ((response.status === 301 || response.status === 302) && method === 'POST')
    ) {
      method = 'GET';
      body = undefined;
      headers = withoutContentType(headers);
      own = withoutContentType(own);
    }

    if (next.origin !== origin) {
      headers = { ...(body === undefined ? {} : onlyContentType(headers)), ...portable };
    } else if (request.restoreOnOrigin) {
      headers = own;
    }

    current = next.href;
  }
}

async function send(url: string, init: RequestInit, credentials?: () => string[]): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (error) {
    if (!credentials) throw error;
    const message = error instanceof Error ? error.message : String(error);
    const redacted = redactCredentials(message, credentials());
    throw redacted === message ? error : new Error(redacted);
  }
}

function withoutContentType(headers: Record<string, string>): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== 'content-type') kept[name] = value;
  }
  return kept;
}

function onlyContentType(headers: Record<string, string>): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === 'content-type') kept[name] = value;
  }
  return kept;
}
