/**
 * Express Adapter for Session Handler
 *
 * Adapter to use SessionHandler with Express.js
 *
 * @packageDocumentation
 */

import type { SessionHandler } from './session-handler';
import type { BrokerRequest, BrokerResponse } from './types';

/**
 * Express-like Request type
 */
interface ExpressRequest {
  method: string;
  path: string;
  params: Record<string, string>;
  query: Record<string, string>;
  body: unknown;
  headers: Record<string, string | string[] | undefined>;
  socket?: { destroyed?: boolean };
  on?(event: string, handler: () => void): void;
}

/**
 * Express-like Response type
 */
interface ExpressResponse {
  status(code: number): ExpressResponse;
  json(data: unknown): void;
  setHeader(name: string, value: string): ExpressResponse;
  set(name: string, value: string): ExpressResponse;
  write(data: string): boolean;
  end(): void;
  flushHeaders?(): void;
  flush?(): void;
  writableLength?: number;
  writableFinished?: boolean;
  destroy?(): void;
  on?(event: string, handler: () => void): void;
}

/**
 * Express Router-like interface
 */
interface ExpressRouter {
  get(path: string, handler: (req: ExpressRequest, res: ExpressResponse) => void): void;
  post(path: string, handler: (req: ExpressRequest, res: ExpressResponse) => void): void;
  delete(path: string, handler: (req: ExpressRequest, res: ExpressResponse) => void): void;
  options(path: string, handler: (req: ExpressRequest, res: ExpressResponse) => void): void;
}

/**
 * Adapt Express request to BrokerRequest
 */
function adaptRequest(req: ExpressRequest, res?: ExpressResponse): BrokerRequest {
  // Create abort controller for client disconnect handling
  const abortController = new AbortController();

  // Listen for client disconnect: the response is closed before it was finished
  if (res?.on) {
    res.on('close', () => {
      if (!res.writableFinished) {
        abortController.abort();
      }
    });
  } else if (req.on && req.socket) {
    req.on('close', () => {
      if (req.socket?.destroyed) {
        abortController.abort();
      }
    });
  }

  return {
    method: req.method,
    path: req.path,
    params: req.params,
    query: req.query as Record<string, string>,
    body: req.body,
    headers: req.headers,
    signal: abortController.signal,
    raw: req,
  };
}

/**
 * Whether a response is still being sent, for a response that reports its events: `finish` when
 * all of it was handed to the connection, `close` when the connection has closed before. A
 * response that waits behind another one on its connection has no `close` event in every version
 * of Node.js, so the connection is asked as well.
 */
function openState(req: ExpressRequest, res: ExpressResponse): (() => boolean) | undefined {
  if (!res.on) return undefined;
  const { socket } = req;
  let isOver = false;
  const over = (): void => {
    isOver = true;
  };
  res.on('finish', over);
  res.on('close', over);
  return () => !isOver && !socket?.destroyed;
}

/**
 * Adapt Express response to BrokerResponse
 */
function adaptResponse(req: ExpressRequest, res: ExpressResponse): BrokerResponse {
  return {
    isOpen: openState(req, res),
    status(code: number) {
      res.status(code);
      return this;
    },
    json(data: unknown) {
      res.json(data);
    },
    setHeader(name: string, value: string) {
      res.setHeader(name, value);
      return this;
    },
    write(data: string) {
      return res.write(data);
    },
    end() {
      res.end();
    },
    bufferedBytes() {
      return res.writableLength ?? 0;
    },
    destroy() {
      if (res.destroy) {
        res.destroy();
      } else {
        res.end();
      }
    },
    flush() {
      if (res.flushHeaders) {
        res.flushHeaders();
      }
      if (res.flush) {
        res.flush();
      }
    },
  };
}

/**
 * Create an Express router from SessionHandler
 *
 * @deprecated The object this function returns registers no route: mounting it serves
 * nothing. Use `registerExpressRoutes(app, handler)`, which registers the handler's routes on
 * an Express application or router. The function is kept so that existing imports resolve.
 */
export function createExpressRouter(handler: SessionHandler): ExpressRouter {
  // We return a minimal router interface that can be used with Express
  // The actual router creation happens when the caller uses this with Express
  const routes: Array<{
    method: 'get' | 'post' | 'delete' | 'options';
    path: string;
    handler: (req: ExpressRequest, res: ExpressResponse) => void;
  }> = [];

  for (const route of handler.getRoutes()) {
    const method = route.method.toLowerCase() as 'get' | 'post' | 'delete' | 'options';
    routes.push({
      method,
      path: route.path,
      handler: (req: ExpressRequest, res: ExpressResponse) => {
        const brokerReq = adaptRequest(req, res);
        const brokerRes = adaptResponse(req, res);
        route.handler(brokerReq, brokerRes).catch((error) => {
          console.error('Route handler error:', error);
          if (!res.setHeader) return;
          res.status(500).json({
            code: 'INTERNAL_ERROR',
            message: 'Internal server error',
          });
        });
      },
    });
  }

  // Return a registrar function that takes an Express router
  return {
    get(path, routeHandler) {
      const route = routes.find((r) => r.method === 'get' && r.path === path);
      if (route) routeHandler = route.handler;
    },
    post(path, routeHandler) {
      const route = routes.find((r) => r.method === 'post' && r.path === path);
      if (route) routeHandler = route.handler;
    },
    delete(path, routeHandler) {
      const route = routes.find((r) => r.method === 'delete' && r.path === path);
      if (route) routeHandler = route.handler;
    },
    options(path, routeHandler) {
      const route = routes.find((r) => r.method === 'options' && r.path === path);
      if (route) routeHandler = route.handler;
    },
  };
}

/**
 * Register SessionHandler routes on an Express router
 *
 * @example
 * ```ts
 * import express from 'express';
 * import { createBroker, createSessionHandler, registerExpressRoutes } from '@enclave-vm/broker';
 *
 * const broker = createBroker();
 * const handler = createSessionHandler({ broker });
 *
 * const app = express();
 * app.use(express.json());
 * registerExpressRoutes(app, handler);
 *
 * app.listen(3000);
 * ```
 */
export function registerExpressRoutes(router: ExpressRouter, handler: SessionHandler): void {
  for (const route of handler.getRoutes()) {
    const method = route.method.toLowerCase() as 'get' | 'post' | 'delete' | 'options';
    const expressHandler = (req: ExpressRequest, res: ExpressResponse) => {
      const brokerReq = adaptRequest(req, res);
      const brokerRes = adaptResponse(req, res);
      route.handler(brokerReq, brokerRes).catch((error) => {
        console.error('Route handler error:', error);
        try {
          res.status(500).json({
            code: 'INTERNAL_ERROR',
            message: 'Internal server error',
          });
        } catch {
          // Response may already be sent
        }
      });
    };

    router[method](route.path, expressHandler);
  }
}
