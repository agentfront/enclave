import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { withoutTrailingSlashes } from '../openapi/http-utils';
import { OpenApiToolLoader } from '../openapi/openapi-tool-loader';

const SPEC = {
  openapi: '3.0.0',
  info: { title: 'test', version: '1' },
  paths: { '/item': { get: { operationId: 'item' } } },
};

describe('the base URL of a generated tool', () => {
  it.each([
    ['', '/item'],
    ['/', '/item'],
    ['/v1', '/v1/item'],
    ['/v1//', '/v1/item'],
    ['/a//b///', '/a//b/item'],
  ])('requests the path of the operation below %j', async (suffix, expected) => {
    const requested: Array<string | undefined> = [];
    const upstream = http.createServer((req, res) => {
      requested.push(req.url);
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    try {
      const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}${suffix}`;
      const loader = await OpenApiToolLoader.fromSpec(SPEC, { baseUrl });
      await loader.getTools()[0].handler({}, { signal: new AbortController().signal } as never);
    } finally {
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
    expect(requested).toEqual([expected]);
  });

  it('takes the slashes off the end only', () => {
    expect(withoutTrailingSlashes('')).toBe('');
    expect(withoutTrailingSlashes('///')).toBe('');
    expect(withoutTrailingSlashes('/a//b//')).toBe('/a//b');
  });
});
