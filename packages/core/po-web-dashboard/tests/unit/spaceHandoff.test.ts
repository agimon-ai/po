import type { TransientTab } from '@agimon-ai/po-core/web';
import { describe, expect, it, vi } from 'vitest';

import {
  createOriginBoundSpaceTransport,
  executeSpaceHandoff,
  type AuthorOpenSourceAdapter,
} from '../../src/web/lib/spaceHandoff';

const HOST_A = '11111111-1111-4111-8111-111111111111';
const HOST_B = '22222222-2222-4222-8222-222222222222';

describe('origin-bound Space transport and Space-to-Session handoff', () => {
  it('routes a General session on a non-default host to that exact host and fails closed with zero default-host requests when unpaired', async () => {
    const defaultHostFetch = vi.fn(async () => new Response('default'));
    const hostBFetch = vi.fn(async () => new Response('host-b'));
    let paired = new Set<string>([HOST_B]);

    const build = () =>
      createOriginBoundSpaceTransport(
        { sessionId: `${HOST_B}/general-session-1`, workspaceId: undefined },
        {
          defaultHostId: () => HOST_A,
          isPairedHost: (id) => paired.has(id),
          hostLabel: (id) => (id === HOST_B ? 'Studio Mac' : 'Laptop'),
          localRequest: defaultHostFetch,
          hostRequest: (id) => (id === HOST_B ? hostBFetch : defaultHostFetch),
        },
      );

    // While paired, requests hit HOST_B exclusively
    const bound = build();
    expect(bound.hostId).toBe(HOST_B);
    await bound.request('/api/plugins/space/sessions/general-session-1/preview?space=personal&path=note.md');
    expect(hostBFetch).toHaveBeenCalledTimes(1);
    expect(defaultHostFetch).toHaveBeenCalledTimes(0);

    // Once HOST_B is unpaired, requests fail closed with ZERO requests to defaultHost (HOST_A)
    paired = new Set<string>();
    const unpaired = build();
    await expect(
      unpaired.request('/api/plugins/space/sessions/general-session-1/preview?space=personal&path=note.md'),
    ).rejects.toThrow(/unavailable or unpaired/u);
    expect(defaultHostFetch).toHaveBeenCalledTimes(0);
    expect(hostBFetch).toHaveBeenCalledTimes(1);
  });

  it('handles late-registering author.open-source, createTab vs createCanvasTab, truthful outcomes, and wrong-host refusal', async () => {
    const fakeTab = (id: string): TransientTab => ({
      id,
      label: 'draft.md',
      panel: () => null,
    });

    // 1. Late-registering author.open-source -> createTab opens ordinary Markdown and confirms editor
    let lateAdapter: AuthorOpenSourceAdapter | undefined;
    const listeners = new Set<() => void>();
    const openedTabs: TransientTab[] = [];
    const handoff1 = executeSpaceHandoff(
      { hostId: 'local', spaceId: 'personal', path: 'draft.md', sessionId: 's1' },
      {
        originHostId: 'local',
        isHostAvailable: () => true,
        createSession: vi.fn(),
        waitForSession: async () => true,
        navigateToSession: vi.fn(),
        openTransientTab: (_sid, tab) => openedTabs.push(tab),
        getAuthorOpenSource: () => lateAdapter,
        subscribePluginRegistry: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        authorRegistrationTimeoutMs: 500,
      },
    );
    lateAdapter = {
      createTab: () => fakeTab('author-file-draft'),
      confirmDocumentLoad: async () => ({ ok: true }),
    };
    for (const fn of listeners) fn();
    const outcome1 = await handoff1;
    expect(outcome1).toEqual({ outcome: 'editor', sessionId: 's1' });
    expect(openedTabs.map((t) => t.id)).toEqual(['author-file-draft']);
    expect(listeners.size).toBe(0);

    // 2. Unsupported format without openPreviewTab returns failed (never false preview-only)
    const outcome2 = await executeSpaceHandoff(
      { hostId: 'local', spaceId: 'personal', path: 'archive.bin', sessionId: 's1' },
      {
        originHostId: 'local',
        isHostAvailable: () => true,
        createSession: vi.fn(),
        waitForSession: async () => true,
        navigateToSession: vi.fn(),
        openTransientTab: vi.fn(),
        getAuthorOpenSource: () => ({ createCanvasTab: () => undefined }),
        subscribePluginRegistry: () => () => undefined,
      },
    );
    expect(outcome2.outcome).toBe('failed');
    expect(outcome2.sessionId).toBe('s1');

    // 2b. Unsupported format WITH an actual opened preview tab returns preview-only
    const outcome2b = await executeSpaceHandoff(
      { hostId: 'local', spaceId: 'personal', path: 'archive.bin', sessionId: 's1' },
      {
        originHostId: 'local',
        isHostAvailable: () => true,
        createSession: vi.fn(),
        waitForSession: async () => true,
        navigateToSession: vi.fn(),
        openTransientTab: vi.fn(),
        openPreviewTab: () => true,
        getAuthorOpenSource: () => ({ createCanvasTab: () => undefined }),
        subscribePluginRegistry: () => () => undefined,
      },
    );
    expect(outcome2b.outcome).toBe('preview-only');
    expect(outcome2b.sessionId).toBe('s1');

    // 2c. Missing confirmDocumentLoad never claims editor
    const outcome2c = await executeSpaceHandoff(
      { hostId: 'local', spaceId: 'personal', path: 'draft.md', sessionId: 's1' },
      {
        originHostId: 'local',
        isHostAvailable: () => true,
        createSession: vi.fn(),
        waitForSession: async () => true,
        navigateToSession: vi.fn(),
        openTransientTab: vi.fn(),
        getAuthorOpenSource: () => ({ createTab: () => fakeTab('author-file-draft') }),
        subscribePluginRegistry: () => () => undefined,
      },
    );
    expect(outcome2c.outcome).toBe('failed');
    expect(outcome2c.sessionId).toBe('s1');

    // 3. Load refusal on newly created session -> retains created sessionId with failed outcome
    const outcome3 = await executeSpaceHandoff(
      { hostId: 'local', spaceId: 'personal', path: 'secret.md', createNew: true },
      {
        originHostId: 'local',
        isHostAvailable: () => true,
        createSession: async () => ({ sessionId: 'new-sess-42' }),
        waitForSession: async () => true,
        navigateToSession: vi.fn(),
        openTransientTab: vi.fn(),
        getAuthorOpenSource: () => ({
          createCanvasTab: () => fakeTab('author-file-secret'),
          confirmDocumentLoad: async () => ({ ok: false, reason: 'Session audience widened.' }),
        }),
        subscribePluginRegistry: () => () => undefined,
      },
    );
    expect(outcome3).toEqual({
      outcome: 'failed',
      reasonCode: 'author_load_failed',
      sessionId: 'new-sess-42',
      reason: 'Session audience widened.',
    });

    // 4. Two-host wrong-session test: refuses BEFORE navigation or tab dispatch
    const navigateWrong = vi.fn();
    const openWrong = vi.fn();
    const outcome4 = await executeSpaceHandoff(
      { hostId: HOST_B, spaceId: 'personal', path: 'note.md', sessionId: `${HOST_A}/sess-on-a` },
      {
        originHostId: HOST_B,
        defaultHostId: HOST_A,
        isHostAvailable: () => true,
        createSession: vi.fn(),
        waitForSession: async () => true,
        navigateToSession: navigateWrong,
        openTransientTab: openWrong,
        getAuthorOpenSource: () => ({
          createTab: () => fakeTab('should-not-open'),
          confirmDocumentLoad: async () => ({ ok: true }),
        }),
        subscribePluginRegistry: () => () => undefined,
      },
    );
    expect(outcome4.outcome).toBe('failed');
    expect(navigateWrong).not.toHaveBeenCalled();
    expect(openWrong).not.toHaveBeenCalled();
  });
});
