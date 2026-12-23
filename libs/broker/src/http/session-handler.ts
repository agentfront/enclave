/**
 * Session HTTP Handler
 *
 * Framework-agnostic HTTP handler for session API endpoints.
 *
 * @packageDocumentation
 */

import type { CreateSessionConfig, EventFilterConfig, SessionId, SessionLimits, StreamEvent } from '@enclave-vm/types';
import { DEFAULT_SESSION_LIMITS } from '@enclave-vm/types';
import type { Broker } from '../broker';
import type { BrokerSession } from '../broker-session';
import type { SessionInfo } from '../session-manager';
import type { BrokerRequest, BrokerResponse, SessionInfoResponse, ListSessionsResponse, ErrorResponse } from './types';
import { EventFilter, createEventFilter } from '../event-filter';
import { BrokerError, BrokerErrorCode } from '../errors';
import { parseCreateSessionRequest, parseFilterParameter, REQUEST_FILTER_LIMITS } from './request-validation';

/**
 * The shortest and the longest heartbeat interval a request can get. A broker configured with
 * a shorter interval keeps its own as the lower bound.
 */
/**
 * The request headers every answer allows a cross-origin page to send: what the client sends by
 * itself, `Authorization` for a credential, and `X-Session-Instance-ID` to make cancellation
 * conditional on the creation that sent it.
 */
const CORS_REQUEST_HEADERS = ['Content-Type', 'Accept', 'Last-Event-ID', 'Authorization', 'X-Session-Instance-ID'];

/** A bounded value that can safely travel in one HTTP header. */
const SESSION_INSTANCE_ID = /^[A-Za-z0-9._:~-]{1,128}$/;

/** A header name as HTTP writes one (RFC 9110 token): nothing that could end the header line. */
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** The value of `Access-Control-Allow-Headers`: the fixed names and the configured ones, once each. */
function corsRequestHeaders(configured: unknown): string {
  if (configured !== undefined && !Array.isArray(configured)) {
    throw new TypeError('SessionHandler: "allowedHeaders" must be an array of header names');
  }
  const names = [...CORS_REQUEST_HEADERS];
  for (const name of (configured ?? []) as unknown[]) {
    if (typeof name !== 'string' || !HEADER_NAME.test(name)) {
      throw new TypeError('SessionHandler: "allowedHeaders" must be an array of header names');
    }
    if (!names.some((known) => known.toLowerCase() === name.toLowerCase())) {
      names.push(name);
    }
  }
  return names.join(', ');
}

const MIN_REQUEST_HEARTBEAT_MS = 1000;
const MAX_REQUEST_HEARTBEAT_MS = 300_000;

/**
 * Session handler configuration
 */
export interface SessionHandlerConfig {
  /**
   * Broker instance
   */
  broker: Broker;

  /**
   * Enable CORS headers
   * @default true
   */
  cors?: boolean;

  /**
   * Allowed origins for CORS
   * @default ['*']
   */
  allowedOrigins?: string[];

  /**
   * Request headers a cross-origin page may send, in addition to the ones the routes always
   * allow: `Content-Type`, `Accept`, `Last-Event-ID` and `Authorization`. Name here what your
   * clients send besides (an API-key header, a tenant header); a browser refuses to send a
   * header the preflight answer does not list. Each entry is a header name.
   * @default []
   */
  allowedHeaders?: string[];

  /**
   * Tells the routes who the caller of a request is.
   *
   * With this hook every session belongs to the caller that created it: the list holds the
   * caller's own sessions, and reading, replaying and ending a session is answered only for its
   * owner (another caller gets the answer of an id that does not exist). A request for which the
   * hook returns no identity, or throws, is answered with 401.
   *
   * The hook receives the adapted request; `request.raw` is the request object of the HTTP
   * framework, where an authentication middleware usually leaves its result. Return a stable,
   * non-empty string per caller (a user id, a tenant id, an API key id).
   *
   * Without this hook the routes do not tell callers apart: whoever can reach them can list,
   * read, replay and end every session. Mount them only where every caller is trusted alike.
   */
  identify?: CallerIdentifier;

  /**
   * Serve `GET /sessions` (the list of sessions).
   * @default true
   */
  sessionList?: boolean;

  /**
   * Maximum number of streams one session has open at a time: the stream of the request that
   * created it and the streams of `GET /sessions/:sessionId/stream`. A stream is open until its
   * reply was sent or its connection has closed, also when the session has finished. A further
   * stream is answered with 429.
   * @default 8
   */
  maxStreamsPerSession?: number;

