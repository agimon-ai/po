// @vitest-environment jsdom
import { setHubRevisions } from '@agimon-ai/po-core/web';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readSessionMcpActivity } from '../../src/extensions/(frontend)/_lib/sessionMcpApi';
import { useSessionMcp, type SessionMcpViewState } from '../../src/extensions/(frontend)/_lib/useSessionMcp';

vi.mock('../../src/extensions/(frontend)/_lib/sessionMcpApi', () => ({ readSessionMcpActivity: vi.fn() }));

const snapshot = { enabled: false, available: false, tools: [], calls: [], total: 0, nextBefore: 42 };
const topic = 'workspace:workspace:session-mcp:session';
let root: Root;
let container: HTMLDivElement;
let state: SessionMcpViewState;
function View({ sessionId = 'session' }: { sessionId?: string }): null {
  state = useSessionMcp('workspace', sessionId);
  return null;
}
async function render(sessionId = 'session'): Promise<void> {
  await act(async () => root.render(createElement(View, { sessionId })));
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  setHubRevisions('mcp-test', {});
  vi.mocked(readSessionMcpActivity).mockReset().mockResolvedValue({ activity: snapshot });
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  setHubRevisions('mcp-test', {});
  vi.useRealTimers();
});

describe('useSessionMcp push fetching', () => {
  it('reads once even when MCP is off, never polls, and reads on its pushed revision', async () => {
    await render();
    expect(readSessionMcpActivity).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(readSessionMcpActivity).toHaveBeenCalledTimes(1);
    await act(async () => setHubRevisions('mcp-test', { 'workspace:other:session-mcp:session': 1 }));
    expect(readSessionMcpActivity).toHaveBeenCalledTimes(1);
    await act(async () => setHubRevisions('mcp-test', { [topic]: 1 }));
    expect(readSessionMcpActivity).toHaveBeenCalledTimes(2);
    expect(state.snapshot).toEqual(snapshot);
    await act(async () => setHubRevisions('mcp-test', {}));
    expect(readSessionMcpActivity).toHaveBeenCalledTimes(3);
  });

  it('keeps the page cursor on pushes and supports latest and retry', async () => {
    await render();
    await act(async () => state.loadOlder());
    expect(readSessionMcpActivity).toHaveBeenLastCalledWith('workspace', 'session', 42);
    await act(async () => setHubRevisions('mcp-test', { [topic]: 1 }));
    expect(readSessionMcpActivity).toHaveBeenLastCalledWith('workspace', 'session', 42);
    vi.mocked(readSessionMcpActivity).mockResolvedValueOnce({ error: 'offline' });
    await act(async () => state.refresh());
    expect(state.error).toBe('offline');
    await act(async () => state.refresh());
    expect(state.error).toBeUndefined();
    await act(async () => state.showLatest());
    expect(readSessionMcpActivity).toHaveBeenLastCalledWith('workspace', 'session', undefined);
  });

  it('ignores an old session response after the focused session changes', async () => {
    let finish!: (value: { activity: typeof snapshot }) => void;
    vi.mocked(readSessionMcpActivity).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await render();
    await render('next');
    await act(async () => finish({ activity: { ...snapshot, total: 99 } }));
    expect(state.snapshot?.total).toBe(0);
    expect(readSessionMcpActivity).toHaveBeenLastCalledWith('workspace', 'next', undefined);
  });
});
