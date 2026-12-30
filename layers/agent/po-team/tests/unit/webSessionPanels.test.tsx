// @vitest-environment jsdom
import { bindPanelReads, bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { Dialog } from '@agimon-ai/po-web-components';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { browserTransport } from '@agimon-ai/po-web-security/browser';
import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AgentLauncherView } from '../../src/extensions/workspaces/sessions/(frontend)/_components/AgentLauncherView';
import {
  AgentThreadPanel,
  agentThreadTab,
  subagentOpenRunAction,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/AgentThreadPanel';
import { SubagentsPanel } from '../../src/extensions/workspaces/sessions/(frontend)/_components/SubagentsPanel';
import { formatTokens } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/format';
import { subagents } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/subagentsStore';
import { AgentsActivitySection } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/AgentsActivitySection';
import type { SubagentCatalogAgent, SubagentRun } from '../../src/types/webSubagents';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(element: ReturnType<typeof createElement>): HTMLDivElement {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(element));
  return host;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  subagents.reset();
});

const AGENT: SubagentCatalogAgent = {
  name: 'po-reviewer',
  source: 'project',
  description: 'Review code changes.',
  filePath: '.po/agents/po-reviewer.md',
  fallbackModels: [],
  tools: ['read'],
  skills: [],
  extensions: [],
  defaultContext: 'fresh',
};

const run = (overrides: Partial<SubagentRun> & Pick<SubagentRun, 'runId' | 'agent' | 'state'>): SubagentRun => ({
  rawState: overrides.state,
  task: 'Check the diff',
  cwd: '/w',
  startedAt: Date.now() - 60_000,
  lastUpdate: Date.now(),
  tail: [],
  ...overrides,
});

