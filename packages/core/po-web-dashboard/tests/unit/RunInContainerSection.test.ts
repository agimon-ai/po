import { STEP_UP_HEADER } from '@agimon-ai/po-web-security/browser';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionSummary, WorkspaceSummary } from '../../src/types/hub';
import {
  returnFocusTo,
  RunInContainerSection,
  RunInContainerView,
  type RunInContainerViewProps,
} from '../../src/web/features/settings/RunInContainerSection';
import {
  askRunInContainer,
  cancelRunInContainer,
  confirmRunInContainer,
  loadSandboxProviders,
  retryRunInContainer,
  runInContainerStateOf,
  runInContainerStore,
  runningContainerSessions,
  sandboxProvidersStore,
  selectSandbox,
  type RunInContainerState,
} from '../../src/web/stores/runInContainerStore';
import { applySessionsSnapshot, sessionsStore } from '../../src/web/stores/sessionsStore';
import { applyWorkspacesSnapshot, resetWorkspaces, workspacesStore } from '../../src/web/stores/workspacesStore';

/** Radix portals render nothing on the server, so the dialog shell renders in place and keeps its props for inspection. */
const dialogs = vi.hoisted(() => ({ content: [] as Array<Record<string, unknown>> }));
vi.mock('@agimon-ai/po-web-components', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agimon-ai/po-web-components')>();
  const { createElement: h } = await import('react');
  return {
    ...actual,
    Dialog: ({ children }: { children: ReactNode }) => children,
    DialogContent: (props: Record<string, unknown> & { children: ReactNode }) => {
      dialogs.content.push(props);
      return h('div', { role: 'dialog', 'data-testid': props['data-testid'] }, props.children);
    },
    DialogTitle: ({ children }: { children: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children: ReactNode }) => h('p', null, children),
  };
});
// The real step-up runs a WebAuthn ceremony; this one always signs.
vi.mock('@agimon-ai/po-web-security/browser', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agimon-ai/po-web-security/browser')>();
  return {
    ...actual,
    fetchWithStepUp: (input: string, init?: RequestInit) =>
      actual.fetchWithStepUp(input, init, async () => 'an-assertion'),
  };
});

const WORKSPACE = 'ws-1';
const repository = { id: WORKSPACE, name: 'po', path: '/workspace/po', active: true };
const base: WorkspaceSummary = { id: WORKSPACE, root: '/workspace/po', available: true };

function respond(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function view(props: Partial<RunInContainerViewProps> & { state: RunInContainerState }): string {
  return renderToStaticMarkup(createElement(RunInContainerView, { workspaceName: 'po', ...props }));
}

function section(): string {
  return renderToStaticMarkup(createElement(RunInContainerSection, { repository }));
}

function switchTag(markup: string): string {
  const start = markup.indexOf('data-testid="run-in-container-switch"');
  return markup.slice(markup.lastIndexOf('<button', start), markup.indexOf('>', start) + 1);
}

function session(id: string, patch: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    workspaceId: WORKSPACE,
    name: id,
    cwd: '/workspace/po',
    createdAt: '2026-09-01T10:00:00.000Z',
    updatedAt: '2026-09-01T10:00:00.000Z',
    phase: 'idle',
    phaseSince: '2026-09-01T10:00:00.000Z',
    attach: 'attached',
    pendingMessageCount: 0,
    everPrompted: true,
    awaitingInput: false,
    ...patch,
  } as SessionSummary;
}

