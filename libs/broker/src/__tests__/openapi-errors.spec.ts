/**
 * What the error of a generated tool says about a failed call.
 */
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { OpenApiToolLoader } from '../openapi/openapi-tool-loader';

const SPEC = {
  openapi: '3.0.0',
  info: { title: 'test', version: '1' },
  paths: { '/item': { get: { operationId: 'item' } } },
};
const LIMIT = 4096;

describe('the error of a generated tool', () => {
  let upstream: http.Server;
  let baseUrl: string;
  let answer: { status?: number; type?: string; body: string; open?: boolean };

  beforeAll(async () => {
    upstream = http.createServer((_req, res) => {
      res.writeHead(answer.status ?? 422, 'Unprocessable', { 'content-type': answer.type ?? 'text/plain' });
      if (answer.open) res.write(answer.body);
      else res.end(answer.body);
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  const failure = async (reply: typeof answer, headers?: Record<string, string>): Promise<string> => {
    answer = reply;
    const loader = await OpenApiToolLoader.fromSpec(SPEC, { baseUrl, headers });
    const handler = loader.getTools()[0].handler;
    return Promise.resolve(handler({}, { signal: new AbortController().signal } as never)).then(
      () => 'no error',
      (error: Error) => error.message,
    );
  };

  it('should carry the status and the body of the answer', async () => {
    expect(await failure({ body: 'name is required' })).toBe('HTTP 422 Unprocessable: name is required');
    expect(await failure({ type: 'application/json', body: '{ "field": "name" }' })).toBe(
      'HTTP 422 Unprocessable: {"field":"name"}',
    );
  });

  it('should carry the first 4096 characters of a longer body', async () => {
    const message = await failure({ body: 'x'.repeat(100_000) });

    expect(message).toBe(`HTTP 422 Unprocessable: ${'x'.repeat(LIMIT)}`);
  });

  it('should carry the start of a body that does not end', async () => {
    const started = Date.now();
    const message = await failure({ body: 'x'.repeat(LIMIT + 10), open: true });

    expect(message).toBe(`HTTP 422 Unprocessable: ${'x'.repeat(LIMIT)}`);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('should say that a successful answer is not the JSON it is declared as', async () => {
    const message = await failure({ status: 200, type: 'application/json', body: '' });

    expect(message).toBe('HTTP 200: the answer is not valid JSON');
  });

  it('should leave the values of a header that are shorter than four characters', async () => {
    expect(await failure({ body: 'item 2 is missing' }, { 'X-Version': '2' })).toBe(
      'HTTP 422 Unprocessable: item 2 is missing',
    );
  });
});
