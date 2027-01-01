import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { describe, expect, it, vi } from 'vitest';

import { createHomeTabsNamespace } from '../../../src/services/homeTabsNamespace';
import { tabFingerprint, type HomeTab, type HomeTabsService } from '../../../src/services/homeTabsService';

const tab = (requestedBy: HomeTab['requestedBy']): HomeTab => ({
  id: 'launch',
  title: 'Launch',
  requestedBy,
  createdAt: 1,
  widgets: [
    { id: 'a', title: 'Builds', column: 'main', content: { type: 'text', text: 'ok' }, sessionId: 's1', updatedAt: 1 },
  ],
});

function bind(
  input: { sessionId?: string; approved?: boolean; requestedBy?: HomeTab['requestedBy']; offline?: boolean } = {},
) {
  const disposers: (() => void | Promise<void>)[] = [];
  const controller = new AbortController();
  const current = tab(input.requestedBy ?? 'person');
  const service = {
    list: vi.fn(async () => [current]),
    addTab: vi.fn(async () => undefined),
    updateTab: vi.fn(async () => undefined),
    putWidget: vi.fn(async () => undefined),
    removeWidget: vi.fn(async () => undefined),
    removeTab: vi.fn(async () => undefined),
    onChanged: () => () => undefined,
  } satisfies HomeTabsService;
  const run: PoCodemodeRun = {
    sessionId: input.sessionId ?? 's1',
    signal: controller.signal,
    onDispose: (dispose) => void disposers.push(dispose),
    ...(input.approved ? { approvedCall: { approvalId: 'x' } } : {}),
  };
  const namespace = createHomeTabsNamespace({
    sessionId: 's1',
    assertAvailable: () => undefined,
    service: () => (input.offline ? undefined : service),
  });
  const members = namespace.bind(run) as Record<string, (value?: unknown) => Promise<unknown>>;
  return {
    namespace,
    run,
    members,
    service,
    current,
    controller,
    dispose: () => disposers.forEach((end) => void end()),
  };
}

describe('the homeTabs namespace', () => {
  it('keeps discovery in sync with the bound members', async () => {
    const { namespace, run, members } = bind();
    const tabs = await members.list!();
    assertCodemodeContract({
      namespace,
      run,
      examples: `
        const _tabs: HomeTab[] = await homeTabs.addTab({ id: 'launch', title: 'Launch' });
        await homeTabs.putWidget({ tabId: 'launch', id: 'a', title: 'A', content: { type: 'progress', label: '9 of 12', percent: 75 } });
        // @ts-expect-error content is required
        homeTabs.putWidget({ tabId: 'launch', id: 'a', title: 'A' });
      `,
      fixtures: ['list', 'addTab', 'updateTab', 'putWidget', 'removeWidget', 'removeTab'].map((member) => ({
        member,
        result: tabs,
      })),
    });
  });

  it('attributes widgets to the session and refuses markup, unknown types and extra fields', async () => {
    const { members, service } = bind();
    const widget = { tabId: 'launch', id: 'a', title: 'A', content: { type: 'text', text: 'ok' } };
    await members.putWidget!(widget);
    expect(service.putWidget).toHaveBeenCalledExactlyOnceWith('s1', widget);
    await expect(members.putWidget!({ ...widget, content: { type: 'html', html: '<b>' } })).rejects.toThrow(TypeError);
    await expect(members.putWidget!({ ...widget, sessionId: 'other' })).rejects.toThrow(TypeError);
    await expect(members.addTab!({ id: 'Not A Slug', title: 'A' })).rejects.toThrow(TypeError);
  });

  it('asks only before removing a tab the person asked for, and replays what they saw', async () => {
    const asked = bind();
    const policy = asked.namespace.approval!.removeTab!;
    const input = { tabId: 'launch' };
    expect(await policy.applies!(input)).toBe(true);
    expect(await bind({ requestedBy: 'assistant' }).namespace.approval!.removeTab!.applies!(input)).toBe(false);
    await expect(policy.applies!({ tabId: 'today' })).rejects.toThrow('built in');
    const [saved] = await policy.resolve!([input]);
    expect(saved).toEqual({ tabId: 'launch', seen: tabFingerprint(asked.current) });
    expect(await policy.describe(saved)).toMatchObject({
      title: 'Remove the Launch tab from Home?',
      details: [{ value: 'Launch' }, { value: 'Builds' }],
    });
    const approved = bind({ approved: true });
    await approved.members.removeTab!(saved);
    expect(approved.service.removeTab).toHaveBeenCalledExactlyOnceWith('launch', tabFingerprint(asked.current));
    // A script cannot supply its own fingerprint.
    await expect(asked.members.removeTab!(saved)).rejects.toThrow(TypeError);
    await asked.members.removeTab!(input);
    expect(asked.service.removeTab).toHaveBeenCalledExactlyOnceWith('launch');
  });

  it('refuses another session, an ended run and a missing database', async () => {
    expect(() => bind({ sessionId: 'other' })).toThrow('another session');
    const aborted = bind();
    aborted.controller.abort();
    await expect(aborted.members.list!()).rejects.toThrow();
    const disposed = bind();
    disposed.dispose();
    await expect(disposed.members.list!()).rejects.toThrow('disposed');
    await expect(bind({ offline: true }).members.list!()).rejects.toThrow('not available');
  });
});
