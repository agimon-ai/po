// @vitest-environment jsdom
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { FocusedDeskPanel } from '../../src/extensions/(frontend)/template/_components/FocusedDeskPanel';

vi.mock('@tanstack/react-router', () => ({ useBlocker: vi.fn() }));
vi.mock('@agimon-ai/po-web-dashboard', async () => {
  const { Store } = await import('@tanstack/react-store');
  return {
    HOST_SLOTS: { composerActions: 'actions', conversationStrip: 'strip' },
    uiStore: new Store({}),
    transientTabsStore: new Store({}),
    findTransientTab: vi.fn(),
    dockTabFor: vi.fn(),
    useActiveSession: vi.fn(),
    usePluginSlotProps: vi.fn(),
    useComposerState: () => ({ attachments: [] }),
    webTabs: () => [],
  };
});
vi.mock('@agimon-ai/po-web-dashboard/views', () => ({
  SelectionBar: () => null,
  SessionSettings: () => null,
  ActivityDock: () => null,
  ConversationStripBar: () => null,
  Composer: ({ composerActionsExternal }: { composerActionsExternal?: boolean }) =>
    composerActionsExternal ? <textarea /> : <button>Duplicate fill</button>,
  PluginSurface: ({
    slot,
    sessionId,
    insertDraftAtCaret,
  }: {
    slot: string;
    sessionId: string;
    insertDraftAtCaret?: boolean;
  }) =>
    slot === 'actions' && (
      <>
        <button data-session={sessionId} data-caret={insertDraftAtCaret}>
          Dictate
        </button>
        <button>Other fill</button>
      </>
    ),
}));
vi.mock('../../src/extensions/(frontend)/template/_components/DeskTabs', () => ({ DeskTabs: () => null }));
vi.mock('../../src/extensions/(frontend)/template/_components/HudLines', () => ({ HudLines: () => null }));

it('keeps one set of composer actions before the session name across expansion and remounts on session change', () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const host = document.createElement('div');
  const root = createRoot(host);
  const render = (id: string, tabId?: string) =>
    flushSync(() => root.render(<FocusedDeskPanel id={id} name={id} tabId={tabId} onBack={vi.fn()} />));
  try {
    render('one');
    const mic = host.querySelector('footer [data-session="one"][data-caret=true]');
    expect(mic).not.toBeNull();
    expect(host.querySelector('footer h1')?.previousElementSibling?.textContent).toBe('DictateOther fill');
    expect(host.textContent).not.toContain('Duplicate fill');
    flushSync(() => host.querySelector<HTMLButtonElement>('footer [aria-label="Expand"]')?.click());
    expect(host.querySelector('footer [aria-label="Collapse"]')).not.toBeNull();
    expect(host.querySelector('[data-session]')).toBe(mic);
    expect(host.textContent).not.toContain('Duplicate fill');
    render('two');
    expect(host.querySelector('[data-session="two"]')).not.toBeNull();
    expect(host.contains(mic)).toBe(false);
    render('two', 'missing');
    expect(host.querySelector('[data-session]')).toBeNull();
  } finally {
    flushSync(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
