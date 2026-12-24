import { EventType, generateCallId } from '@enclave-vm/types';
import type { StreamEvent, CallId } from '@enclave-vm/types';
import { Session, createSession as createLibrarySession } from './session';
import { SessionEmitter, createSessionEmitter } from './session-emitter';
import { SessionStateMachine, createSessionStateMachine } from './session-state-machine';
import type { ToolResult } from '../session-types';

/** The sessions of a test: one that runs has a heartbeat timer until it ends, and Jest waits for that timer */
const sessions: Session[] = [];

function createSession(options?: Parameters<typeof createLibrarySession>[0]): Session {
  const session = createLibrarySession(options);
  sessions.push(session);
  return session;
}

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.cancel()));
});

describe('Session Module', () => {
  describe('SessionStateMachine', () => {
    it('should start in starting state by default', () => {
      const machine = createSessionStateMachine();
      expect(machine.getState()).toBe('starting');
    });

    it('should transition from starting to running', () => {
      const machine = createSessionStateMachine();
      machine.transition({ type: 'running' });
      expect(machine.getState()).toBe('running');
    });

    it('should transition from running to waiting_for_tool', () => {
      const machine = createSessionStateMachine('running');
      machine.transition({ type: 'tool_call', callId: 'c_test', toolName: 'test' });
      expect(machine.getState()).toBe('waiting_for_tool');
      expect(machine.getPendingCallId()).toBe('c_test');
    });

    it('should transition from waiting_for_tool to running', () => {
      const machine = createSessionStateMachine('waiting_for_tool');
      machine.transition({ type: 'tool_result', callId: 'c_test' });
      expect(machine.getState()).toBe('running');
      expect(machine.getPendingCallId()).toBeNull();
    });

    it('should transition to completed state', () => {
      const machine = createSessionStateMachine('running');
      machine.transition({ type: 'complete', value: 42 });
      expect(machine.getState()).toBe('completed');
      expect(machine.getCompletionValue()).toBe(42);
      expect(machine.isTerminal()).toBe(true);
    });

    it('should transition to failed state', () => {
      const machine = createSessionStateMachine('running');
      const error = new Error('Test error');
      machine.transition({ type: 'error', error });
      expect(machine.getState()).toBe('failed');
      expect(machine.getError()).toBe(error);
      expect(machine.isTerminal()).toBe(true);
    });

    it('should transition to cancelled state', () => {
      const machine = createSessionStateMachine('running');
      machine.transition({ type: 'cancel', reason: 'User cancelled' });
      expect(machine.getState()).toBe('cancelled');
      expect(machine.getCancelReason()).toBe('User cancelled');
      expect(machine.isTerminal()).toBe(true);
    });

    it('should throw on invalid transitions', () => {
      const machine = createSessionStateMachine('completed');
      expect(() => machine.transition({ type: 'running' })).toThrow('Invalid state transition');
    });

    it('should notify handlers on transition', () => {
      const machine = createSessionStateMachine();
      const handler = jest.fn();
      machine.onTransition(handler);

      machine.transition({ type: 'running' });

      expect(handler).toHaveBeenCalledWith('starting', 'running', { type: 'running' });
    });

    it('should allow unsubscribing from transitions', () => {
      const machine = createSessionStateMachine();
      const handler = jest.fn();
      const unsubscribe = machine.onTransition(handler);

      unsubscribe();
      machine.transition({ type: 'running' });

      expect(handler).not.toHaveBeenCalled();
    });

    it('should reset correctly', () => {
      const machine = createSessionStateMachine();
      machine.transition({ type: 'running' });
      machine.transition({ type: 'complete', value: 42 });

      machine.reset();

      expect(machine.getState()).toBe('starting');
      expect(machine.getCompletionValue()).toBeUndefined();
      expect(machine.isTerminal()).toBe(false);
    });
  });

  describe('SessionEmitter', () => {
    const sessionId = 's_test123' as `s_${string}`;

    it('should emit session_init event', () => {
      const emitter = createSessionEmitter(sessionId);
      const events: StreamEvent[] = [];
      emitter.on((e) => events.push(e));

      emitter.emitSessionInit();

      expect(events.length).toBe(1);
      expect(events[0]?.type).toBe(EventType.SessionInit);
      expect(events[0]?.sessionId).toBe(sessionId);
      expect(events[0]?.seq).toBe(1);
    });

    it('should emit stdout event', () => {
      const emitter = createSessionEmitter(sessionId);
      const events: StreamEvent[] = [];
      emitter.on((e) => events.push(e));

      emitter.emitStdout('Hello, World!');

      expect(events.length).toBe(1);
      expect(events[0]?.type).toBe(EventType.Stdout);
      if (events[0]?.type === EventType.Stdout) {
        expect(events[0].payload.chunk).toBe('Hello, World!');
      }
    });

    it('should emit log events', () => {
      const emitter = createSessionEmitter(sessionId);
      const events: StreamEvent[] = [];
      emitter.on((e) => events.push(e));

      emitter.emitLog('info', 'Test message', { key: 'value' });

      expect(events.length).toBe(1);
      expect(events[0]?.type).toBe(EventType.Log);
      if (events[0]?.type === EventType.Log) {
        expect(events[0].payload.level).toBe('info');
        expect(events[0].payload.message).toBe('Test message');
        expect(events[0].payload.data).toEqual({ key: 'value' });
      }
    });

    it('should emit tool_call event', () => {
      const emitter = createSessionEmitter(sessionId);
      const events: StreamEvent[] = [];
      emitter.on((e) => events.push(e));

      const callId = 'c_call123' as CallId;
      emitter.emitToolCall(callId, 'myTool', { arg1: 'value1' });

      expect(events.length).toBe(1);
      expect(events[0]?.type).toBe(EventType.ToolCall);
      if (events[0]?.type === EventType.ToolCall) {
        expect(events[0].payload.callId).toBe(callId);
        expect(events[0].payload.toolName).toBe('myTool');
        expect(events[0].payload.args).toEqual({ arg1: 'value1' });
      }
    });

    it('should emit final success event', () => {
      const emitter = createSessionEmitter(sessionId);
      const events: StreamEvent[] = [];
      emitter.on((e) => events.push(e));

      emitter.emitFinalSuccess(
        { result: 'success' },
        {
          durationMs: 1000,
          toolCallCount: 2,
          stdoutBytes: 100,
        },
      );

      expect(events.length).toBe(1);
      expect(events[0]?.type).toBe(EventType.Final);
      if (events[0]?.type === EventType.Final) {
        expect(events[0].payload.ok).toBe(true);
        expect(events[0].payload.result).toEqual({ result: 'success' });
      }
    });

    it('should emit final error event', () => {
      const emitter = createSessionEmitter(sessionId);
      const events: StreamEvent[] = [];
      emitter.on((e) => events.push(e));

      emitter.emitFinalError(
        { code: 'TEST_ERROR', message: 'Test failed' },
        { durationMs: 500, toolCallCount: 1, stdoutBytes: 50 },
      );

      expect(events.length).toBe(1);
      expect(events[0]?.type).toBe(EventType.Final);
      if (events[0]?.type === EventType.Final) {
        expect(events[0].payload.ok).toBe(false);
        expect(events[0].payload.error?.message).toBe('Test failed');
      }
    });

    it('should emit heartbeat event', () => {
      const emitter = createSessionEmitter(sessionId);
      const events: StreamEvent[] = [];
      emitter.on((e) => events.push(e));

      emitter.emitHeartbeat();

      expect(events.length).toBe(1);
      expect(events[0]?.type).toBe(EventType.Heartbeat);
    });

    it('should emit error event', () => {
      const emitter = createSessionEmitter(sessionId);
      const events: StreamEvent[] = [];
      emitter.on((e) => events.push(e));

      emitter.emitError('CONNECTION_LOST', 'Connection lost', true);

      expect(events.length).toBe(1);
      expect(events[0]?.type).toBe(EventType.Error);
      if (events[0]?.type === EventType.Error) {
        expect(events[0].payload.code).toBe('CONNECTION_LOST');
        expect(events[0].payload.recoverable).toBe(true);
      }
    });

    it('should increment sequence numbers', () => {
      const emitter = createSessionEmitter(sessionId);
      const events: StreamEvent[] = [];
      emitter.on((e) => events.push(e));

      emitter.emitStdout('1');
      emitter.emitStdout('2');
      emitter.emitStdout('3');

      expect(events[0]?.seq).toBe(1);
      expect(events[1]?.seq).toBe(2);
      expect(events[2]?.seq).toBe(3);
    });

    it('should track emitted events', () => {
      const emitter = createSessionEmitter(sessionId);
      emitter.emitStdout('1');
      emitter.emitStdout('2');

      const events = emitter.getEmittedEvents();
      expect(events.length).toBe(2);
    });

    it('should allow multiple handlers', () => {
      const emitter = createSessionEmitter(sessionId);
      const handler1 = jest.fn();
      const handler2 = jest.fn();

      emitter.on(handler1);
      emitter.on(handler2);
      emitter.emitStdout('test');

      expect(handler1).toHaveBeenCalled();
      expect(handler2).toHaveBeenCalled();
    });

    it('should allow unsubscribing', () => {
      const emitter = createSessionEmitter(sessionId);
      const handler = jest.fn();
      const unsubscribe = emitter.on(handler);

      unsubscribe();
      emitter.emitStdout('test');

      expect(handler).not.toHaveBeenCalled();
    });
  });

  describe('Session', () => {
    it('should create a session with generated ID', () => {
      const session = createSession();
      expect(session.sessionId).toMatch(/^s_/);
      expect(session.state).toBe('starting');
    });

    it('should create a session with provided ID', () => {
      const sessionId = 's_custom123' as `s_${string}`;
      const session = createSession({ sessionId });
      expect(session.sessionId).toBe(sessionId);
    });

    it('should start and emit session_init', () => {
      const session = createSession();
      const events: StreamEvent[] = [];
      session.events.on((e) => events.push(e));

      session.start();

      expect(session.state).toBe('running');
      expect(events.some((e) => e.type === EventType.SessionInit)).toBe(true);
    });

    it('should emit stdout and track bytes', () => {
      const session = createSession();
      session.start();

      const events: StreamEvent[] = [];
      session.events.on((e) => events.push(e));

      session.emitStdout('Hello');

      expect(events.some((e) => e.type === EventType.Stdout)).toBe(true);
    });

    it('should emit log events', () => {
      const session = createSession();
      session.start();

      const events: StreamEvent[] = [];
      session.events.on((e) => events.push(e));

      session.emitLog('info', 'Test log');

      expect(events.some((e) => e.type === EventType.Log)).toBe(true);
    });

    it('should request tool call and wait for result', async () => {
      const session = createSession();
      session.start();

      const events: StreamEvent[] = [];
      session.events.on((e) => events.push(e));

      // Start the tool call (don't await yet)
      const toolPromise = session.requestToolCall('myTool', { arg: 'value' });

      expect(session.state).toBe('waiting_for_tool');
      expect(session.pendingToolCall).toBeDefined();
      expect(session.pendingToolCall?.toolName).toBe('myTool');
      expect(events.some((e) => e.type === EventType.ToolCall)).toBe(true);

      // Submit the result
      const result: ToolResult = {
        callId: session.pendingToolCall!.callId,
        success: true,
        value: { result: 'done' },
      };
      await session.submitToolResult(result);

      expect(session.state).toBe('running');
      expect(session.pendingToolCall).toBeNull();

      // The tool promise should resolve
      const toolResult = await toolPromise;
      expect(toolResult).toEqual({ result: 'done' });
    });

    it('should handle tool call error', async () => {
      const session = createSession();
      session.start();

      const toolPromise = session.requestToolCall('failingTool', {});

      const result: ToolResult = {
        callId: session.pendingToolCall!.callId,
        success: false,
        error: { message: 'Tool failed', code: 'TOOL_ERROR' },
      };
      await session.submitToolResult(result);

      await expect(toolPromise).rejects.toThrow('Tool failed');
    });

    it('should throw when submitting result for wrong call ID', async () => {
      const session = createSession();
      session.start();

      // Start tool call but don't await (it will hang waiting for result)
      const toolPromise = session.requestToolCall('myTool', {});

      const result: ToolResult = {
        callId: 'c_wrong' as CallId,
        success: true,
        value: 'result',
      };

      await expect(session.submitToolResult(result)).rejects.toThrow('Tool result callId mismatch');

      // Clean up - cancel the session to resolve the hanging promise
      await session.cancel();
      await toolPromise.catch(() => {}); // Ignore rejection
    });

    it('should complete session successfully', async () => {
      const session = createSession();
      session.start();

      const events: StreamEvent[] = [];
      session.events.on((e) => events.push(e));

      session.complete({ result: 'success' });

      expect(session.state).toBe('completed');
      expect(events.some((e) => e.type === EventType.Final)).toBe(true);

      const waitResult = await session.wait();
      expect(waitResult.success).toBe(true);
      expect(waitResult.value).toEqual({ result: 'success' });
      expect(waitResult.finalState).toBe('completed');
    });

    it('should fail session with error', async () => {
      const session = createSession();
      session.start();

      const events: StreamEvent[] = [];
      session.events.on((e) => events.push(e));

      session.fail(new Error('Test error'));

      expect(session.state).toBe('failed');

      const waitResult = await session.wait();
      expect(waitResult.success).toBe(false);
      expect(waitResult.error?.message).toBe('Test error');
      expect(waitResult.finalState).toBe('failed');
    });

    it('should cancel session', async () => {
      const session = createSession();
      session.start();

      const events: StreamEvent[] = [];
      session.events.on((e) => events.push(e));

      await session.cancel('User cancelled');

      expect(session.state).toBe('cancelled');

      const waitResult = await session.wait();
      expect(waitResult.success).toBe(false);
      expect(waitResult.finalState).toBe('cancelled');
    });

    it('should reject pending tool call on cancel', async () => {
      const session = createSession();
      session.start();

      const toolPromise = session.requestToolCall('myTool', {});
      await session.cancel();

      await expect(toolPromise).rejects.toThrow('Session cancelled');
    });

    describe('tool calls with an async tool handler', () => {
      // A handler that settles when the test says so, one release per call
      const slowHandler = () => {
        const releases: Array<() => void> = [];
        const toolHandler = () => new Promise<void>((resolve) => releases.push(resolve));
        return { toolHandler, releases };
      };
      const tick = () => new Promise((resolve) => setImmediate(resolve));
      const settle = (promise: Promise<unknown>) =>
        Promise.race([
          promise.then(
            (value) => ({ resolved: value }),
            (error: Error) => ({ rejected: error.message }),
          ),
          tick()
            .then(tick)
            .then(() => 'pending'),
        ]);

      it('should deliver a result that is submitted before the handler has settled', async () => {
        const { toolHandler, releases } = slowHandler();
        const session = createSession({ toolHandler, config: { heartbeatIntervalMs: 0 } });
        session.start();

        const call = session.requestToolCall('myTool', {});
        await tick();
        await session.submitToolResult({ callId: session.pendingToolCall!.callId, success: true, value: 'result' });
        releases[0]();

        expect(await settle(call)).toEqual({ resolved: 'result' });
        expect(session.state).toBe('running');
      });

      it('should deliver an error that is submitted before the handler has settled', async () => {
        const { toolHandler, releases } = slowHandler();
        const session = createSession({ toolHandler, config: { heartbeatIntervalMs: 0 } });
        session.start();

        const call = session.requestToolCall('myTool', {});
        await tick();
        await session.submitToolResult({
          callId: session.pendingToolCall!.callId,
          success: false,
          error: { message: 'Tool failed', code: 'TOOL_ERROR' },
        });
        releases[0]();

        expect(await settle(call)).toEqual({ rejected: 'Tool failed' });
      });

      it('should give each call its own result when the handler of an earlier call settles late', async () => {
        const { toolHandler, releases } = slowHandler();
        const session = createSession({ toolHandler, config: { heartbeatIntervalMs: 0 } });
        session.start();

        const first = session.requestToolCall('first', {});
        await tick();
        await session.submitToolResult({
          callId: session.pendingToolCall!.callId,
          success: true,
          value: 'first result',
        });

        const second = session.requestToolCall('second', {});
        await tick();
        const secondCallId = session.pendingToolCall!.callId;
        // The handler of the second call settles before the handler of the first
        releases[1]();
        await tick();
        releases[0]();
        await tick();
        await session.submitToolResult({ callId: secondCallId, success: true, value: 'second result' });

        expect(await settle(first)).toEqual({ resolved: 'first result' });
        expect(await settle(second)).toEqual({ resolved: 'second result' });
      });

      it('should reject the call and keep it pending when the handler throws', async () => {
        const session = createSession({
          config: { heartbeatIntervalMs: 0 },
          toolHandler: async () => {
            throw new Error('handler failed');
          },
        });
        session.start();

        await expect(session.requestToolCall('myTool', {})).rejects.toThrow('handler failed');
        expect(session.state).toBe('waiting_for_tool');
        expect(session.pendingToolCall?.toolName).toBe('myTool');

        await session.cancel();
      });

      it('should reject a call whose handler has not settled when the session is cancelled', async () => {
        const { toolHandler, releases } = slowHandler();
        const session = createSession({ toolHandler, config: { heartbeatIntervalMs: 0 } });
        session.start();

        const call = session.requestToolCall('myTool', {});
        await tick();
        await session.cancel();
        releases[0]();

        expect(await settle(call)).toEqual({ rejected: 'Session cancelled' });
      });

      it('should not expose how a call is settled on the pending tool call', () => {
        const session = createSession({ config: { heartbeatIntervalMs: 0 } });
        session.start();

        session.requestToolCall('myTool', { arg: 1 }).catch(() => undefined);

        expect(Object.keys(session.pendingToolCall!).sort()).toEqual(['args', 'callId', 'timestamp', 'toolName']);
      });
    });

    describe('wait()', () => {
      it('should settle every waiter', async () => {
        const session = createSession({ config: { heartbeatIntervalMs: 0 } });
        session.start();

        const first = session.wait();
        const second = session.wait();
        session.complete('done');

        const [a, b] = await Promise.all([first, second]);
        expect(a).toMatchObject({ success: true, value: 'done', finalState: 'completed' });
        expect(b).toEqual(a);
      });

      it('should settle waiters that came before and after the end with the same outcome', async () => {
        const session = createSession({ config: { heartbeatIntervalMs: 0 } });
        session.start();

        const before = session.wait();
        session.fail(new Error('boom'));
        const after = session.wait();

        expect((await before).finalState).toBe('failed');
        expect((await after).finalState).toBe('failed');
        expect((await before).error?.message).toBe('boom');
        expect((await after).error?.message).toBe('boom');
      });
    });

    it('should get stats', () => {
      const session = createSession();
      session.start();

      const stats = session.getStats();
      expect(stats.toolCallCount).toBe(0);
      expect(stats.duration).toBeGreaterThanOrEqual(0);
    });

    it('should increment tool call count', async () => {
      const session = createSession();
      session.start();

      // Start a tool call
      session.requestToolCall('tool1', {}).catch(() => {});
      await session.submitToolResult({
        callId: session.pendingToolCall!.callId,
        success: true,
        value: null,
      });

      const stats = session.getStats();
      expect(stats.toolCallCount).toBe(1);
    });

    it('should not emit events after terminal state', () => {
      const session = createSession();
      session.start();
      session.complete('done');

      const events: StreamEvent[] = [];
      session.events.on((e) => events.push(e));

      session.emitStdout('should not appear');
      session.emitLog('info', 'should not appear');

      // Filter out any events that might have been emitted before
      const postCompleteEvents = events.filter((e) => e.type === EventType.Stdout || e.type === EventType.Log);
      expect(postCompleteEvents.length).toBe(0);
    });

    it('should call async tool handler', async () => {
      const toolHandler = jest.fn();
      const session = createSession({ toolHandler });
      session.start();

      session.requestToolCall('myTool', { arg: 'value' }).catch(() => {});

      expect(toolHandler).toHaveBeenCalledWith(expect.stringMatching(/^c_/), 'myTool', { arg: 'value' });
    });

    it('should have heartbeat functionality', () => {
      jest.useFakeTimers();

      const session = createSession({
        config: { heartbeatIntervalMs: 1000 },
      });

      const events: StreamEvent[] = [];
      session.events.on((e) => events.push(e));

      session.start();

      // Fast-forward time
      jest.advanceTimersByTime(3500);

      const heartbeats = events.filter((e) => e.type === EventType.Heartbeat);
      expect(heartbeats.length).toBe(3);

      session.complete('done');

      jest.useRealTimers();
    });

    it('should stop heartbeat on completion', () => {
      jest.useFakeTimers();

      const session = createSession({
        config: { heartbeatIntervalMs: 1000 },
      });

      const events: StreamEvent[] = [];
      session.events.on((e) => events.push(e));

      session.start();
      session.complete('done');

      // Clear existing events
      const countBefore = events.filter((e) => e.type === EventType.Heartbeat).length;

      // Fast-forward time - no more heartbeats should be emitted
      jest.advanceTimersByTime(5000);

      const countAfter = events.filter((e) => e.type === EventType.Heartbeat).length;
      expect(countAfter).toBe(countBefore);

      jest.useRealTimers();
    });
  });

  describe('Session limits', () => {
    beforeEach(() => jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] }));
    afterEach(() => jest.useRealTimers());

    function started(options: Parameters<typeof createSession>[0]): Session {
      const session: Session = createSession({
        ...options,
        toolHandler: async (callId) => {
          await session.submitToolResult({ callId, success: true, value: 'ok' });
        },
      });
      session.start();
      return session;
    }

    it('should serve in full what is within the limits', async () => {
      const limits = { maxToolCalls: 2, maxToolResultBytes: 4, maxStdoutBytes: 5, sessionTtlMs: 1000 };
      const session = started({ config: { limits } });
      let output = '';
      session.events.on((e) => {
        if (e.type === EventType.Stdout) output += e.payload.chunk;
      });

      expect(await session.requestToolCall('test', {})).toBe('ok');
      expect(await session.requestToolCall('test', {})).toBe('ok');
      session.emitStdout('abc');
      session.emitStdout('de');
      jest.advanceTimersByTime(999);
      session.complete('done');

      expect(output).toBe('abcde');
      expect(await session.wait()).toMatchObject({ success: true, value: 'done' });
    });

    it('should not end before a lifetime that is longer than a timer holds', () => {
      const month = 30 * 24 * 60 * 60 * 1000;
      const session = started({ ttlMs: month, config: { heartbeatIntervalMs: 0 } });
      jest.advanceTimersByTime(1);
      expect(session.state).toBe('running');
      jest.advanceTimersByTime(month - 2);
      expect(session.state).toBe('running');
      session.complete('done');
    });

    it.each([Infinity, -Infinity, 8.64e15])('should refuse %p as a lifetime by name', (lifetime) => {
      const message = 'must be a finite number of milliseconds after which there is a valid date';

      expect(() => createSession({ ttlMs: lifetime })).toThrow(`Session ttlMs ${message}`);
      expect(() => createSession({ config: { limits: { sessionTtlMs: lifetime } } })).toThrow(
        `Session limits.sessionTtlMs ${message}`,
      );
    });

    it('should send a heartbeat with an interval longer than a timer holds when the timer has passed', () => {
      const session = started({ config: { heartbeatIntervalMs: 2 ** 31 } });
      let heartbeats = 0;
      session.events.on((e) => {
        if (e.type === EventType.Heartbeat) heartbeats++;
      });
      jest.advanceTimersByTime(60_000);
      expect(heartbeats).toBe(0);
      jest.advanceTimersByTime(2 ** 31 - 1 - 60_000);
      expect(heartbeats).toBe(1);
      session.complete('done');
    });

    it.each<[string, (session: Session) => unknown]>([
      ['complete()', (session) => session.complete('done')],
      ['fail()', (session) => session.fail(new Error('failed'))],
      ['cancel()', (session) => session.cancel('stop')],
    ])('should leave no timer after %s', async (_name, end) => {
      const session = started({ ttlMs: 60_000, config: { heartbeatIntervalMs: 1000 } });
      expect(jest.getTimerCount()).toBeGreaterThan(0);
      await end(session);

      expect(jest.getTimerCount()).toBe(0);
    });

    it('should not keep the process alive until its lifetime has passed', () => {
      const setTimer = jest.spyOn(globalThis, 'setTimeout');
      try {
        const session = started({ ttlMs: 60_000, config: { heartbeatIntervalMs: 0 } });
        const timers = setTimer.mock.results.map(({ value }) => value as NodeJS.Timeout);

        expect(timers.filter((timer) => timer.hasRef())).toEqual([]);
        session.complete('done');
      } finally {
        setTimer.mockRestore();
      }
    });

    it('should not end by itself without a lifetime of its own', () => {
      const session = started({});
      jest.advanceTimersByTime(24 * 60 * 60 * 1000);

      expect(session.state).toBe('running');
      session.complete('done');
    });

    it('should refuse a limit that is not a number', () => {
      expect(() => createSession({ config: { limits: { maxToolCalls: '5' as unknown as number } } })).toThrow(
        /maxToolCalls must be a number/,
      );
    });
  });
});
