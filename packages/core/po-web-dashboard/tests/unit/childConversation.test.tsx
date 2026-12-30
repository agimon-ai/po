// @vitest-environment jsdom
import { defineWebPlugin, type ChildConversationSpec, type ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import viLocale from '../../locales/vi.json';
import zhLocale from '../../locales/zh-CN.json';
import { ChildConversation } from '../../src/web/features/session/ChildConversation';
import {
  responseActivityStoreFor,
  releaseResponseActivitySurface,
} from '../../src/web/features/session/quiet/ResponseActivitySheet';
import { ThreadView } from '../../src/web/features/session/ThreadView';
import { toolActivitySummaries, toolOutputDescriptors } from '../../src/web/features/session/ToolCard';
import { installWebPlugins, resetWebPlugins } from '../../src/web/lib/pluginRegistry';
import { initialSessionState, type ToolEntry } from '../../src/web/lib/sessionModel';
import {
  childDraftKey,
  childDraftStore,
  sendChildGuidance,
  updateChildDraft,
  type DraftScope,
} from '../../src/web/stores/childDraftStore';
import { resolveSessionLiveStatus } from '../../src/web/stores/sessionLiveStatusStore';
import {
  applySessionInteractions,
  applySessionsSnapshot,
  markHostAuthOwnerChanged,
  resetSessions,
} from '../../src/web/stores/sessionsStore';
import { sessionStoreFor, setSessionStreamed, resetSessionStores } from '../../src/web/stores/sessionStore';
import { threadStoreKey } from '../../src/web/stores/threadStore';
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => () => {}, useRouter: () => null }));
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ index, key: index, start: 80 * index, end: 80 * index + 80 })),
    getTotalSize: () => count * 80,
    measureElement: () => {},
    measure: () => {},
    takeSnapshot: () => [],
  }),
}));
vi.mock('../../src/web/features/session/MessageMarkdown', () => ({
  MessageMarkdown: ({ text }: { text: string }) => <span>{text}</span>,
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const owner = 'parent';
const child = 'step';
const key = threadStoreKey(owner, 'run');
const target = { kind: 'team-run', hostId: 'local', key: 'run' } as const;
const scope = (): DraftScope => ({
  ownerSessionId: owner,
  contentSessionId: owner,
  generation: resolveSessionLiveStatus(owner).authGeneration,
  sourceGeneration: resolveSessionLiveStatus(owner).authGeneration,
  target,
});
const watch = () => () => {};
function spec(): ChildConversationSpec {
  return {
    identity: { name: 'Reviewer', shortId: '#8g21' },
    source: { kind: 'thread', threadId: 'run' },
    steer: { placeholder: 'Guide reviewer', draftTarget: target, send: async () => ({ status: 'delivered' }) },
  };
}
beforeEach(() => {
  applySessionsSnapshot({
    sessions: [
      { id: owner, createdAt: '2026', attach: 'attached' },
      { id: child, createdAt: '2026', attach: 'attached' },
    ],
  });
  applySessionInteractions({ [owner]: true });
  sessionStoreFor(key).setState(() => ({
    ...initialSessionState,
    entries: [{ kind: 'user', id: 'ask', text: 'inspect this' }],
  }));
  setSessionStreamed(key, true);
});
afterEach(() => {
  resetWebPlugins();
  resetSessions();
  resetSessionStores();
  childDraftStore.setState(() => new Map());
});
it('keeps dashboard child locale keys paired', () => {
  const keys = (value: object) =>
    Object.keys(value)
      .filter((k) => k.startsWith('webDashboard.child.'))
      .sort();
  expect(keys(viLocale)).toEqual(keys(zhLocale));
  expect(keys(viLocale)).toContain('webDashboard.child.copy');
});
it('limits read-only, compact and guidance actions and hides revoked transcripts', () => {
  const view = () => renderToStaticMarkup(<ChildConversation ownerSessionId={owner} spec={spec()} watch={watch} />);
  expect(view()).toContain('entry-quote');
  expect(view()).not.toContain('entry-rewind');
  expect(view()).toContain('Guide reviewer');
  const preview = renderToStaticMarkup(
    <ThreadView sessionId={owner} threadId="run" options={{ compact: true, limit: 8 }} />,
  );
  expect(preview).not.toContain('entry-quote');
  expect(preview).toContain('entry-copy');
  applySessionInteractions({ [owner]: false });
  expect(view()).toContain('entry-copy');
  expect(view()).not.toContain('entry-quote');
  expect(view()).not.toContain('Guide reviewer');
  applySessionsSnapshot({ sessions: [] });
  expect(view()).not.toContain('inspect this');
  expect(view()).not.toContain('entry-copy');
});
it('restricts compact and nested tool providers before message, output and activity calls', () => {
  const call: ToolEntry = {
    kind: 'tool',
    name: 'outer',
    id: 'x',
    toolCallId: 'call',
    args: {},
    argSummary: '',
    isError: false,
    running: false,
    result: null,
    output: '',
  };
  const seen: ToolMessageRenderProps[] = [];
  const nested = { toolName: 'inner', args: {}, result: null, isError: false };
  installWebPlugins([
    defineWebPlugin({
      id: 'probe',
      toolRenderers: [
        {
          tools: ['outer', 'inner'],
          message: (props) => {
            seen.push(props);
            return <>{props.renderTool?.(nested)}</>;
          },
          activity: (props) => {
            seen.push(props);
            return props.toolActivity?.(nested) ?? [];
          },
          outputs: (props) => {
            seen.push(props);
            return props.toolOutputs?.(nested) ?? [];
          },
        },
      ],
    }),
  ]);
  sessionStoreFor(key).setState((state) => ({ ...state, entries: [call] }));
  renderToStaticMarkup(<ThreadView sessionId={owner} threadId="run" options={{ compact: true, limit: 8 }} />);
  expect(seen.length).toBeGreaterThanOrEqual(2);
  const props = seen[0]!;
  toolActivitySummaries(call, props, {});
  toolOutputDescriptors(call, props, {});
  expect(seen.filter((item) => item.toolName === 'inner')).toHaveLength(3);
  for (const item of seen) {
    expect(item.toolInteraction).toBe('inspect');
    expect(item.canInteract).toBe(false);
    expect(item.sessionApiTransport).toBeUndefined();
    expect(item.openSession).toBeUndefined();
  }
});
it('isolates sheets and closes only the released surface', () => {
  const first = responseActivityStoreFor('first');
  const other = responseActivityStoreFor('other');
  for (const store of [first, other]) store.setState(() => ({ sessionId: owner, kind: 'summary', entryId: 'a' }));
  releaseResponseActivitySurface('first');
  expect(first.state).toBeNull();
  expect(other.state?.entryId).toBe('a');
  releaseResponseActivitySurface('other');
});
it('holds uncertain text separately, blocks replay and discards late responses on principal changes', async () => {
  const draft = scope();
  const send = vi.fn(async () => {
    throw new Error('network');
  });
  const steer = { ...spec().steer!, send };
  updateChildDraft(draft, { text: 'private' });
  await sendChildGuidance(draft, steer, 'Unknown');
  await sendChildGuidance(draft, steer, 'Unknown');
  expect(send).toHaveBeenCalledOnce();
  expect(childDraftStore.state.get(childDraftKey(draft))?.draft).toMatchObject({
    held: 'private',
    text: '',
    notice: 'Unknown',
  });
  updateChildDraft(draft, { held: undefined, text: 'again' });
  const pending = sendChildGuidance(draft, steer, 'Unknown');
  markHostAuthOwnerChanged();
  await pending;
  expect(childDraftStore.state.size).toBe(0);
});
it('allows readable YAML steps under interactive owner authority and purges revoked session folds', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const release = vi.fn();
  const stepSpec = spec();
  stepSpec.source = { kind: 'session', sessionId: child };
  stepSpec.steer!.draftTarget = { ...target, kind: 'yaml-step' };
  sessionStoreFor(child).setState(() => ({
    ...initialSessionState,
    entries: [{ kind: 'user', id: 'step', text: 'step content' }],
  }));
  try {
    await act(async () =>
      root.render(<ChildConversation ownerSessionId={owner} spec={stepSpec} watch={() => release} />),
    );
    expect(host.querySelector('textarea')).not.toBeNull();
    expect(host.textContent).toContain('step content');
    await act(async () => applySessionInteractions({ [owner]: false }));
    expect(host.querySelector('textarea')).toBeNull();
    expect(host.textContent).toContain('step content');
    await act(async () => applySessionsSnapshot({ sessions: [{ id: owner, createdAt: '2026', attach: 'attached' }] }));
    expect(host.textContent).not.toContain('step content');
    expect(release).toHaveBeenCalled();
    expect(sessionStoreFor(child).state.entries).toEqual([]);
  } finally {
    act(() => root.unmount());
  }
});

it('routes Quote only to the child, locks the unfocused window and guards composing Enter', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const team = spec();
  const send = vi.fn(async () => ({ status: 'delivered' as const }));
  team.steer!.send = send;
  const show = async (focused: boolean) =>
    act(async () =>
      root.render(<ChildConversation ownerSessionId={owner} spec={team} watch={watch} focused={focused} />),
    );
  try {
    await show(false);
    expect(host.querySelector('textarea')?.disabled).toBe(true);
    expect(host.querySelector('[data-testid="entry-quote"]')).toBeNull();
    await show(true);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="entry-quote"]')!.click());
    const field = host.querySelector('textarea')!;
    expect(field.value).toBe('> inspect this\n');
    const enter = (options: KeyboardEventInit = {}) =>
      act(async () => {
        field.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', ...options }));
      });
    await enter({ isComposing: true });
    await enter({ shiftKey: true });
    expect(send).not.toHaveBeenCalled();
    await enter();
    expect(send).toHaveBeenCalledExactlyOnceWith('> inspect this\n');
    expect(field.value).toBe('');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('retains rejected drafts, blocks mismatched targets and does not retry a conflict', async () => {
  const draft = scope();
  updateChildDraft(draft, { text: 'guide' });
  const send = vi.fn<NonNullable<ChildConversationSpec['steer']>['send']>();
  const steer = { ...spec().steer!, send };
  await sendChildGuidance(draft, { ...steer, draftTarget: { ...target, key: 'replacement' } }, 'Unknown');
  expect(send).not.toHaveBeenCalled();
  send
    .mockResolvedValueOnce({ status: 'rejected', error: 'Busy' })
    .mockResolvedValueOnce({ status: 'conflict', error: 'Stale', code: 'step_changed', requiresRefresh: true });
  await sendChildGuidance(draft, steer, 'Unknown');
  expect(childDraftStore.state.get(childDraftKey(draft))?.draft).toMatchObject({ text: 'guide', notice: 'Busy' });
  await sendChildGuidance(draft, steer, 'Unknown');
  await sendChildGuidance(draft, steer, 'Unknown');
  expect(send).toHaveBeenCalledTimes(2);
  expect(childDraftStore.state.get(childDraftKey(draft))?.draft).toMatchObject({
    text: 'guide',
    notice: 'Stale',
    conflict: true,
  });
});