  /**
   * How far a reader may fall behind, in bytes written to it and not yet taken, before its
   * stream is dropped. Dropping the stream of the request that created a session ends the
   * session. Needs a response that reports `bufferedBytes()` (the Express adapter does).
   * @default 8388608 (8MB)
   */
  maxBufferedBytes?: number;
}

/**
 * Returns the identity of the caller of a request, or nothing when there is none.
 */
export type CallerIdentifier = (
  request: BrokerRequest,
) => string | null | undefined | Promise<string | null | undefined>;

/**
 * The longest caller identity the routes accept from the hook.
 */
const MAX_CALLER_LENGTH = 1024;

/**
 * Route handler function type
 */
export type RouteHandler = (req: BrokerRequest, res: BrokerResponse) => Promise<void>;

/**
 * Session HTTP Handler
 *
 * Provides HTTP endpoints for session management and streaming.
 */
export class SessionHandler {
  private readonly broker: Broker;
  private readonly cors: boolean;
  private readonly allowedOrigins: string[];
  private readonly allowedRequestHeaders: string;
  private readonly identify?: CallerIdentifier;
  private readonly sessionList: boolean;
  private readonly maxStreamsPerSession: number;
  private readonly maxBufferedBytes: number;
  /** The streams of each session, each as the question whether it is still open */
  private readonly streams = new WeakMap<BrokerSession, Set<() => boolean>>();

  constructor(config: SessionHandlerConfig) {
    this.broker = config.broker;
    this.cors = config.cors ?? true;
    this.allowedOrigins = config.allowedOrigins ?? ['*'];
    this.allowedRequestHeaders = corsRequestHeaders(config.allowedHeaders);
    if (config.identify !== undefined && typeof config.identify !== 'function') {
      throw new TypeError('SessionHandler: "identify" must be a function');
    }
    this.identify = config.identify;
    this.sessionList = config.sessionList ?? true;
    this.maxStreamsPerSession = positiveNumber(config.maxStreamsPerSession, 'maxStreamsPerSession', 8);
    this.maxBufferedBytes = positiveNumber(config.maxBufferedBytes, 'maxBufferedBytes', 8 * 1024 * 1024);
    warnUnknownKeys('SessionHandler', config, [
      'broker',
      'cors',
      'allowedOrigins',
      'allowedHeaders',
      'identify',
      'sessionList',
      'maxStreamsPerSession',
      'maxBufferedBytes',
    ]);
  }

  /**
   * Get route definitions for registration with HTTP frameworks
   */
  getRoutes(): Array<{
    method: 'GET' | 'POST' | 'DELETE' | 'OPTIONS';
    path: string;
    handler: RouteHandler;
  }> {
    return [
      { method: 'GET', path: '/sessions', handler: this.listSessions.bind(this) },
      { method: 'POST', path: '/sessions', handler: this.createSession.bind(this) },
      { method: 'GET', path: '/sessions/:sessionId', handler: this.getSession.bind(this) },
      { method: 'GET', path: '/sessions/:sessionId/stream', handler: this.streamSession.bind(this) },
      { method: 'DELETE', path: '/sessions/:sessionId', handler: this.terminateSession.bind(this) },
      { method: 'POST', path: '/sessions/:sessionId/cancel', handler: this.terminateSession.bind(this) },
      { method: 'OPTIONS', path: '/sessions', handler: this.handleCors.bind(this) },
      { method: 'OPTIONS', path: '/sessions/:sessionId', handler: this.handleCors.bind(this) },
      { method: 'OPTIONS', path: '/sessions/:sessionId/stream', handler: this.handleCors.bind(this) },
      { method: 'OPTIONS', path: '/sessions/:sessionId/cancel', handler: this.handleCors.bind(this) },
    ];
  }

  /**
   * Add CORS headers to response
   */
  private addCorsHeaders(req: BrokerRequest, res: BrokerResponse): void {
    if (!this.cors) return;

    const origin = req.headers['origin'] as string | undefined;

    if (this.allowedOrigins.includes('*')) {
      res.setHeader('Access-Control-Allow-Origin', '*');
    } else if (origin && this.allowedOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    } else {
      // Origin not allowed - don't set CORS headers
      return;
    }

    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', this.allowedRequestHeaders);
    res.setHeader('Access-Control-Max-Age', '86400');
  }

  /**
   * Handle CORS preflight requests
   */
  async handleCors(req: BrokerRequest, res: BrokerResponse): Promise<void> {
    this.addCorsHeaders(req, res);
    res.status(204).end();
  }

