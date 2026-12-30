import { describe, expect, it } from 'vitest';

import { WebSocketClient } from '../../src/extension/services/WebSocketClient';
import { isLinkRejected, joinUrl, linkHeaders, readFragmentToken } from '../../src/extension/utils/serverLink';

const PO_BASE = 'http://127.0.0.1:4400/api/plugins/browse';

describe('joinUrl', () => {
  it('keeps the base path', () => {
    expect(joinUrl(PO_BASE, '/extension/recording')).toBe(`${PO_BASE}/extension/recording`);
    expect(joinUrl(`${PO_BASE}/`, 'extension/status')).toBe(`${PO_BASE}/extension/status`);
  });

  it('still works against a bare daemon origin', () => {
    expect(joinUrl('http://localhost:3200', '/extension/tasks')).toBe('http://localhost:3200/extension/tasks');
  });
});

describe('link token helpers', () => {
  it('reads the token from the fragment, not the query', () => {
    expect(readFragmentToken(`${PO_BASE}?playwright_mcp_connect=1#t=abc_-1`)).toBe('abc_-1');
    expect(readFragmentToken(`${PO_BASE}?t=leaked`)).toBeUndefined();
  });

  it('adds the header only when a token exists', () => {
    expect(linkHeaders('tok', { a: 'b' })).toEqual({ a: 'b', 'x-browse-token': 'tok' });
    expect(linkHeaders(undefined, { a: 'b' })).toEqual({ a: 'b' });
  });

  it('treats 401 and 403 as a rejected link', () => {
    expect([401, 403, 404, 500].map(isLinkRejected)).toEqual([true, true, false, false]);
  });
});

describe('WebSocketClient URL', () => {
  it('keeps the base path and carries the token as ?t=', () => {
    const client = new WebSocketClient('https://127.0.0.1:4400/api/plugins/browse', 'browser-a');
    expect(client.buildWebSocketUrl('tok')).toBe(
      'wss://127.0.0.1:4400/api/plugins/browse/ws/extension/browser-a?t=tok',
    );
    expect(new WebSocketClient('http://localhost:3200', 'b').buildWebSocketUrl()).toBe(
      'ws://localhost:3200/ws/extension/b',
    );
  });
});
