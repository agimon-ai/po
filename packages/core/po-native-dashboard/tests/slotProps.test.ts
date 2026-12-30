import { defineNativePlugin, type SlotDeclaration, type WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  activateWebPluginSession,
  installSessionWebPlugins,
  resetWebPlugins,
  dropTransientTabs,
  findTransientTab,
  transientTabsStore,
  sessionModes,
} from '@agimon-ai/po-web-dashboard/core';
import { isValidElement, type ReactElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import {
  nativeComposerMessage,
  nativeSlotProps,
  PASTED_IMAGE_SOURCE,
  PICKED_IMAGE_SOURCE,
  stageNativeCapture,
  uploadedFileContext,
} from '../src/components/slotProps';

it('passes the host-owned MCP App slot through without rebinding its session', () => {
  const renderMcpApp = vi.fn().mockReturnValue(null);
  const props = nativeSlotProps('owner-session', {}, vi.fn(), undefined, { renderMcpApp });
  expect(props.renderMcpApp).toBe(renderMcpApp);
  void props.renderMcpApp?.({ key: 'call', toolCallId: 'call' });
  expect(renderMcpApp).toHaveBeenCalledWith({ key: 'call', toolCallId: 'call' });
});

function Fill() {
  return null;
}

/** The fills a slot rendered, each unwrapped from the boundary that keeps a throwing fill to itself. */
function renderedFills(node: unknown): ReactElement<WebPluginSlotProps>[] {
  return (node as ReactElement<{ children: (failed: boolean) => ReactElement<WebPluginSlotProps> }>[]).map((boundary) =>
    boundary.props.children(false),
  );
}

afterEach(() => {
  resetWebPlugins();
  vi.restoreAllMocks();
});

it('passes session mode activation to native slots and refreshes it on the next render', () => {
  const active = vi.spyOn(sessionModes, 'active').mockReturnValue(['help']);
  const props = nativeSlotProps('owner', {}, vi.fn());
  expect(active).toHaveBeenCalledWith('owner');
  expect(props.activeModes).toEqual(['help']);

  active.mockReturnValue([]);
  expect(nativeSlotProps('owner', {}, vi.fn()).activeModes).toEqual([]);
  active.mockReturnValue(['review']);
  expect(nativeSlotProps('child', {}, vi.fn()).activeModes).toEqual(['review']);
  expect(active).toHaveBeenLastCalledWith('child');
});

it('native fills receive working nested slots and typed slot data from the shared host', () => {
  const data: SlotDeclaration<{ label: string }> = {
    slot: 'owner.data',
    parse: (value) => (typeof value === 'string' ? { label: value } : null),
  };
  installSessionWebPlugins('session', [
    defineNativePlugin({
      id: 'owner',
      slots: [{ slot: 'owner.items' }, data],
      fills: [
        { slot: 'owner.items', id: 'child', component: Fill },
        { slot: 'owner.data', id: 'label', data: 'hello' },
      ],
    }),
  ]);
  activateWebPluginSession('session');
  const open = vi.fn();
  const props = nativeSlotProps('session', { mode: 'plan' }, open);
  const slot = props.renderSlot('owner.items') as ReactElement[];
  expect(slot).toHaveLength(1);
  expect(slot[0]?.key).toEqual(expect.stringMatching(/^session:owner\.items:owner:child:\d+$/u));
  const rendered = renderedFills(slot);
  expect(isValidElement(rendered[0])).toBe(true);
  expect(rendered[0]?.type).toBe(Fill);
  expect(rendered[0]?.props.sessionId).toBe('session');
  expect(rendered[0]?.props.statuses).toEqual({ mode: 'plan' });
  expect(rendered[0]?.props.slotData(data)).toEqual([
    { pluginId: 'owner', id: 'label', order: 1000, data: { label: 'hello' } },
  ]);
  rendered[0]?.props.openTab('details');
  expect(open).toHaveBeenCalledWith('details');
  expect(props.renderSlot('missing')).toEqual([]);
});

it('binds once-only transient lifecycles and late navigation to the source session', () => {
  const open = vi.fn();
  const onOpen = vi.fn();
  const onClose = vi.fn();
  const source = nativeSlotProps('owner', {}, open);
  activateWebPluginSession('other');
  source.openTransientTab({ id: 'detail', label: 'Detail', panel: Fill, onOpen, onClose, retainComposer: true });
  source.openTransientTab({ id: 'detail', label: 'Replacement', panel: () => null });
  expect(onOpen).toHaveBeenCalledExactlyOnceWith('owner');
  expect(open).toHaveBeenLastCalledWith('detail');
  expect(findTransientTab(transientTabsStore.state, 'owner', 'detail')?.panel).toBe(Fill);
  expect(findTransientTab(transientTabsStore.state, 'other', 'detail')).toBeUndefined();
  source.retargetTransientTab?.('detail', {
    presentation: 'childConversation',
    targetSessionId: 'step',
    retainComposer: false,
  });
  source.updateTransientTabLabel?.('detail', 'Review #8f21');
  expect(findTransientTab(transientTabsStore.state, 'owner', 'detail')).toMatchObject({
    presentation: 'childConversation',
    targetSessionId: 'step',
    retainComposer: false,
    label: 'Review #8f21',
  });
  source.retargetTransientTab?.('detail', { presentation: null, targetSessionId: null });
  expect(findTransientTab(transientTabsStore.state, 'owner', 'detail')?.presentation).toBeUndefined();
  source.closeTransientTab('detail');
  dropTransientTabs('owner');
  expect(onClose).toHaveBeenCalledExactlyOnceWith('owner');
  expect(open).toHaveBeenLastCalledWith(null);
});

it('forwards context and transcript adapters unchanged through nested fills', () => {
  installSessionWebPlugins('owner', [
    defineNativePlugin({
      id: 'plugin',
      slots: [{ slot: 'plugin.nested' }],
      fills: [{ slot: 'plugin.nested', id: 'child', component: Fill }],
    }),
  ]);
  activateWebPluginSession('owner');
  const attachComposerContext = vi.fn();
  const attachComposerCapture = vi.fn();
  const openSession = vi.fn();
  const nativeSaveFile = vi.fn();
  const renderChildConversation = vi.fn(() => 'child');
  const holdSessionChannels = vi.fn(() => vi.fn());
  const resolveSessionLiveStatus = vi.fn(() => undefined);
  const renderThread = vi.fn(() => 'thread');
  const renderSessionTranscript = vi.fn(() => 'transcript');
  const host = nativeSlotProps('owner', {}, vi.fn(), vi.fn(), {
    openSession,
    attachComposerContext,
    attachComposerCapture,
    renderThread,
    renderChildConversation,
    holdSessionChannels,
    resolveSessionLiveStatus,
    nativeSaveFile,
    renderSessionTranscript,
  });
  activateWebPluginSession('unrelated');
  const child = renderedFills(host.renderSlot('plugin.nested'))[0]!;
  const context = { kind: 'work-item', source: 'owner', id: 'item', label: 'Item', content: 'Item context' };
  expect(child.props.renderChildConversation).toBe(renderChildConversation);
  expect(child.props.resolveSessionLiveStatus).toBe(resolveSessionLiveStatus);
  expect(child.props.holdSessionChannels).toBe(holdSessionChannels);
  child.props.openSession?.('child-session');
  expect(openSession).toHaveBeenCalledWith('child-session');
  child.props.attachComposerContext(context);
  expect(attachComposerContext).toHaveBeenCalledWith(context);
  const capture = { data: 'image', mimeType: 'image/png' as const, context };
  child.props.attachComposerCapture(capture);
  expect(attachComposerCapture).toHaveBeenCalledWith(capture);
  expect(child.props.renderThread('child', { limit: 2 })).toBe('thread');
  expect(child.props.renderSessionTranscript?.('target')).toBe('transcript');
  expect(child.props.nativeSaveFile).toBe(nativeSaveFile);
});

it('reads retained context at send time while keeping slash, invalid and failing reads safe', () => {
  const item = { kind: 'work-item', source: 'owner', id: 'item', label: 'Item\nname', content: ' Context ' };
  const read = vi.fn(() => item);
  expect(nativeComposerMessage('Hello', 'source', [], read)).toBe(
    'Hello\n\nReferenced context "Item name":\n\nContext',
  );
  expect(read).toHaveBeenCalledWith('source');
  expect(nativeComposerMessage('/command', 'source', [item], read)).toBe('/command');
  expect(read).toHaveBeenCalledOnce();
  expect(nativeComposerMessage('Hello', 'source', [], () => ({ ...item, id: '' }))).toBe('Hello');
  expect(nativeComposerMessage('Hello', 'source', [], () => ({ ...item, content: 'x'.repeat(101 * 1024) }))).toBe(
    'Hello',
  );
  expect(
    nativeComposerMessage('Hello', 'source', [], () => {
      throw new Error('context bug');
    }),
  ).toBe('Hello');
});

it('stages only real image captures atomically with context and enforces attachment budgets', () => {
  const capture = {
    mimeType: 'image/png' as const,
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS1sAAAAASUVORK5CYII=',
    context: { kind: 'capture', source: 'preview', id: 'image', label: 'Preview', content: 'Review this' },
  };
  const staged = stageNativeCapture([], [], capture);
  expect(staged).toEqual([capture]);
  expect(() => stageNativeCapture(staged, [], { ...capture, data: btoa('<svg/>') })).toThrow('valid PNG or JPEG');
  expect(staged).toEqual([capture]);
  expect(() => stageNativeCapture([capture, capture, capture, capture], [], capture)).toThrow('budget');
  expect(() => stageNativeCapture(staged, [{ ...capture.context, content: 'x'.repeat(200 * 1024) }], capture)).toThrow(
    'budget',
  );
});

it('stages clipboard pastes past the capture pixel cap but not past the 10 MB image limit', () => {
  const header = new Uint8Array(33);
  header.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
  new DataView(header.buffer).setUint32(16, 3000);
  new DataView(header.buffer).setUint32(20, 3000);
  const capture = {
    mimeType: 'image/png' as const,
    data: btoa(String.fromCharCode(...header)),
    context: { kind: 'image', source: 'preview', id: 'paste', label: 'Pasted image', content: 'Pasted' },
  };
  expect(() => stageNativeCapture([], [], capture)).toThrow('valid PNG or JPEG');
  const pasted = { ...capture, context: { ...capture.context, source: PASTED_IMAGE_SOURCE } };
  expect(stageNativeCapture([], [], pasted)).toEqual([pasted]);
  expect(() => stageNativeCapture([], [], { ...pasted, data: 'A'.repeat(14 * 1024 * 1024) })).toThrow('10 MB');
  const picked = { ...capture, context: { ...capture.context, source: PICKED_IMAGE_SOURCE } };
  expect(stageNativeCapture([], [], picked)).toEqual([picked]);
});

it('words an uploaded file as web does and sends it with the message', () => {
  const item = uploadedFileContext('a\nb.pdf', { path: '/tmp/ab.pdf', mimeType: 'application/pdf', size: 3 });
  expect(item.label).toBe('a b.pdf');
  expect(nativeComposerMessage('read it', 's1', [item])).toBe(
    'read it\n\nReferenced context "a b.pdf":\n\nAttached file "a b.pdf" (application/pdf, 3 bytes) saved at /tmp/ab.pdf. To send it to a tool\'s file parameter, pass {"path": "/tmp/ab.pdf"}.',
  );
});
