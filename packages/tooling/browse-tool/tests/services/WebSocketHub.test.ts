import { afterEach, describe, expect, it, vi } from 'vitest';

import { WebSocketHub } from '../../src/services/WebSocketHub';

/** readyState 1 is OPEN — the hub refuses to send on anything else. */
function createMockWs(readyState = 1) {
  return {
    send: vi.fn(),
    close: vi.fn(),
    readyState: readyState as 0 | 1 | 2 | 3,
    binaryType: 'arraybuffer' as const,
    url: null,
    protocol: null,
  };
}

describe('WebSocketHub', () => {
  it('should reply with pong when a ping message is received', () => {
    const hub = new WebSocketHub();
    const ws = createMockWs();
    const connectionId = hub.addConnection(ws, 'browser-1');

    hub.handleMessage(connectionId, JSON.stringify({ type: 'ping' }));

    expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'pong' }));
  });

  it('should send an error when the message payload is invalid', () => {
    const hub = new WebSocketHub();
    const ws = createMockWs();
    const connectionId = hub.addConnection(ws, 'browser-1');

    hub.handleMessage(connectionId, JSON.stringify({ type: 'task:result', payload: { taskId: 42 } }));

    expect(ws.send).toHaveBeenCalledWith(
      JSON.stringify({
        type: 'error',
        payload: { message: 'Invalid message format' },
      }),
    );
  });

  it('should dispatch heartbeat and task result messages to registered handlers', () => {
    const hub = new WebSocketHub();
    const ws = createMockWs();
    const connectionId = hub.addConnection(ws, 'browser-1');
    const onHeartbeat = vi.fn();
    const onTaskResult = vi.fn();

    hub.setEventHandlers({ onHeartbeat, onTaskResult });

    hub.handleMessage(connectionId, JSON.stringify({ type: 'heartbeat', payload: { sessionId: 'session-1' } }));
    hub.handleMessage(
      connectionId,
      JSON.stringify({
        type: 'task:result',
        payload: {
          taskId: 'task-1',
          success: true,
          result: { content: [{ type: 'text', text: 'ok' }] },
        },
      }),
    );

    expect(onHeartbeat).toHaveBeenCalledTimes(1);
    expect(onTaskResult).toHaveBeenCalledTimes(1);
  });

  it('should reassign browser mappings for an existing connection', () => {
    const hub = new WebSocketHub();
    const connectionId = hub.addConnection(createMockWs(), 'browser-1');

    expect(hub.hasConnection('browser-1')).toBe(true);

    const reassigned = hub.reassignConnection(connectionId, 'browser-2');

    expect(reassigned).toBe(true);
    expect(hub.hasConnection('browser-1')).toBe(false);
    expect(hub.hasConnection('browser-2')).toBe(true);
    expect(hub.getConnection(connectionId)?.browserId).toBe('browser-2');
  });

  it('should notify the disconnect handler when a connection is removed', () => {
    const hub = new WebSocketHub();
    const ws = createMockWs();
    const onDisconnect = vi.fn();
    hub.setEventHandlers({ onDisconnect });
    const connectionId = hub.addConnection(ws, 'browser-1');

    hub.removeConnection(connectionId);

    expect(onDisconnect).toHaveBeenCalledTimes(1);
    expect(hub.hasConnection('browser-1')).toBe(false);
  });

  it('should tell the disconnect handler that the browser has no connection left', () => {
    const hub = new WebSocketHub();
    let hadConnectionDuringCallback: boolean | undefined;
    hub.setEventHandlers({
      onDisconnect: (connection) => {
        hadConnectionDuringCallback = hub.hasConnection(connection.browserId);
      },
    });
    const connectionId = hub.addConnection(createMockWs(), 'browser-1');

    hub.removeConnection(connectionId);

    // Handlers decide whether to fail pending work based on this answer.
    expect(hadConnectionDuringCallback).toBe(false);
  });

  describe('task delivery', () => {
    const task = { type: 'task:push', payload: { taskId: 't-1' } } as never;

    it('refuses to send on a socket that is no longer open', () => {
      const hub = new WebSocketHub();
      const ws = createMockWs(3 /* CLOSED */);
      hub.addConnection(ws, 'browser-1');

      // A closed socket swallows sends silently, so reporting success here would
      // strand the task instead of letting it fall back to HTTP polling.
      expect(hub.pushTask('browser-1', task)).toBe(false);
      expect(ws.send).not.toHaveBeenCalled();
    });

    it('prefers the newest connection after a reconnect', () => {
      const hub = new WebSocketHub();
      const stale = createMockWs();
      const fresh = createMockWs();
      hub.addConnection(stale, 'browser-1');
      hub.addConnection(fresh, 'browser-1');

      expect(hub.pushTask('browser-1', task)).toBe(true);
      expect(fresh.send).toHaveBeenCalledTimes(1);
      expect(stale.send).not.toHaveBeenCalled();
    });

    it('drops a dead connection and delivers through a live one', () => {
      const hub = new WebSocketHub();
      const live = createMockWs();
      const dead = createMockWs(3);
      hub.addConnection(live, 'browser-1');
      const deadId = hub.addConnection(dead, 'browser-1');

      expect(hub.pushTask('browser-1', task)).toBe(true);
      expect(live.send).toHaveBeenCalledTimes(1);
      expect(hub.getConnection(deadId)).toBeUndefined();
    });

    it('reports failure when the browser has no connection at all', () => {
      const hub = new WebSocketHub();

      expect(hub.pushTask('browser-unknown', task)).toBe(false);
      expect(hub.cancelTask('browser-unknown', 't-1', 'gone')).toBe(false);
    });
  });

  describe('liveness sweep', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('drops connections that went silent without closing', () => {
      vi.useFakeTimers();
      const hub = new WebSocketHub();
      const ws = createMockWs();
      const onDisconnect = vi.fn();
      hub.setEventHandlers({ onDisconnect });
      hub.addConnection(ws, 'browser-1');

      hub.startLivenessSweep(1_000, 5_000);
      vi.advanceTimersByTime(6_000);

      expect(hub.hasConnection('browser-1')).toBe(false);
      expect(onDisconnect).toHaveBeenCalledTimes(1);
      hub.stopLivenessSweep();
    });

    it('keeps a connection that is still sending messages', () => {
      vi.useFakeTimers();
      const hub = new WebSocketHub();
      const connectionId = hub.addConnection(createMockWs(), 'browser-1');

      hub.startLivenessSweep(1_000, 5_000);
      vi.advanceTimersByTime(4_000);
      hub.handleMessage(connectionId, JSON.stringify({ type: 'ping' }));
      vi.advanceTimersByTime(4_000);

      expect(hub.hasConnection('browser-1')).toBe(true);
      hub.stopLivenessSweep();
    });

    it('stops sweeping once told to', () => {
      vi.useFakeTimers();
      const hub = new WebSocketHub();
      hub.addConnection(createMockWs(3), 'browser-1');

      hub.startLivenessSweep(1_000, 5_000);
      hub.stopLivenessSweep();
      vi.advanceTimersByTime(10_000);

      expect(hub.hasConnection('browser-1')).toBe(true);
    });
  });
});
