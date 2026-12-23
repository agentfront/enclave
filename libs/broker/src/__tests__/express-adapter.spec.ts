/**
 * What `registerExpressRoutes` gives a route as its response.
 */
import { EventEmitter } from 'node:events';
import { registerExpressRoutes } from '../index';
import type { BrokerResponse } from '../index';

type Router = Parameters<typeof registerExpressRoutes>[0];
type Handler = Parameters<typeof registerExpressRoutes>[1];

/** The response a route gets when the framework calls it with `res`, on a connection of its own. */
function responseFor(res: object): { response: BrokerResponse; socket: { destroyed: boolean } } {
  let response: BrokerResponse | undefined;
  const route = {
    method: 'GET',
    path: '/',
    handler: async (_req: unknown, given: BrokerResponse) => void (response = given),
  };
  const socket = { destroyed: false };
  const get = (_path: string, call: (req: unknown, res: unknown) => void): void =>
    call({ method: 'GET', path: '/', params: {}, query: {}, headers: {}, socket }, res);

  registerExpressRoutes({ get } as unknown as Router, { getRoutes: () => [route] } as unknown as Handler);
  if (!response) throw new Error('the route was not called');
  return { response, socket };
}

describe('BrokerResponse.isOpen of the Express adapter', () => {
  it.each(['finish', 'close'])('should be true until the response reports %s', (event) => {
    const res = new EventEmitter();
    const { response } = responseFor(res);
    expect(response.isOpen?.()).toBe(true);

    res.emit(event);

    expect(response.isOpen?.()).toBe(false);
  });

  it('should be false once the connection is destroyed', () => {
    const { response, socket } = responseFor(new EventEmitter());
    expect(response.isOpen?.()).toBe(true);

    socket.destroyed = true;

    expect(response.isOpen?.()).toBe(false);
  });

  it('should be left out for a response that reports no events', () => {
    expect(responseFor({}).response.isOpen).toBeUndefined();
  });
});