beforeEach(() => {
  resetWorkspaces();
  sessionsStore.setState((state) => ({ ...state, byId: {}, order: [], hydrated: false }));
  dialogs.content = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('server state to switch state', () => {
  it.each<[string, Partial<WorkspaceSummary>, RunInContainerState]>([
    ['off', {}, { kind: 'off' }],
    ['on', { sandbox: 'container' }, { kind: 'on' }],
    ['on while running', { sandbox: 'container', sandboxState: 'running' }, { kind: 'on' }],
    [
      'unavailable with the provider reason',
      { sandboxState: 'unavailable', sandboxReason: 'Docker is not running.' },
      { kind: 'unavailable', reason: 'Docker is not running.' },
    ],
    [
      'unavailable without a reason',
      { sandboxState: 'unavailable' },
      {
        kind: 'unavailable',
        reason: 'The sandbox provider is not available. Turn on Help mode and ask Po to check the sandbox setup.',
      },
    ],
    [
      'on but unavailable',
      { sandbox: 'container', sandboxState: 'unavailable', sandboxReason: 'Docker is not running.' },
      { kind: 'on-unavailable', reason: 'Docker is not running.' },
    ],
    ['starting', { sandbox: 'container', sandboxState: 'starting' }, { kind: 'starting' }],
    ['stopping', { sandbox: 'container', sandboxState: 'stopping' }, { kind: 'stopping' }],
    [
      'failed to start',
      { sandboxState: 'failed', sandboxReason: 'Docker said: the image could not be downloaded.' },
      {
        kind: 'error',
        message: 'The sandbox could not start. Docker said: the image could not be downloaded.',
      },
    ],
    [
      'failed while on',
      { sandbox: 'container', sandboxState: 'failed' },
      { kind: 'error', message: 'The sandbox stopped, so new sessions cannot start in it.' },
    ],
    [
      'a workspace folder that is missing',
      { available: false },
      {
        kind: 'unavailable',
        reason: 'The workspace folder could not be opened. Check that it still exists and Po can read it.',
      },
    ],
  ])('maps %s', (_name, patch, expected) => {
    expect(runInContainerStateOf({ ...base, ...patch }, {})).toEqual(expected);
  });

  it('lets a pending request and its failure outrank the host', () => {
    expect(runInContainerStateOf(base, { pending: 'container' })).toEqual({ kind: 'starting' });
    expect(runInContainerStateOf({ ...base, sandbox: 'container' }, { pending: null })).toEqual({ kind: 'stopping' });
    expect(runInContainerStateOf(base, { error: 'No.' })).toEqual({ kind: 'error', message: 'No.' });
  });
});

describe('the approved view', () => {
  it('stays silent when off and enables the switch', () => {
    const markup = view({ state: { kind: 'off' } });
    const tag = switchTag(markup);
    expect(markup).toContain('Where sessions run');
    // The row names what it needs and where setup help is before anything is switched.
    expect(markup).toContain('New sessions run inside a sandbox on this computer.');
    expect(markup).toContain('turn on Help mode and ask Po.');
    expect(tag).toContain('aria-checked="false"');
    expect(tag).toContain('aria-describedby="run-in-container-help"');
    expect(tag).not.toContain('disabled=""');
    expect(tag).not.toContain('aria-disabled="true"');
    expect(markup).not.toContain('id="run-in-container-status"');
  });

  it('says it is on and marks the row as changed', () => {
    const markup = view({ state: { kind: 'on' } });
    expect(switchTag(markup)).toContain('aria-checked="true"');
    expect(switchTag(markup)).toContain('aria-describedby="run-in-container-help run-in-container-status"');
    expect(markup).toContain('On. New sessions start in the sandbox.');
    // The workspace being on is not proof for one session, so the row names the check.
    expect(markup).toContain('Sessions already running stay on this computer until they close.');
    expect(markup).toContain('/po-sandbox</code> in a session to check where it runs.');
    expect(markup).toContain('data-state="on"');
  });

  it('disables the switch with the reason when the provider is unavailable', () => {
    const markup = view({ state: { kind: 'unavailable', reason: 'Docker is not running.' } });
    expect(switchTag(markup)).toContain('disabled=""');
    expect(switchTag(markup)).toContain('aria-checked="false"');
    expect(markup).toContain('Not available on this computer right now. Docker is not running.');
  });

  it('keeps the switch on and disabled with the paused copy when on but unavailable', () => {
    const markup = view({ state: { kind: 'on-unavailable', reason: 'Docker is not running.' } });
    expect(switchTag(markup)).toContain('disabled=""');
    expect(switchTag(markup)).toContain('aria-checked="true"');
    expect(markup).toContain(
      'Sandboxed sessions are paused on this computer. Docker is not running. New sessions cannot start until it is back.',
    );
  });

  it.each([
    ['starting', 'true', 'Starting the sandbox…'],
    ['stopping', 'false', 'Stopping the sandbox and moving sessions back to this computer…'],
  ] as const)('shows %s as busy and still focusable', (kind, checked, copy) => {
    const markup = view({ state: { kind } });
    const tag = switchTag(markup);
    expect(tag).toContain(`aria-checked="${checked}"`);
    expect(tag).toContain('aria-busy="true"');
    expect(tag).toContain('aria-disabled="true"');
    expect(tag).not.toContain('disabled=""');
    expect(markup).toContain(copy);
  });

  it('shows a failure in red with Try again', () => {
    const markup = view({ state: { kind: 'error', message: 'The container did not start.' } });
    expect(markup).toContain('role="alert"');
    expect(markup).toContain('border-po-edge-red bg-po-tint-red');
    expect(markup).toContain('data-testid="run-in-container-retry"');
    expect(markup).toContain('The container did not start. Turn on Help mode and ask Po to troubleshoot the sandbox.');
    expect(switchTag(markup)).not.toContain('disabled=""');
    expect(switchTag(markup)).not.toContain('aria-disabled="true"');
  });

  it('keeps a failure reason that already names Help mode as its only next step', () => {
    const message = 'The container could not start. Turn on Help mode and ask Po to set up the sandbox runtime.';
    const markup = view({ state: { kind: 'error', message } });
    expect(markup).toContain(message);
    expect(markup).not.toContain('troubleshoot the sandbox');
  });

  it('asks before turning on, with a jade confirm', () => {
    const markup = view({ state: { kind: 'off' }, dialog: 'on' });
    expect(markup).toContain('data-testid="run-in-container-confirm-on"');
    expect(markup).toContain('Run po in a sandbox?');
    expect(markup).toMatch(/data-testid="run-in-container-confirm"[^>]*>Run in a sandbox</);
  });

  it('lists running container sessions with their statuses before turning off, with a rose confirm', () => {
    const markup = view({
      state: { kind: 'on' },
      dialog: 'off',
      runningSessions: [
        { id: 'a', name: 'Review component stories', status: 'running · 3m' },
        { id: 'b', name: 'Fix the flaky gateway test', status: 'waiting for your input' },
      ],
    });
    expect(markup).toContain('Stop running po in a sandbox?');
    expect(markup).toContain('2 sessions are running in the sandbox.');
    expect(markup).toContain('aria-label="Running sandboxed sessions"');
    expect(markup).toContain('Review component stories');
    expect(markup).toContain('running · 3m');
    expect(markup).toContain('waiting for your input');
    expect(markup).toContain('Stop and move back');
    expect(markup).toContain('Keep in sandbox');
    expect(markup).not.toContain('bg-po-red');
  });

  it('uses the idle copy when nothing runs in the container', () => {
    const markup = view({ state: { kind: 'on' }, dialog: 'off', runningSessions: [] });
    expect(markup).toContain('Everything moves back to this computer, and you can resume its sessions here.');
    expect(markup).not.toContain('Running sandboxed sessions');
    expect(markup).toMatch(/data-testid="run-in-container-confirm"[^>]*>Switch off</);
  });

  it('shows the backend picker only when the host registers more than one, with unavailable reasons', () => {
    const system = { id: 'system', label: 'This computer', available: true };
    expect(view({ state: { kind: 'off' }, providers: [system] })).not.toContain('run-in-container-provider');
    const markup = view({
      state: { kind: 'off' },
      providers: [system, { id: 'container', available: false, reason: 'Docker is not running.' }],
      selected: 'container',
    });
    expect(markup).toContain('data-testid="run-in-container-provider"');
    expect(markup).toContain('Docker is not running.');
  });

  it('warns that container volumes stay behind only when switching off the container', () => {
    const off = { state: { kind: 'on' } as const, dialog: 'off' as const };
    expect(view({ ...off, current: 'container' })).toContain('stay in its Docker volume');
    expect(view({ ...off, current: 'system' })).not.toContain('stay in its Docker volume');
  });

  it('hands focus back to the switch when either dialog closes', () => {
    view({ state: { kind: 'off' }, dialog: 'on' });
    view({ state: { kind: 'on' }, dialog: 'off' });
    expect(dialogs.content).toHaveLength(2);
    for (const props of dialogs.content) expect(props.onCloseAutoFocus).toBeTypeOf('function');

    const focus = vi.fn();
    const preventDefault = vi.fn();
    returnFocusTo({ current: { focus } as unknown as HTMLButtonElement })({ preventDefault } as unknown as Event);
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(focus).toHaveBeenCalledOnce();
  });
});

describe('the connected section', () => {
  it('renders nothing until the hub lists the workspace, then follows the live feed', () => {
    expect(section()).toBe('');
    applyWorkspacesSnapshot({
      workspaces: [{ ...base, sandboxState: 'unavailable', sandboxReason: 'Docker is not running.' }],
    });
    expect(section()).toContain('Not available on this computer right now. Docker is not running.');
    applyWorkspacesSnapshot({ workspaces: [{ ...base, sandbox: 'container', sandboxState: 'running' }] });
    expect(section()).toContain('On. New sessions start in the sandbox.');
  });

  it('lists only the running sessions of this workspace in the off dialog', () => {
    applyWorkspacesSnapshot({ workspaces: [{ ...base, sandbox: 'container' }] });
    applySessionsSnapshot({
      sessions: [
        session('Working one', { phase: 'turn', phaseSince: new Date(Date.now() - 180_000).toISOString() }),
        session('Asking one', { awaitingInput: true }),
        session('Dormant one', { dormant: true }),
        session('Elsewhere', { workspaceId: 'other' }),
      ],
    });
    askRunInContainer(WORKSPACE, false);
    const markup = section();
    expect(markup).toContain('2 sessions are running in the sandbox.');
    expect(markup).toContain('Working one');
    expect(markup).toContain('running · 3m');
    expect(markup).toContain('waiting for your input');
    expect(markup).not.toContain('Dormant one');
    expect(markup).not.toContain('Elsewhere');
  });

  it('derives statuses from the shared status line', () => {
    applySessionsSnapshot({ sessions: [session('fresh', { everPrompted: false })] });
    const { byId, order } = sessionsStore.state;
    expect(runningContainerSessions(byId, order, WORKSPACE, Date.now())).toEqual([
      { id: 'fresh', name: 'fresh', status: 'ready when you are' },
    ]);
  });
});

describe('confirm flows and the PATCH', () => {
  it('opens and cancels a confirmation without sending anything', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    askRunInContainer(WORKSPACE, true);
    expect(runInContainerStore(WORKSPACE).state.dialog).toBe('on');
    cancelRunInContainer(WORKSPACE);
    expect(runInContainerStore(WORKSPACE).state.dialog).toBeUndefined();
    await confirmRunInContainer(WORKSPACE);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('turns on through step-up, shows starting meanwhile, and applies the returned workspace', async () => {
    applyWorkspacesSnapshot({ workspaces: [base] });
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(401, { action: 'settings.write' }))
      .mockImplementationOnce(async () => {
        await gate;
        return respond(200, { workspace: { ...base, sandbox: 'container', sandboxState: 'starting' } });
      });
    vi.stubGlobal('fetch', fetchMock);

    askRunInContainer(WORKSPACE, true);
    const done = confirmRunInContainer(WORKSPACE);
    expect(runInContainerStore(WORKSPACE).state).toEqual({ pending: 'default', last: 'default' });
    expect(section()).toContain('Starting the sandbox…');
    askRunInContainer(WORKSPACE, false);
    expect(runInContainerStore(WORKSPACE).state.dialog).toBeUndefined();
    release();
    await done;

    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe(`/api/workspaces/${WORKSPACE}`);
    expect(init).toMatchObject({ method: 'PATCH', body: JSON.stringify({ sandbox: 'default' }) });
    expect((init.headers as Record<string, string>)[STEP_UP_HEADER]).toBe('an-assertion');
    expect(workspacesStore.state.byId[WORKSPACE]).toMatchObject({ sandbox: 'container', sandboxState: 'starting' });
    expect(runInContainerStore(WORKSPACE).state).toEqual({ last: 'default' });
    expect(section()).toContain('Starting the sandbox…');
  });

  it('turns off with sandbox null', async () => {
    applyWorkspacesSnapshot({ workspaces: [{ ...base, sandbox: 'container' }] });
    const fetchMock = vi.fn().mockResolvedValue(respond(200, { workspace: base }));
    vi.stubGlobal('fetch', fetchMock);
    askRunInContainer(WORKSPACE, false);
    await confirmRunInContainer(WORKSPACE);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: 'PATCH', body: JSON.stringify({ sandbox: null }) });
    expect(section()).toContain('aria-checked="false"');
  });

  it('shows a host refusal in red and Try again re-sends the last PATCH', async () => {
    applyWorkspacesSnapshot({ workspaces: [{ ...base, sandbox: 'container' }] });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(409, { error: 'Sessions are still closing.' }))
      .mockResolvedValueOnce(respond(200, { workspace: base }));
    vi.stubGlobal('fetch', fetchMock);

    askRunInContainer(WORKSPACE, false);
    await confirmRunInContainer(WORKSPACE);
    expect(section()).toContain(
      'The sandbox did not stop, so new sessions still start in it. Sessions are still closing.',
    );
    expect(section()).toContain('data-testid="run-in-container-retry"');

    await retryRunInContainer(WORKSPACE);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ body: JSON.stringify({ sandbox: null }) });
    expect(runInContainerStore(WORKSPACE).state).toEqual({ last: null });
    expect(section()).not.toContain('run-in-container-error');
  });

  it('retries a host failure after a reload by asking for the container again', async () => {
    applyWorkspacesSnapshot({ workspaces: [{ ...base, sandboxState: 'failed', sandboxReason: 'No image.' }] });
    const fetchMock = vi.fn().mockResolvedValueOnce(respond(500, {})).mockRejectedValueOnce(new Error('offline'));
    vi.stubGlobal('fetch', fetchMock);
    expect(section()).toContain('The sandbox could not start. No image.');
    await retryRunInContainer(WORKSPACE);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ body: JSON.stringify({ sandbox: 'default' }) });
    expect(section()).toContain('The hub answered 500.');
    await retryRunInContainer(WORKSPACE);
    expect(section()).toContain('The cockpit hub is unreachable.');
  });

  it('turns on with the host default, then the picked provider, and retries the recorded one', async () => {
    applyWorkspacesSnapshot({ workspaces: [base] });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        respond(200, {
          providers: [{ id: 'system', available: true }, { id: 'container', available: false }, { bad: 1 }],
          defaultId: 'system',
        }),
      )
      .mockResolvedValue(respond(500, {}));
    vi.stubGlobal('fetch', fetchMock);

    await loadSandboxProviders();
    expect(sandboxProvidersStore().state.providers.map((provider) => provider.id)).toEqual(['system', 'container']);
    askRunInContainer(WORKSPACE, true);
    await confirmRunInContainer(WORKSPACE);
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ body: JSON.stringify({ sandbox: 'system' }) });

    selectSandbox(WORKSPACE, 'container');
    askRunInContainer(WORKSPACE, true);
    await confirmRunInContainer(WORKSPACE);
    expect(fetchMock.mock.calls[2]?.[1]).toMatchObject({ body: JSON.stringify({ sandbox: 'container' }) });
    expect(runInContainerStore(WORKSPACE).state.selected).toBe('container');

    runInContainerStore(WORKSPACE).setState(() => ({}));
    applyWorkspacesSnapshot({ workspaces: [{ ...base, sandbox: 'unkernel', sandboxState: 'failed' }] });
    await retryRunInContainer(WORKSPACE);
    expect(fetchMock.mock.calls[3]?.[1]).toMatchObject({ body: JSON.stringify({ sandbox: 'unkernel' }) });
    sandboxProvidersStore().setState(() => ({ providers: [] }));
  });
});