  /**
   * Who the caller of a request is.
   *
   * Without an `identify` hook there is no caller identity and every request passes. With one,
   * a request without an identity is answered with 401 here and `undefined` is returned.
   */
  private async callerOf(req: BrokerRequest, res: BrokerResponse): Promise<{ caller: string | undefined } | undefined> {
    if (!this.identify) {
      return { caller: undefined };
    }

    let caller: unknown;
    try {
      caller = await this.identify(req);
    } catch {
      caller = undefined;
    }

    if (typeof caller !== 'string' || caller.length === 0 || caller.length > MAX_CALLER_LENGTH) {
      this.sendError(res, 401, 'UNAUTHORIZED', 'The caller of this request could not be identified');
      return undefined;
    }
    return { caller };
  }

  /**
   * Whether a caller may reach a session: always without an `identify` hook, otherwise only the
   * caller that owns it. A session without an owner belongs to no caller.
   */
  private mayReach(session: { owner?: string }, caller: string | undefined): boolean {
    if (!this.identify) return true;
    return caller !== undefined && session.owner === caller;
  }

  /**
   * The session a request names, if it exists and its caller may reach it. Otherwise the answer
   * has been sent (401, 400 or 404) and `undefined` is returned. A session of another caller is
   * answered exactly like an id that does not exist.
   */
  private async sessionOf(req: BrokerRequest, res: BrokerResponse): Promise<BrokerSession | undefined> {
    const identity = await this.callerOf(req, res);
    if (!identity) return undefined;

    const sessionId = req.params['sessionId'] as SessionId | undefined;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      this.sendError(res, 400, 'INVALID_REQUEST', 'Missing sessionId');
      return undefined;
    }