describe('AgentLauncherView', () => {
  it('requires a non-blank task before enabling Start run and calls onRetry on load error', async () => {
    const onLaunch = vi.fn().mockResolvedValue(undefined);
    const onRetry = vi.fn();
    mount(
      createElement(
        Dialog,
        { open: true, onOpenChange: vi.fn() },
        createElement(AgentLauncherView, {
          agents: [AGENT],
          models: ['anthropic/claude-sonnet-4-5'],
          onClose: vi.fn(),
          onLaunch,
        }),
      ),
    );

    const start = () =>
      Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Start run');
    expect(start()?.disabled).toBe(true);

    const textarea = document.body.querySelector('textarea')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => {
      setValue.call(textarea, '   ');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(start()?.disabled).toBe(true);

    act(() => {
      setValue.call(textarea, 'Audit the settings page');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(start()?.disabled).toBe(false);

    await act(async () => {
      start()!.click();
    });
    expect(onLaunch).toHaveBeenCalledWith(
      expect.objectContaining({ agent: 'po-reviewer', task: 'Audit the settings page' }),
    );

    act(() =>
      root!.render(
        createElement(
          Dialog,
          { open: true, onOpenChange: vi.fn() },
          createElement(AgentLauncherView, {
            agents: [],
            models: [],
            warning: 'Catalog offline',
            onRetry,
            onClose: vi.fn(),
            onLaunch,
          }),
        ),
      ),
    );
    const retry = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Retry');
    expect(retry).toBeDefined();
    act(() => retry!.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe('AgentThreadPanel', () => {
  it('labels generated agent tabs with the same name and role as the activity row', () => {
    const tab = agentThreadTab(
      run({ runId: '1570', state: 'running', agent: 'po-developer', identity: 'yara-po-developer-1' }),
    );
    expect(tab.label).toBe('Yara · po-developer');
    expect(tab.id).toBe('subagents-run-1570');
  });

  it('updates delegated evidence, only hands off a safe draft once for writable failed runs, and keeps the thread accessible', async () => {
    const sessionId = 'task-origin';
    const returnTab = { id: 't', label: 'Tasks', panel: () => null };
    const row = run({ runId: 'r7', agent: 'reviewer', state: 'running', tail: ['Started'], currentTool: 'Reading' });
    const taskContext = { taskRef: '#7', title: 'Check access', followUpDraft: 'Review #7.' };
    subagents.update(sessionId, (cur) => ({ ...cur, loaded: true, runs: [row] }));
    const result = await subagentOpenRunAction.resolveRun!(
      { sessionId, runId: row.runId, returnTab, taskContext },
      new AbortController().signal,
    );
    if (result.state !== 'available') throw new Error('Expected resolved run');
    expect(result.tab).toMatchObject({ id: 'subagents-task-run-r7', replaceOnOpen: true });
    const handoffComposerDraft = vi.fn();
    const openTransientTab = vi.fn();
    const props = {
      ...slotPropsFixture({ sessionId, thread: () => createElement('div', null, 'transcript') }).props,
      openTransientTab,
      canInteract: true,
      handoffComposerDraft,
    };
    const el = mount(createElement(result.tab.panel, props));
    expect(el.textContent).toContain('Task #7 · In progress');
    expect(el.textContent).toContain('Started');
    expect(el.textContent).toContain('Reading');
    expect(el.textContent).not.toContain('Draft follow-up');
    act(() =>
      subagents.update(sessionId, (cur) => ({
        ...cur,
        runs: [{ ...row, promptWithheld: true, error: 'secret', state: 'failed' }],
      })),
    );
    expect(el.textContent).toContain('Run failed');
    expect(el.textContent).not.toMatch(/secret|Check the diff|Started/);
    act(() => root!.render(createElement(result.tab.panel, { ...props, canInteract: false })));
    expect(el.textContent).not.toContain('Draft follow-up');
    act(() => root!.render(createElement(result.tab.panel, props)));
    const button = (text: string) =>
      Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.includes(text))!;
    act(() => {
      button('Draft follow-up').click();
      button('Draft follow-up').click();
    });
    expect(handoffComposerDraft).toHaveBeenCalledExactlyOnceWith('Review #7.');
    act(() => el.querySelector<HTMLButtonElement>('[aria-label="Back to task"]')!.click());
    expect(openTransientTab).toHaveBeenCalledWith(returnTab);
    act(() => button('Open conversation').click());
    expect(el.textContent).toContain('transcript');
  });
  it('keeps a resolved tab in its own session and returns to the original task stack', async () => {
    const sessionId = 'origin';
    const returnTab = { id: 'task-7', label: 'Task #7', panel: () => null };
    const row = run({ runId: 'r-7', agent: 'reviewer', state: 'failed', error: 'failed', promptWithheld: true });
    subagents.update(sessionId, (cur) => ({ ...cur, loaded: true, runs: [row] }));
    const result = await subagentOpenRunAction.resolveRun!(
      { sessionId, runId: row.runId, returnTab },
      new AbortController().signal,
    );
    if (result.state !== 'available') throw new Error('Expected a run tab');
    const openTransientTab = vi.fn();
    const props = { ...slotPropsFixture({ sessionId }).props, openTransientTab };
    const el = mount(createElement(result.tab.panel, props));
    const back = el.querySelector<HTMLButtonElement>('[data-testid="agent-thread-back"]');
    expect(back?.textContent).toContain('Task #7');
    act(() => back!.click());
    expect(openTransientTab).toHaveBeenCalledWith(returnTab);
    act(() => root!.render(createElement(result.tab.panel, { ...props, sessionId: 'other' })));
    expect(el.textContent).toBe('');
  });
  it('waits for loaded before showing gone, opens fleet from All agents, and toggles Run details', () => {
    const openTransientTab = vi.fn();
    const fixture = slotPropsFixture({ sessionId: 's-thread', thread: () => createElement('div', null, 'transcript') });
    const el = mount(createElement(AgentThreadPanel, { ...fixture.props, openTransientTab, runId: 'r-1' }));

    // Before first fleet payload arrives, should show loading rather than gone.
    expect(el.textContent).not.toContain('no longer listed');

    act(() => {
      subagents.update('s-thread', (cur) => ({ ...cur, loaded: true, runs: [] }));
    });
    expect(el.textContent).toContain('no longer listed');

    act(() => {
      subagents.update('s-thread', (cur) => ({
        ...cur,
        loaded: true,
        runs: [run({ runId: 'r-1', agent: 'reviewer', state: 'running', model: 'm-1', tokens: 1200 })],
      }));
    });
    expect(el.textContent).not.toContain('no longer listed');

    expect(el.textContent).toContain('transcript');
    const showThread = (surfaceVisible: boolean) =>
      act(() =>
        root!.render(
          createElement(AgentThreadPanel, {
            ...fixture.props,
            openTransientTab,
            runId: 'r-1',
            surfaceVisible,
          }),
        ),
      );
    showThread(false);
    expect(el.textContent).not.toContain('transcript');
    showThread(true);
    expect(el.textContent).toContain('transcript');
    const detailsToggle = Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.includes('Run details'));
    expect(detailsToggle?.getAttribute('aria-expanded')).toBe('false');
    act(() => detailsToggle!.click());
    expect(detailsToggle?.getAttribute('aria-expanded')).toBe('true');
    // Run details open in a sheet portalled to the body, not inline under the thread.
    const sheet = document.body.querySelector('[data-testid="run-info"]');
    expect(sheet?.textContent).toContain('Prompt');
    expect(el.contains(sheet)).toBe(false);
    act(() => sheet!.querySelector<HTMLButtonElement>('[data-slot="sheet-header"] button')!.click());
    expect(detailsToggle?.getAttribute('aria-expanded')).toBe('false');

    const back = Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.includes('All agents'));
    act(() => back!.click());
    expect(openTransientTab).toHaveBeenCalledWith(expect.objectContaining({ id: 'subagents-fleet' }));
  });
});

describe('SubagentsPanel and AgentsActivitySection', () => {
  it('pages a fleet and holds only visible eight-entry previews', () => {
    const observers = new Map<Element, (visible: boolean) => void>();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private readonly notify: (rows: { isIntersecting: boolean }[]) => void) {}
        element?: Element;
        observe(element: Element) {
          this.element = element;
          observers.set(element, (visible) => this.notify([{ isIntersecting: visible }]));
        }
        disconnect() {
          if (this.element) observers.delete(this.element);
        }
      },
    );
    try {
      const held = new Set<string>();
      function Preview({ id }: { id: string }) {
        useEffect(() => {
          held.add(id);
          return () => {
            held.delete(id);
          };
        }, [id]);
        return null;
      }
      subagents.update('many', (cur) => ({
        ...cur,
        loaded: true,
        runs: Array.from({ length: 41 }, (_, i) => run({ runId: 'r' + i, agent: 'reviewer', state: 'done' })),
      }));
      const fixture = slotPropsFixture({
        sessionId: 'many',
        thread: (id, options) => {
          expect(options).toEqual({ limit: 8, compact: true });
          return createElement(Preview, { id });
        },
      });
      const el = mount(createElement(SubagentsPanel, fixture.props));
      const slots = () => el.querySelectorAll('[data-testid="run-stream"]');
      expect(slots()).toHaveLength(12);
      expect(held.size).toBe(0);
      act(() => observers.get(slots()[0]!)!(true));
      expect(held.size).toBe(1);
      act(() => root!.render(createElement(SubagentsPanel, { ...fixture.props, surfaceVisible: false })));
      expect(held.size).toBe(0);
      act(() => root!.render(createElement(SubagentsPanel, fixture.props)));
      expect(held.size).toBe(1);
      for (const count of [24, 36, 41]) {
        const boundary = el.querySelector('[data-testid="subagents-grid"]')!.nextElementSibling!;
        act(() => observers.get(boundary)!(true));
        expect(slots()).toHaveLength(count);
      }
      act(() => {
        observers.get(slots()[0]!)!(false);
        observers.get(slots()[40]!)!(true);
      });
      expect([...held]).toEqual(['r40']);
      act(() => root!.render(null));
      expect(held.size).toBe(0);
      expect(observers.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('loads a full prompt only on opening the selected preview', async () => {
    bindSessionApiWorkspace(() => 'test-workspace');
    const row = run({ runId: 'r-detail', agent: 'reviewer', state: 'done', task: 'Preview…', hasDetail: true });
    const fetch = vi
      .spyOn(browserTransport, 'fetch')
      .mockResolvedValue(Response.json({ runs: [{ ...row, task: 'Complete delegated prompt' }] }));
    try {
      subagents.update('s-fleet', (cur) => ({ ...cur, loaded: true, runs: [row] }));
      mount(createElement(SubagentsPanel, slotPropsFixture({ sessionId: 's-fleet' }).props));
      expect(fetch).not.toHaveBeenCalled();
      await act(async () => {
        subagents.update('s-fleet', (cur) => ({ ...cur, openRunId: 'r-detail' }));
      });
      expect(fetch).toHaveBeenCalledWith(
        '/api/workspaces/test-workspace/sessions/s-fleet/plugins/team/runs?runId=r-detail',
        expect.objectContaining({ cache: 'no-store' }),
      );
      expect(document.body.textContent).toContain('Complete delegated prompt');
    } finally {
      fetch.mockRestore();
      bindSessionApiWorkspace(() => undefined);
    }
  });

  it('honors promptWithheld on cards and exposes Open thread inside the detail sheet', () => {
    subagents.update('s-fleet', (cur) => ({
      ...cur,
      loaded: true,
      openRunId: 'r-secret',
      runs: [
        run({
          runId: 'r-secret',
          agent: 'reviewer',
          state: 'running',
          task: 'TOP SECRET PROMPT',
          promptWithheld: true,
        }),
      ],
    }));
    const fixture = slotPropsFixture({ sessionId: 's-fleet', thread: () => createElement('div', null, 'live') });
    const el = mount(createElement(SubagentsPanel, fixture.props));

    expect(el.textContent).not.toContain('TOP SECRET PROMPT');
    expect(el.textContent).toContain('Withheld');
    const openThread = Array.from(document.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Open thread',
    );
    expect(openThread).toBeDefined();
  });

  it('disables the activity launcher without a session and explains why', () => {
    const el = mount(createElement(AgentsActivitySection, slotPropsFixture({ sessionId: null }).props));
    const launch = el.querySelector<HTMLButtonElement>('[data-testid="activity-agents-launch"]')!;
    expect(launch.disabled).toBe(true);
    expect(launch.title).toBe('Open a session to launch an agent.');
  });

  it('disables launch for a session not confirmed by the hub', () => {
    const el = mount(createElement(AgentsActivitySection, slotPropsFixture({ sessionId: 'unknown' }).props));
    const launch = el.querySelector<HTMLButtonElement>('[data-testid="activity-agents-launch"]')!;
    expect(launch.disabled).toBe(true);
    expect(launch.title).toBe('Agent launch is unavailable in this session.');
  });

  it('reads saved runs without controls or inferred activity and yields to the live fleet', async () => {
    bindSessionApiWorkspace(() => 'test-workspace');
    try {
      const sessionApiTransport = vi.fn().mockResolvedValue(
        Response.json({
          childRunSummaries: [
            { runId: 'a', agent: 'saved' },
            { runId: 'b', state: 'completed' },
          ],
        }),
      );
      const el = mount(
        createElement(AgentsActivitySection, {
          ...slotPropsFixture({ sessionId: 'saved' }).props,
          sessionApiTransport,
        }),
      );
      await act(async () => {});
      expect(sessionApiTransport).toHaveBeenCalledExactlyOnceWith(
        '/api/workspaces/test-workspace/sessions/saved/plugins/team/runs?preview=1',
        expect.objectContaining({ method: 'GET' }),
      );
      expect(el.textContent).toContain('savedunknown');
      expect(el.textContent).toContain('completed');
      expect(el.textContent).not.toContain('running');
      expect(el.querySelector('button')).toBeNull();
      act(() =>
        subagents.update('saved', (cur) => ({
          ...cur,
          loaded: true,
          runs: [run({ runId: 'a', agent: 'live', state: 'running' })],
        })),
      );
      expect(el.textContent).toContain('live');
      expect(el.textContent).not.toContain('saved');
    } finally {
      bindSessionApiWorkspace(() => undefined);
    }
  });

  it('holds before live GET, retains saved runs during handoff and clears on revocation', async () => {
    bindSessionApiWorkspace(() => 'test-workspace');
    let release: (() => void) | undefined;
    try {
      const held = vi.fn(() => vi.fn());
      let finish!: (response: Response) => void;
      const sessionApiTransport = vi
        .fn()
        .mockResolvedValueOnce(Response.json({ childRunSummaries: [{ runId: 'a', agent: 'private' }] }))
        .mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              finish = resolve;
            }),
        );
      const props = {
        ...slotPropsFixture({ sessionId: 'handoff' }).props,
        holdSessionChannelTypes: held,
        sessionApiTransport,
      };
      const el = mount(createElement(AgentsActivitySection, props));
      await act(async () => {});
      act(() => {
        release = bindPanelReads('handoff');
      });
      expect(held.mock.invocationCallOrder[0]).toBeLessThan(sessionApiTransport.mock.invocationCallOrder[1]!);
      expect(el.textContent).toContain('private');
      await act(async () => finish(new Response(null, { status: 403 })));
      expect(el.textContent).not.toContain('private');
    } finally {
      release?.();
      bindSessionApiWorkspace(() => undefined);
    }
  });

  it('discards a late saved response after owner authorization changes', async () => {
    bindSessionApiWorkspace(() => 'test-workspace');
    try {
      let resolve!: (response: Response) => void;
      const pending = new Promise<Response>((done) => {
        resolve = done;
      });
      const sessionApiTransport = vi
        .fn()
        .mockReturnValueOnce(pending)
        .mockResolvedValue(new Response(null, { status: 403 }));
      const props = { ...slotPropsFixture({ sessionId: 'selected' }).props, sessionApiTransport };
      const el = mount(createElement(AgentsActivitySection, { ...props, authGeneration: 'before' }));
      act(() => root!.render(createElement(AgentsActivitySection, { ...props, authGeneration: 'after' })));
      expect(sessionApiTransport.mock.calls[0]![1].signal.aborted).toBe(true);
      await act(async () => resolve(Response.json({ childRunSummaries: [{ runId: 'a', agent: 'private' }] })));
      expect(el.textContent).not.toContain('private');
    } finally {
      bindSessionApiWorkspace(() => undefined);
    }
  });

  it('shows loading until loaded and lists running + failed runs while hiding done runs', () => {
    const fixture = slotPropsFixture({ sessionId: 's-act' });
    const el = mount(
      createElement(AgentsActivitySection, { ...fixture.props, sessionContext: { sessionId: 's-act' } }),
    );
    expect(el.textContent).toContain('Loading agent runs');

    act(() => {
      subagents.update('s-act', (cur) => ({
        ...cur,
        loaded: true,
        runs: [
          run({ runId: 'r-run', agent: 'scaffolding', identity: 'lena-scaffolding-1', state: 'running' }),
          run({ runId: 'r-fail', agent: 'beta', state: 'failed', error: 'boom' }),
          run({ runId: 'r-done', agent: 'gamma', state: 'done' }),
        ],
      }));
    });
    expect(el.querySelector('[data-testid="activity-run-r-run"]')?.textContent).toContain('Lena · scaffolding');
    expect(el.textContent).not.toContain('beta · beta');
    expect(el.textContent).toContain('finish this agent run.');
    expect(el.textContent).not.toContain('boom');
    expect(el.textContent).toContain('beta');
    expect(el.textContent).not.toContain('gamma');
  });

  it('formats token counts compactly', () => {
    expect(formatTokens(950, 'en')).toBe('950');
    expect(formatTokens(12_400, 'en')).toMatch(/12\.4\s*K/i);
    expect(formatTokens(2_104_330, 'en')).toMatch(/2\.1\s*M/i);
  });
});
