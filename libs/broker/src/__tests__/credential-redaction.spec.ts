/**
 * How the configured header values are recognised in a text.
 */
import { credentialsOf, redactCredentials } from '../openapi/credential-redaction';

describe('credentialsOf', () => {
  it('should list the longest value first', () => {
    expect(credentialsOf({ 'X-Tenant': 'acme', 'X-Pinned': 'acme-region-99', 'X-Zone': 'zone-1' })).toEqual([
      'acme-region-99',
      'zone-1',
      'acme',
    ]);
  });

  it('should leave out headers that describe the request, and switches', () => {
    const headers = {
      accept: 'application/json',
      'Accept-Language': 'en-GB',
      'Content-Type': 'text/plain',
      'User-Agent': 'agent/1.0',
      'X-Debug': 'true',
      'X-Trace': 'False',
    };

    expect(credentialsOf(headers)).toEqual([]);
  });

  it('should list what `auth` sends under any name', () => {
    expect(credentialsOf({}, { 'User-Agent': 'agent/1.0' })).toEqual(['agent/1.0']);
  });

  it('should list what `Basic` encodes, the pair and both of its parts', () => {
    const pair = Buffer.from('reader:pass-word').toString('base64');

    expect(credentialsOf({ Authorization: `Basic ${pair}` })).toEqual([
      `Basic ${pair}`,
      pair,
      'reader:pass-word',
      'pass-word',
      'reader',
    ]);
  });
});

describe('redactCredentials', () => {
  it('should replace the whole of a value that begins with another one', () => {
    const credentials = credentialsOf({ 'X-Tenant': 'acme', 'X-Pinned': 'acme-region-99' });

    expect(redactCredentials('acme-region-99, acme', credentials)).toBe('[REDACTED], [REDACTED]');
  });

  it.each([
    ['&', '&amp;'],
    ['<', '&lt;'],
    ['>', '&GT;'],
    ['"', '&quot;'],
    ["'", '&apos;'],
    ["'", '&#39;'],
    [' ', '+'],
    [' ', '%20'],
    ['\u00e9', '%C3%A9'],
    ['\u00e9', '%e9'],
    ['\u00e9', '\\u00e9'],
    ['\u00e9', '&#233;'],
    ['\u20ac', '%E2%82%AC'],
    ['\\', '\\\\'],
  ])('should recognise %s written as %s', (char, written) => {
    expect(redactCredentials(`<b>left${written}right</b>`, [`left${char}right`])).toBe('<b>[REDACTED]</b>');
    expect(redactCredentials(`<b>left${char}right</b>`, [`left${char}right`])).toBe('<b>[REDACTED]</b>');
  });

  it.each([
    ['a value', 'pinned&value'],
    ['the start of a value', 'pinned&val'],
    ['the start of an escape', 'pinned&am'],
    ['the first character', 'p'],
  ])('should leave out %s at the end of a text that goes on', (_what, end) => {
    const credentials = ['pinned&value and more', 'pinned&value'];

    expect(redactCredentials(`unit ${end}`, credentials, { complete: false })).toBe('unit ');
    expect(redactCredentials(`unit ${end} is unknown`, credentials, { complete: false })).toMatch(/ is unknown$/);
  });

  it.each(['left%25right', 'left\\\\right', 'left&amp;right', 'left\\u0026right'])(
    'should recognise %s as it is and in the ways it is written',
    (value) => {
      const url = encodeURIComponent(value);
      const json = JSON.stringify(value).slice(1, -1);
      const html = value.replace(/&/g, '&amp;');

      for (const written of [value, url, json, html]) {
        expect(redactCredentials(`<b>${written}</b>`, [value])).toBe('<b>[REDACTED]</b>');
        for (let end = 1; end < written.length; end++) {
          expect(redactCredentials(`<b>${written.slice(0, end)}`, [value], { complete: false })).toBe('<b>');
        }
      }
    },
  );

  it.each([
    ['left&', '&amp;'],
    ['left%', '%25'],
    ['left\\', '\\\\'],
  ])('should replace the whole of %s, which ends with the first character of %s', (value, written) => {
    for (const text of [value, `left${written}`]) {
      expect(redactCredentials(text, [value])).toBe('[REDACTED]');
      expect(redactCredentials(`unit ${text} is unknown`, [value])).toBe('unit [REDACTED] is unknown');
    }
  });

  it('should leave out an end that is the start of a value or of an escape', () => {
    expect(redactCredentials('unit 100%2', ['100%sure'], { complete: false })).toBe('unit ');
    expect(redactCredentials('unit 100%2 left', ['100%sure'], { complete: false })).toBe('unit 100%2 left');
  });

  it('should keep the end of a text that is complete', () => {
    expect(redactCredentials('unit pinned&val', ['pinned&value'])).toBe('unit pinned&val');
  });
});