    const session = this.broker.getSession(sessionId);
    if (!session || !this.mayReach(session, identity.caller)) {
      this.sendError(res, 404, 'NOT_FOUND', 'Session not found');
      return undefined;
    }
    return session;
  }

  /** Optional identifier for one creation, sent again on a conditional stop. */
  private instanceIdOf(req: BrokerRequest, res: BrokerResponse): { value?: string } | undefined {
    const values = Object.entries(req.headers).filter(([name]) => name.toLowerCase() === 'x-session-instance-id');
    const value = values[0]?.[1];
    if (values.length === 0) return {};
    if (values.length !== 1 || typeof value !== 'string' || !SESSION_INSTANCE_ID.test(value)) {
      this.sendError(res, 400, 'INVALID_REQUEST', 'Invalid X-Session-Instance-ID header');
      return undefined;
    }
    return { value };
  }

  /**
   * List sessions: all of them, or the caller's own when callers are identified
   *
   * GET /sessions
   */
  async listSessions(req: BrokerRequest, res: BrokerResponse): Promise<void> {
    this.addCorsHeaders(req, res);

    if (!this.sessionList) {
      this.sendError(res, 404, 'NOT_FOUND', 'Not found');
      return;
    }

    const identity = await this.callerOf(req, res);
    if (!identity) return;

    try {
      const sessions = this.broker.listSessions().filter((info) => this.mayReach(info, identity.caller));
      const response: ListSessionsResponse = {
        sessions: sessions.map((info) => this.sessionInfoToResponse(info)),
        total: sessions.length,
      };

      res.status(200).json(response);
    } catch {
      this.sendError(res, 500, 'INTERNAL_ERROR', 'Failed to list sessions');
    }
  }

  /**
   * Create a new session and start execution
   *
   * POST /sessions
   * Body: { code: string, sessionId?: string, config?: {...} }
   *
   * Returns NDJSON stream of events
   */
  async createSession(req: BrokerRequest, res: BrokerResponse): Promise<void> {
    this.addCorsHeaders(req, res);

    const identity = await this.callerOf(req, res);
    if (!identity) return;

    const instanceId = this.instanceIdOf(req, res);
    if (!instanceId) return;

    // Validate the request body as a whole before any part of it is used
    const parsed = parseCreateSessionRequest(req.body);
    if (!parsed.ok) {
      this.sendError(res, 400, parsed.code, parsed.message);
      return;
    }
    const { code, sessionId, config, filter } = parsed.value;

    // Check if broker is disposed
    if (this.broker.isDisposed) {
      this.sendError(res, 503, 'SERVICE_UNAVAILABLE', 'Broker is disposed');
      return;
    }

    let session: BrokerSession;
    let eventFilter: EventFilter | undefined;
    try {
      // What the request asks for, bounded by the broker's own limits
      const limits = this.boundLimits(config);

      // Create event filter if configured
      if (filter) {
        eventFilter = this.requestFilter(filter);
      }

      // Create session (an id that is in use is refused by the session manager)
      session = this.broker.createSession({ sessionId, limits, owner: identity.caller, instanceId: instanceId.value });
    } catch (error) {
      this.sendCreateFailure(res, error);
      return;
    }

    // The creator's stream is the first stream of the session
    const release = this.acquireStream(session, res);

    // Handle client disconnect - use flag to prevent double cleanup
    let unsubscribe: () => void = () => undefined;
    let cleanedUp = false;
    let dropped = false;
    const cleanup = (reason = 'Client disconnected') => {
      if (cleanedUp) return;
      cleanedUp = true;
      unsubscribe();
      release?.();
      if (!session.isTerminal()) {
        session.cancel(reason).catch(() => {
          // Ignore cancellation errors
        });
      }
    };

    try {
      // Set up streaming response
      res.setHeader('Content-Type', 'application/x-ndjson');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Session-ID', session.sessionId);

      // Subscribe to events and stream (with filtering)
      unsubscribe = session.onEvent((event: StreamEvent) => {
        if (dropped) return;
        // Apply filter if configured
        if (eventFilter && !eventFilter.shouldSend(event)) {
          return; // Skip filtered events
        }
        if (!this.writeEvent(res, event)) {
          // The creator does not take its stream: the session ends with it
          dropped = true;
          cleanup('Client is not reading its stream');
          this.dropReader(res);
        }
      });

      if (req.signal) {
        req.signal.addEventListener('abort', () => cleanup(), { once: true });
        // The caller may be gone already
        if (req.signal.aborted) cleanup();
      }
    } catch {
      // The stream could not be set up: the session does not stay registered without one
      cleanup();
      await this.broker.terminateSession(session.sessionId, undefined, session).catch(() => false);
      this.sendError(res, 500, 'SESSION_CREATE_ERROR', 'Failed to create session');
      return;
    }

    // Start execution
    try {
      await session.execute(code);
    } catch {
      // Error already emitted through events
    } finally {
      cleanup();
      if (!dropped) {
        res.end();
      }
    }
  }

  /**
   * Answer a failed session creation with a code and a fixed text.
   */
  private sendCreateFailure(res: BrokerResponse, error: unknown): void {
    const code = error instanceof BrokerError ? error.code : undefined;
    switch (code) {
      case BrokerErrorCode.SessionExists:
        this.sendError(res, 409, 'SESSION_EXISTS', 'A session with this id already exists');
        return;
      case BrokerErrorCode.InvalidSessionId:
        this.sendError(res, 400, 'INVALID_REQUEST', 'Invalid "sessionId" field');
        return;
      case BrokerErrorCode.MaxSessionsReached:
        this.sendError(res, 503, 'MAX_SESSIONS_REACHED', 'The broker has reached its session limit');
        return;
      default:
        this.sendError(res, 500, 'SESSION_CREATE_ERROR', 'Failed to create session');
    }
  }

  /**
   * Get session information
   *
   * GET /sessions/:sessionId
   */
  async getSession(req: BrokerRequest, res: BrokerResponse): Promise<void> {
    this.addCorsHeaders(req, res);

    const session = await this.sessionOf(req, res);
    if (!session) return;

    res.status(200).json(this.sessionToInfo(session));
  }

  /**
   * Stream session events (for reconnection)
   *
   * GET /sessions/:sessionId/stream?fromSeq=N&filter=JSON
   */
  async streamSession(req: BrokerRequest, res: BrokerResponse): Promise<void> {
    this.addCorsHeaders(req, res);

    const session = await this.sessionOf(req, res);
    if (!session) return;

    // Parse stream options - validate fromSeq to handle NaN
    const rawFromSeq: unknown = req.query['fromSeq'];
    const parsedFromSeq = typeof rawFromSeq === 'string' ? parseInt(rawFromSeq, 10) : 0;
    const fromSeq = Number.isSafeInteger(parsedFromSeq) && parsedFromSeq >= 0 ? parsedFromSeq : 0;

    // Parse filter config if provided (JSON-encoded query parameter)
    let eventFilter: EventFilter | undefined;
    const rawFilter: unknown = req.query['filter'];
    if (rawFilter !== undefined && rawFilter !== '') {
      const parsedFilter = parseFilterParameter(rawFilter);
      if (!parsedFilter.ok) {
        this.sendError(res, 400, parsedFilter.code, parsedFilter.message);
        return;
      }
      try {
        eventFilter = this.requestFilter(parsedFilter.value);
      } catch {
        this.sendError(res, 400, 'INVALID_FILTER', 'Invalid filter configuration');
        return;
      }
    }

    // The session keeps a bounded history. A replay that would have to start below it is
    // refused as a whole: a client is never handed a sequence with a hole at its start.
    const firstReplayable = session.firstReplayableSeq;
    if (firstReplayable > 1 && fromSeq < firstReplayable) {
      this.sendError(res, 410, 'EVENTS_GONE', 'The requested events are no longer kept for this session');
      return;
    }

    // The streams of one session are bounded in number
    const release = this.acquireStream(session, res);
    if (!release) {
      this.sendError(res, 429, 'TOO_MANY_STREAMS', 'This session has too many open streams');
      return;
    }

    let unsubscribe: () => void = () => undefined;
    let closed = false;
    const close = (drop = false) => {
      if (closed) return;
      closed = true;
      unsubscribe();
      release();
      if (drop) {
        this.dropReader(res);
      } else {
        res.end();
      }
    };

    try {
      // Set up streaming response
      res.setHeader('Content-Type', 'application/x-ndjson');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Session-ID', session.sessionId);

      // Replay missed events (with filtering)
      const pastEvents = session.getEvents();
      for (const event of pastEvents) {
        if (event.seq >= fromSeq) {
          if (eventFilter && !eventFilter.shouldSend(event)) {
            continue; // Skip filtered events
          }
          if (!this.writeEvent(res, event)) {
            close(true);
            return;
          }
        }
      }

      // If session is terminal, end the response
      if (session.isTerminal()) {
        close();
        return;
      }

      // Subscribe to new events (with filtering)
      unsubscribe = session.onEvent((event: StreamEvent) => {
        if (closed) return;
        if (event.seq >= fromSeq && (!eventFilter || eventFilter.shouldSend(event))) {
          if (!this.writeEvent(res, event)) {
            close(true);
            return;
          }
        }

        // End stream when session completes
        if (event.type === 'final') {
          close();
        }
      });

      // Handle client disconnect
      if (req.signal) {
        req.signal.addEventListener('abort', () => close(), { once: true });
        // The caller may be gone already
        if (req.signal.aborted) close();
      }
    } catch (error) {
      close(true);
      throw error;
    }
  }

  /**
   * Terminate a session
   *
   * DELETE /sessions/:sessionId
   * POST /sessions/:sessionId/cancel (the URL a session announces in its first event)
   */
  async terminateSession(req: BrokerRequest, res: BrokerResponse): Promise<void> {
    this.addCorsHeaders(req, res);

    const session = await this.sessionOf(req, res);
    if (!session) return;

    const instanceId = this.instanceIdOf(req, res);
    if (!instanceId) return;
    if (instanceId.value !== undefined && session.instanceId === undefined) {
      this.sendError(res, 409, 'SESSION_INSTANCE_UNAVAILABLE', 'Session has no creation identifier');
      return;
    }
    if (session.instanceId !== instanceId.value) {
      this.sendError(res, 412, 'SESSION_INSTANCE_MISMATCH', 'Session was replaced');
      return;
    }

    const sessionId = session.sessionId;
    const success = await this.broker.terminateSession(sessionId, undefined, session);
    if (!success) {
      this.sendError(res, 404, 'NOT_FOUND', 'Session not found');
      return;
    }

    res.status(200).json({ success: true, sessionId });
  }

  /**
   * The filter for a configuration that arrived in a request and passed validation. It gets a
   * budget for the whole stream, and its globs are matched without expansion.
   */
  private requestFilter(config: EventFilterConfig): EventFilter {
    return createEventFilter({ config, budgetMs: REQUEST_FILTER_LIMITS.budgetMs, expandGlobs: false });
  }

  /**
   * The limits a request gets: what it asks for, never above what the broker is configured
   * with. A request may lower a limit; it cannot raise one.
   */
  private boundLimits(requested: CreateSessionConfig): Partial<SessionLimits> {
    const ceiling: Required<SessionLimits> = this.broker.sessionLimits ?? DEFAULT_SESSION_LIMITS;
    const limits: Partial<SessionLimits> = {};

    if (requested.maxExecutionMs !== undefined) {
      limits.sessionTtlMs = Math.min(requested.maxExecutionMs, ceiling.sessionTtlMs);
    }
    if (requested.maxToolCalls !== undefined) {
      limits.maxToolCalls = Math.min(requested.maxToolCalls, ceiling.maxToolCalls);
    }
    // A heartbeat interval is not a limit that is safe to lower without a bound: it is kept
    // within a range, and a broker that sends no heartbeats does not start to on request.
    if (requested.heartbeatIntervalMs !== undefined && ceiling.heartbeatIntervalMs > 0) {
      const shortest = Math.min(MIN_REQUEST_HEARTBEAT_MS, ceiling.heartbeatIntervalMs);
      const longest = Math.max(MAX_REQUEST_HEARTBEAT_MS, ceiling.heartbeatIntervalMs);
      limits.heartbeatIntervalMs = Math.min(Math.max(requested.heartbeatIntervalMs, shortest), longest);
    }

    return limits;
  }

  /**
   * Convert BrokerSession to info response
   */
  private sessionToInfo(session: BrokerSession): SessionInfoResponse {
    const stats = session.getStats();
    return {
      sessionId: session.sessionId,
      state: session.state,
      createdAt: session.createdAt,
      expiresAt: session.expiresAt,
      stats: {
        duration: stats.duration,
        toolCallCount: stats.toolCallCount,
      },
    };
  }

  /**
   * Convert SessionInfo to response format
   */
  private sessionInfoToResponse(info: SessionInfo): SessionInfoResponse {
    return {
      sessionId: info.sessionId,
      state: info.state,
      createdAt: info.createdAt,
      expiresAt: info.expiresAt,
      stats: {
        duration: Date.now() - info.createdAt,
        toolCallCount: 0, // Not available from SessionInfo
      },
    };
  }

  /**
   * Count one more stream of a session. Returns the function to call when the stream is ended,
   * or undefined when the session has as many streams as `maxStreamsPerSession` allows.
   *
   * A stream is open until its reply was sent or its connection has closed. A response that
   * cannot tell counts until its stream has ended.
   */
  private acquireStream(session: BrokerSession, res: BrokerResponse): (() => void) | undefined {
    const streams = this.streams.get(session) ?? new Set<() => boolean>();
    this.streams.set(session, streams);
    for (const isOpen of streams) {
      if (!isOpen()) streams.delete(isOpen);
    }
    if (streams.size >= this.maxStreamsPerSession) {
      return undefined;
    }
    let ended = false;
    streams.add(() => (res.isOpen ? res.isOpen() : !ended));
    return () => {
      ended = true;
    };
  }

  /**
   * Write a stream event as NDJSON. Returns false when the reader of this response has fallen
   * behind by more than `maxBufferedBytes`: it must be dropped, nothing more is written to it.
   */
  private writeEvent(res: BrokerResponse, event: StreamEvent): boolean {
    let line: string;
    try {
      line = JSON.stringify(event);
    } catch {
      // An event that cannot be serialized is not sent
      return true;
    }
    res.write(line + '\n');
    if (res.flush) {
      res.flush();
    }
    return !res.bufferedBytes || res.bufferedBytes() <= this.maxBufferedBytes;
  }

  /**
   * Close the connection of a reader that does not take what it is sent.
   */
  private dropReader(res: BrokerResponse): void {
    try {
      if (res.destroy) {
        res.destroy();
      } else {
        res.end();
      }
    } catch {
      // The connection is gone already
    }
  }

  /**
   * Send an error response
   */
  private sendError(res: BrokerResponse, status: number, code: string, message: string): void {
    const error: ErrorResponse = { code, message };
    res.status(status).json(error);
  }
}

/**
 * A configuration value that must be a number above zero, or its default.
 */
function positiveNumber(value: unknown, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || Number.isNaN(value) || value <= 0) {
    throw new TypeError(`SessionHandler: "${name}" must be a number above zero`);
  }
  return value;
}

/**
 * Report configuration keys that nothing reads, so that an option written in the wrong place
 * is not taken for an option that is in force.
 */
function warnUnknownKeys(owner: string, config: object, known: string[]): void {
  for (const key of Object.keys(config)) {
    if (!known.includes(key)) {
      console.warn(
        `[@enclave-vm/broker] ${owner}: unknown configuration key ${JSON.stringify(key.slice(0, 64))} is ignored`,
      );
    }
  }
}

/**
 * Create a session handler
 */
export function createSessionHandler(config: SessionHandlerConfig): SessionHandler {
  return new SessionHandler(config);
}
