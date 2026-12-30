// @vitest-environment jsdom
import { slotPropsFixture, toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { STOP_ACK_TIMEOUT_MS } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/backgroundScriptsFeed';
import {
  backgroundScripts,
  backgroundScriptsChannel,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/backgroundScriptsStore';
import { BackgroundScriptsSection } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/BackgroundScriptsSection';
import { ScriptsPanelSection } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/ScriptsPanelSection';
import { ExecToolCard } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/ExecToolCard';

const domClient = 'react-dom/client';
const {
  createRoot,
}: {
  createRoot(container: Element): { render(children: ReactNode): void; unmount(): void };
} = await import(domClient);

async function mountNode(element: ReactNode) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(element));
  const find = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  return {
    container,
    find,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  backgroundScripts.reset();
});

describe('BackgroundScriptsSection and ScriptsPanelSection', () => {
  it('renders inspectable rows as inspector openers with call subtitles, preserves legacy Stop, gates canInteract, and wraps stop-retry', async () => {
    vi.useFakeTimers();
    const now = Date.parse('2026-12-07T12:00:00.000Z');
    vi.setSystemTime(now);
    backgroundScriptsChannel.apply('s1', {
      scripts: [
        {
          id: 'bg-inspect',
          label: '// Crawl docs',
          startedAt: new Date(now - 120_000).toISOString(),
          status: 'running',
          callsCount: 3,
          lastCall: 'logsink.search',
          inspectable: true,
        },
        {
          id: 'bg-legacy',
          label: '// Legacy job',
          startedAt: new Date(now - 60_000).toISOString(),
          status: 'running',
        },
      ],
      recent: [],
    });

    const openTransientTab = vi.fn();
    const sendSessionFrame = vi.fn();
    const fixture = slotPropsFixture({ sessionId: 's1' });
    const view = await mountNode(
      <BackgroundScriptsSection
        {...fixture.props}
        openTransientTab={openTransientTab}
        sendSessionFrame={sendSessionFrame}
      />,
    );
    try {
      expect(view.find('activity-background-script-open-bg-inspect')).not.toBeNull();
      expect(view.find('activity-background-script-open-bg-legacy')).toBeNull();
      expect(view.find('activity-background-script-bg-inspect')?.textContent).toContain('3 calls · logsink.search');
      expect(view.find('activity-background-script-stop-bg-legacy')).not.toBeNull();

      await act(async () => view.find('activity-background-script-open-bg-inspect')!.click());
      expect(openTransientTab).toHaveBeenCalledWith(expect.objectContaining({ id: 'codemode-script-bg-inspect' }));

      // Click Stop on upgraded host, advance past 5s without stopping: true ack -> wrapped retry UI appears
      await act(async () => view.find('activity-background-script-stop-bg-inspect')!.click());
      expect(sendSessionFrame).toHaveBeenCalledWith('s1', {
        type: 'prompt',
        message: '/background-scripts-stop bg-inspect',
      });
      await act(async () => vi.advanceTimersByTimeAsync(STOP_ACK_TIMEOUT_MS + 20));
      expect(view.find('activity-background-script-retry-bg-inspect')?.textContent).toContain('Could not stop');
      expect(view.find('activity-background-script-stop-bg-inspect')?.textContent).toContain('Try again');
    } finally {
      await view.unmount();
    }

    // View-only actor hides Stop while preserving inspectable opener
    const viewOnlyFixture = slotPropsFixture({ sessionId: 's1', canInteract: false });
    const viewOnly = await mountNode(<BackgroundScriptsSection {...viewOnlyFixture.props} />);
    try {
      expect(viewOnly.find('activity-background-script-open-bg-inspect')).not.toBeNull();
      expect(viewOnly.find('activity-background-script-stop-bg-inspect')).toBeNull();
      expect(viewOnly.find('activity-background-script-stop-bg-legacy')).toBeNull();
    } finally {
      await viewOnly.unmount();
    }
  });

  it('renders ScriptsPanelSection with collapsed Recent scripts disclosure and collapses to null when empty', async () => {
    const now = Date.parse('2026-12-07T12:00:00.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const fixture = slotPropsFixture({ sessionId: 's1' });
    const emptyView = await mountNode(<ScriptsPanelSection {...fixture.props} />);
    try {
      expect(emptyView.find('scripts-panel-section')).toBeNull();
    } finally {
      await emptyView.unmount();
    }

    backgroundScriptsChannel.apply('s1', {
      scripts: [
        {
          id: 'bg-live',
          label: '// Live crawler',
          startedAt: new Date(now - 60_000).toISOString(),
          status: 'running',
          callsCount: 2,
          lastCall: 'browser.navigate',
          inspectable: true,
        },
      ],
      recent: [
        {
          id: 'bg-done',
          label: '// Finished check',
          startedAt: new Date(now - 180_000).toISOString(),
          endedAt: new Date(now - 120_000).toISOString(),
          expiresAt: new Date(now + 480_000).toISOString(),
          outcome: 'completed',
          callsCount: 4,
          inspectable: true,
        },
      ],
    });
    const openTransientTab = vi.fn();
    const view = await mountNode(<ScriptsPanelSection {...fixture.props} openTransientTab={openTransientTab} />);
    try {
      expect(view.find('scripts-panel-live-bg-live')).not.toBeNull();
      const toggle = view.find('scripts-panel-recent-toggle');
      expect(toggle?.getAttribute('aria-expanded')).toBe('false');
      expect(view.find('scripts-panel-recent-list')).toBeNull();

      await act(async () => toggle!.click());
      expect(toggle?.getAttribute('aria-expanded')).toBe('true');
      const recentBtn = view.find('scripts-panel-recent-bg-done');
      expect(recentBtn?.textContent).toContain('Completed');
      await act(async () => recentBtn!.click());
      expect(openTransientTab).toHaveBeenCalledWith(expect.objectContaining({ id: 'codemode-script-bg-done' }));
    } finally {
      await view.unmount();
    }
  });
});

describe('ExecToolCard detached reconciliation and permission gating', () => {
  it('reconciles live, legacy live, retained completed, approval-pending, expired, and view-only states', async () => {
    vi.useFakeTimers();
    const now = Date.parse('2026-12-07T12:00:00.000Z');
    vi.setSystemTime(now);
    backgroundScriptsChannel.apply('s1', {
      scripts: [
        {
          id: 'live-inspect',
          label: '// Live inspectable',
          startedAt: new Date(now - 60_000).toISOString(),
          status: 'running',
          inspectable: true,
        },
        {
          id: 'live-legacy',
          label: '// Legacy live',
          startedAt: new Date(now - 60_000).toISOString(),
          status: 'running',
        },
      ],
      recent: [
        {
          id: 'rec-ok',
          label: '// Done',
          startedAt: new Date(now - 120_000).toISOString(),
          endedAt: new Date(now - 30_000).toISOString(),
          expiresAt: new Date(now + 570_000).toISOString(),
          outcome: 'completed',
          callsCount: 2,
          inspectable: true,
        },
        {
          id: 'rec-appr',
          label: '// Needs approval',
          startedAt: new Date(now - 120_000).toISOString(),
          endedAt: new Date(now - 30_000).toISOString(),
          expiresAt: new Date(now + 570_000).toISOString(),
          outcome: 'approval-pending',
          callsCount: 1,
          inspectable: true,
        },
      ],
    });

    const makeCard = (id: string, canInteract = true) => {
      const openTransientTab = vi.fn();
      const fixture = toolMessagePropsFixture({
        toolName: 'exec',
        sessionId: 's1',
        canInteract,
        args: { code: `// script ${id}` },
        result: { content: [{ type: 'text', text: JSON.stringify({ id }) }], details: { id } },
      });
      return { props: { ...fixture.props, openTransientTab }, openTransientTab };
    };

    // 1. Live inspectable -> Stop + Open inspector
    const live = makeCard('live-inspect', true);
    const liveView = await mountNode(<ExecToolCard {...live.props} />);
    try {
      expect(liveView.find('exec-stop')).not.toBeNull();
      expect(liveView.find('exec-open-inspector')).not.toBeNull();
      await act(async () => liveView.find('exec-open-inspector')!.click());
      expect(live.openTransientTab).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'codemode-script-live-inspect' }),
      );
    } finally {
      await liveView.unmount();
    }

    // 2. Legacy live -> Stop preserved, NO Open inspector
    const legacy = makeCard('live-legacy', true);
    const legacyView = await mountNode(<ExecToolCard {...legacy.props} />);
    try {
      expect(legacyView.find('exec-stop')).not.toBeNull();
      expect(legacyView.find('exec-open-inspector')).toBeNull();
    } finally {
      await legacyView.unmount();
    }

    // 3. Retained completed -> Completed badge, NO Stop, Open inspector shown
    const completed = makeCard('rec-ok', true);
    const completedView = await mountNode(<ExecToolCard {...completed.props} />);
    try {
      expect(completedView.container.textContent).toContain('Completed');
      expect(completedView.find('exec-stop')).toBeNull();
      expect(completedView.find('exec-open-inspector')).not.toBeNull();
    } finally {
      await completedView.unmount();
    }

    // 4. Retained approval-pending -> Sent for approval badge + Open inspector
    const appr = makeCard('rec-appr', true);
    const apprView = await mountNode(<ExecToolCard {...appr.props} />);
    try {
      expect(apprView.container.textContent).toContain('Sent for approval');
      expect(apprView.find('exec-open-inspector')).not.toBeNull();
    } finally {
      await apprView.unmount();
    }

    // 5. Expired -> Moved to background, NO Stop, NO Open inspector
    const expired = makeCard('missing-id', true);
    const expiredView = await mountNode(<ExecToolCard {...expired.props} />);
    try {
      expect(expiredView.container.textContent).toContain('Moved to background');
      expect(expiredView.find('exec-stop')).toBeNull();
      expect(expiredView.find('exec-open-inspector')).toBeNull();
    } finally {
      await expiredView.unmount();
    }

    // 6. View-only live inspectable -> NO Stop, Open inspector preserved
    const viewOnly = makeCard('live-inspect', false);
    const viewOnlyView = await mountNode(<ExecToolCard {...viewOnly.props} />);
    try {
      expect(viewOnlyView.find('exec-stop')).toBeNull();
      expect(viewOnlyView.find('exec-open-inspector')).not.toBeNull();
    } finally {
      await viewOnlyView.unmount();
    }
  });
});
