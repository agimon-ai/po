// @vitest-environment jsdom
import type { TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act, createElement, isValidElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

import { BrainPage } from '../../src/extensions/(frontend)/fill/_components/BrainPage';
import {
  BrainView,
  type BrainViewProps,
} from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/BrainView';
import {
  AllLayersFiltered,
  AllMemberStatus,
  ErrorState,
  ErrorStateDark,
  PeersMemberLongNoteSelected,
  PeersMemberStatus,
  PeersMemberStatusDark,
  PeersMemberStatusNarrow,
  Prompt,
  PromptDark,
  PromptTextOpen,
  SessionScope,
  Skills,
  SkillsDark,
  SkillsUnavailable,
  TabChrome,
} from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/BrainView.stories';

const stories = {
  AllLayersFiltered,
  AllMemberStatus,
  ErrorState,
  ErrorStateDark,
  PeersMemberLongNoteSelected,
  PeersMemberStatus,
  PeersMemberStatusDark,
  PeersMemberStatusNarrow,
  Prompt,
  PromptDark,
  PromptTextOpen,
  SessionScope,
  Skills,
  SkillsDark,
  SkillsUnavailable,
  TabChrome,
};
import promptMap from '../../src/extensions/workspaces/sessions/(frontend)/fill/PromptMap.context.web';
import { peersGraph, withSessionMcpGraph } from '../../src/types/brainGraph';

const deploy = { kind: 'tool', source: 'runner', name: 'Deploy' } as const;

// The page's only network edge, so its handlers run without a server.
const client = vi.hoisted(() => {
  const answer = (data: unknown) => vi.fn(async () => ({ ok: true, data }));
  return {
    simulation: answer({ enabled: false }),
    setSimulation: answer({ enabled: true }),
    services: answer({}),
    lifecycle: answer({}),
    prompt: answer({}),
    skills: answer({}),
    peers: answer({ kind: 'peers', layerStatus: { peers: 'unavailable' }, nodes: [], links: [] }),
    promptText: answer({ text: 'Section body' }),
  };
});
vi.mock('../../generated/client', () => ({ api: { host: client, session: () => client, workspace: () => client } }));

type Render = (props: WebPluginSlotProps) => ReactNode;

/** Calls a component inside a real render so its hooks run, then returns the element tree it produced. */
function captured(render: () => ReactNode): ReactNode {
  let tree: ReactNode = null;
  renderToStaticMarkup(
    createElement(() => {
      tree = render();
      return null;
    }),
  );
  return tree;
}

/** The first element in a tree whose own text child is `label`. */
function byLabel(node: ReactNode, label: string): { onClick(): void } | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = byLabel(child, label);
      if (found) return found;
    }
    return undefined;
  }
  if (!isValidElement<{ children?: ReactNode; onClick?(): void }>(node)) return undefined;
  if (node.props.children === label && node.props.onClick) return node.props as { onClick(): void };
  return byLabel(node.props.children, label);
}

it.each(['Prompt', 'PromptDark', 'Skills', 'SkillsDark', 'SkillsUnavailable'] as const)(
  'renders the %s story with its session tabs',
  (name) => {
    const markup = renderToStaticMarkup(createElement(stories[name].render));
    expect(markup).toContain('Prompt');
    expect(markup).toContain('Skills');
  },
);

it.each([
  'PeersMemberStatus',
  'PeersMemberStatusDark',
  'PeersMemberStatusNarrow',
  'PeersMemberLongNoteSelected',
  'AllMemberStatus',
] as const)('renders the real BrainView %s story with member status cues', (name) => {
  const markup = renderToStaticMarkup(createElement(stories[name].render));
  expect(markup).toContain('Reviewing billing retries');
  expect(markup).toContain('Busy');
});

it('renders the header and recovery variants with one Refresh and a session-only promise', () => {
  for (const name of ['SessionScope', 'TabChrome', 'AllLayersFiltered', 'PromptTextOpen'] as const) {
    expect(renderToStaticMarkup(createElement(stories[name].render))).toContain('Prompt');
  }
  const session = renderToStaticMarkup(createElement(stories.ErrorState.render));
  const host = renderToStaticMarkup(createElement(stories.ErrorStateDark.render));
  expect(session.match(/>Refresh</g)).toHaveLength(1);
  expect(host.match(/>Refresh</g)).toHaveLength(1);
  expect(session).toContain('unchanged');
  expect(host).not.toContain('unchanged');
});
it('offers prompt text only for a selected section, never inline in the map', () => {
  const prompt = renderToStaticMarkup(createElement(stories.Prompt.render));
  expect(prompt).toContain('Show text');
  expect(prompt).toContain('may include private instructions');
  expect(prompt).not.toContain('Fixture text');
  expect(renderToStaticMarkup(createElement(stories.Skills.render))).not.toContain('Show text');
});

it('reads the selected section of the live revision only when Show text is pressed', async () => {
  // The story's Target wraps BrainView in a themed div; take the real props it passes.
  const target = stories.Prompt.render() as { type: (props: unknown) => ReactNode; props: unknown };
  const themed = captured(() => target.type(target.props)) as { props: { children: { props: BrainViewProps } } };
  const onReadPromptText = vi.fn(async () => 'text');
  const props: BrainViewProps = { ...themed.props.children.props, onReadPromptText };
  const tree = captured(() => BrainView(props));
  expect(onReadPromptText).not.toHaveBeenCalled();
  byLabel(tree, 'Show text')!.onClick();
  const prompt = props.prompt as { revision: number };
  expect(onReadPromptText).toHaveBeenCalledWith(
    { revision: prompt.revision, section: 'po-hooks' },
    expect.any(AbortSignal),
  );
  await onReadPromptText.mock.results[0]!.value;
});

it('opens one Brain tab from Context only for a session, and moves an open tab to the Prompt view', () => {
  const Launcher = promptMap.component! as Render;
  const { props } = slotPropsFixture();
  expect(renderToStaticMarkup(createElement(Launcher, { ...props, sessionId: null }))).toBe('');
  const openTransientTab = vi.fn<(tab: TransientTab) => void>();
  const session: WebPluginSlotProps = { ...props, sessionId: 's1', openTransientTab };
  const tree = captured(() => Launcher(session));
  byLabel(tree, 'Prompt map')!.onClick();
  const tab = openTransientTab.mock.calls[0]![0];
  // The same id as the Brain action in Help guides, so the two never open twin tabs.
  expect(tab).toMatchObject({ id: 'help-brain-map', label: 'Brain' });
  expect(tab.translateLabel!((_key, fallback) => fallback)).toBe('Brain');
  const panel = captured(() => (tab.panel as Render)(session)) as { props: { initialGraph?: string; chrome?: string } };
  expect(panel.props).toMatchObject({ initialGraph: 'prompt', chrome: 'tab' });
  // An already open tab keeps its panel, so the request reaches it through the page instead.
  const page = captured(() => BrainPage({ sessionId: 's1' })) as { props: { children: { props: BrainViewProps } } };
  expect(page.props.children.props.graphRequest).toEqual({ graph: 'prompt' });
  expect(page.props.children.props.chrome).toBe('page');
});

it('wires the session page to read one section on request, refresh and keep simulation idle until read', async () => {
  const page = captured(() => BrainPage({ sessionId: 's1', initialGraph: 'prompt' })) as {
    props: { children: { props: BrainViewProps } };
  };
  const view = page.props.children.props;
  expect(view.initialGraph).toBe('prompt');
  expect(view).toMatchObject({ scope: 'session', refreshing: true });
  const signal = new AbortController().signal;
  await expect(view.onReadPromptText!({ revision: 3, section: 'core' }, signal)).resolves.toBe('Section body');
  expect(client.promptText).toHaveBeenCalledWith({ query: { revision: 3, section: 'core' }, signal });
  client.promptText.mockResolvedValueOnce({ ok: false, data: undefined } as never);
  await expect(view.onReadPromptText!({ revision: 3, section: 'core' }, signal)).rejects.toThrow('unavailable');
  // Before the first read lands nothing is changed, and the handlers are safe to call.
  view.onRefresh!();
  view.simulation!.onChange(true);
  expect(client.setSimulation).not.toHaveBeenCalled();
  // A workspace page reads no session text.
  const workspace = captured(() => BrainPage({ sessionId: null, workspaceId: 'w1' })) as typeof page;
  expect(workspace.props.children.props.onReadPromptText).toBeUndefined();
  expect(workspace.props.children.props.scope).toBe('workspace');
});

it('retries a failed prompt read and displays literal status words as text until hidden', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const read = vi
    .fn<NonNullable<Parameters<typeof BrainView>[0]['onReadPromptText']>>()
    .mockRejectedValueOnce(new Error('stale revision'))
    .mockResolvedValue('error');
  const scope = { id: 'session#1', level: 'session' } as const;
  const click = async (label: string) => {
    const button = [...host.querySelectorAll('button')].find((node) => node.textContent?.trim() === label);
    expect(button, label).toBeDefined();
    // Views are manual tabs, which Radix activates on mouse down; plain buttons act on click.
    await act(async () => {
      button!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      button!.click();
    });
  };
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await act(async () =>
      root.render(
        createElement(BrainView, {
          services: { scope, scopes: [scope], packages: [], services: [], consumers: [], edges: [], diagnostics: [] },
          prompt: {
            revision: 7,
            ready: true,
            graph: { nodes: [{ id: 'section:core', label: 'Core', role: 'section', detail: '' }], links: [] },
            diagnostics: [],
          },
          onReadPromptText: read,
        }),
      ),
    );
    await click('Prompt');
    await click('Core');
    expect(read).not.toHaveBeenCalled();
    await click('Show text');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('The text could not be read');
    await click('Show text');
    expect(read).toHaveBeenLastCalledWith({ revision: 7, section: 'core' }, expect.any(AbortSignal));
    expect(host.querySelector('pre')?.textContent).toBe('error');
    expect(host.querySelector('[role="alert"]')).toBeNull();
    await click('Hide text');
    expect(host.querySelector('pre')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('moves focus to the selection on a phone and back to the same row, and follows a new graph request', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const scope = { id: 'session#1', level: 'session' } as const;
  const prompt = {
    revision: 7,
    ready: true,
    graph: { nodes: [{ id: 'section:core', label: 'Core', role: 'section' as const, detail: '' }], links: [] },
    diagnostics: [],
  };
  const services = { scope, scopes: [scope], packages: [], services: [], consumers: [], edges: [], diagnostics: [] };
  const render = (graphRequest?: { graph: 'prompt' }) =>
    act(async () => root.render(createElement(BrainView, { services, prompt, phone: true, graphRequest })));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await render();
    expect(host.textContent).not.toContain('Core');
    await render({ graph: 'prompt' });
    const row = [...host.querySelectorAll('button')].find((node) => node.textContent?.includes('Core'));
    expect(row).toBeDefined();
    await act(async () => row!.click());
    expect(document.activeElement?.tagName).toBe('H2');
    const back = [...host.querySelectorAll('button')].find((node) => node.textContent === 'Back to list');
    await act(async () => back!.click());
    expect(document.activeElement?.getAttribute('data-node')).toBe('section:core');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('reads peers independently, retries, opts into All, and navigates only to an authorized same-host session', async () => {
  const home = '11111111-1111-1111-1111-111111111111';
  const other = '22222222-2222-2222-2222-222222222222';
  const scope = { id: 'session#1', level: 'session' } as const;
  const graph = peersGraph(
    {
      peers: [
        { sessionId: 'self', name: 'Release', self: true, capabilities: { configured: [], applied: [] } },
        { sessionId: 'lead', name: 'Lead', coordinator: true, capabilities: { configured: [], applied: [] } },
        {
          sessionId: 'build',
          name: 'Build',
          coordinated: true,
          profile: { id: 'build', label: 'Build profile' },
          capabilities: { configured: [deploy], applied: [] },
        },
        { sessionId: 'docs', name: 'Docs', capabilities: { configured: [], applied: [deploy] } },
        { sessionId: 'design', name: 'Design', capabilities: { configured: [], applied: [] } },
      ],
    },
    true,
  );
  client.services.mockResolvedValueOnce({
    ok: true,
    data: { scope, scopes: [], packages: [], services: [], consumers: [], edges: [], diagnostics: [] },
  });
  client.peers.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ ok: true, data: graph });
  const openSession = vi.fn();
  let ids = [`${home}/lead`, `${other}/docs`, 'build'];
  const listSessions = () => ids.map((id) => ({ id, name: id, detail: '', state: 'running' as const }));
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const button = (label: string) =>
    [...host.querySelectorAll('button')].find((node) => node.textContent?.trim() === label);
  const byNode = (id: string) => host.querySelector<HTMLButtonElement>(`button[data-node="${id}"]`);
  const click = async (target: HTMLButtonElement | undefined | null) => {
    expect(target).toBeTruthy();
    await act(async () => {
      target!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      target!.click();
    });
  };
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await act(async () =>
      root.render(
        createElement(BrainPage, { sessionId: `${home}/self`, initialGraph: 'peers', listSessions, openSession }),
      ),
    );
    expect(host.textContent).toContain('Peer information could not be read');
    expect(client.peers).toHaveBeenLastCalledWith({ signal: expect.any(AbortSignal) });
    client.services.mockRejectedValueOnce(new Error('Service snapshot offline'));
    await click(button('Refresh'));
    expect(host.textContent).toContain('Build reports to Release');
    expect(host.textContent).toContain('Release reports to Lead');
    expect(host.querySelectorAll('line[marker-end]')).toHaveLength(2);
    expect(byNode('peer:design')).not.toBeNull(); // Reachable without an incident edge.
    const deployId = graph.nodes.find(({ role }) => role === 'peer-capability')!.id;
    const deployButton = [...host.querySelectorAll<HTMLButtonElement>('button[data-node]')].find(
      (node) => node.dataset.node === deployId,
    );
    await click(deployButton);
    expect(host.querySelector('aside')?.textContent).toContain('configured for');
    expect(host.querySelector('aside')?.textContent).toContain('applied in');
    expect(host.querySelector('aside')?.textContent).toContain('Build profile');
    expect(host.querySelector('aside')?.textContent).toContain('Docs');
    await click(byNode('peer:docs'));
    expect(host.textContent).toContain('Read only');
    expect(button('Open session')).toBeUndefined();
    expect(host.querySelector('aside')?.textContent).toContain('applied in');
    expect(host.querySelector('aside')?.textContent).not.toContain('configured for');
    await click(byNode('peer:lead'));
    await click(button('Open session'));
    expect(openSession).toHaveBeenCalledWith(`${home}/lead`);
    ids = [];
    await click(button('Open session')); // Authorization is checked again when clicked.
    expect(openSession).toHaveBeenCalledTimes(1);
    await click(button('All'));
    expect(host.textContent).toContain('Design');
    await click(host.querySelector<HTMLButtonElement>('button[role="switch"]'));
    expect(host.textContent).not.toContain('Design');
    expect(host.textContent).toContain('The Brain snapshot could not be read');
    await click(host.querySelector<HTMLButtonElement>('button[role="switch"]'));
    expect(host.textContent).toContain('Design');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('keeps a host snapshot on the page-bound host and makes no default-host read without a binding', async () => {
  const scope = { id: 'host#1', level: 'host' } as const;
  const request = vi.fn(async () =>
    Response.json({ scope, scopes: [], packages: [], services: [], consumers: [], edges: [], diagnostics: [] }),
  );
  const unreachable = vi.fn(async () => {
    throw new Error('Not connected');
  });
  const defaultRequest = vi.spyOn(globalThis, 'fetch');
  const before = client.services.mock.calls.length;
  const host = document.createElement('div');
  const root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const render = (dashboardApi?: WebPluginSlotProps['dashboardApi']) =>
    act(async () => root.render(createElement(BrainPage, { sessionId: null, dashboardApi })));
  try {
    await render({ key: 'studio', request });
    expect(host.textContent).toContain('Host snapshot');
    expect(request).toHaveBeenCalledWith(
      '/api/plugins/brain/services',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    await render({ key: 'laptop', request: unreachable });
    expect(host.textContent).toContain('The Brain snapshot could not be read');
    await render();
    expect(host.textContent).toContain('Host snapshot');
    expect(host.textContent).not.toContain('Refresh');
    expect(client.services).toHaveBeenCalledTimes(before);
    expect(defaultRequest).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    defaultRequest.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('follows a Session MCP tool to its guide in the existing Skills tab', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const scope = { id: 'session#1', level: 'session' } as const;
  const source = '@agimon-ai/po-plan';
  const graph = withSessionMcpGraph(
    { nodes: [], links: [] },
    {
      revision: 9,
      capabilities: [
        { kind: 'tool', source, name: 'write_plan', description: 'Save Markdown.', active: true },
        {
          kind: 'skill',
          source,
          name: 'po-use-plan',
          description: 'Draft a reviewable plan.',
          active: true,
          guides: ['write_plan'],
        },
      ],
    },
    [],
  );
  const click = async (button: Element | undefined) => {
    expect(button).toBeDefined();
    await act(async () => {
      button!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      (button as HTMLButtonElement).click();
    });
  };
  const byText = (label: string) =>
    [...host.querySelectorAll('button')].find((button) => button.textContent?.trim() === label);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await act(async () =>
      root.render(
        createElement(BrainView, {
          services: { scope, scopes: [scope], packages: [], services: [], consumers: [], edges: [], diagnostics: [] },
          skills: { revision: 8, ready: true, graph, diagnostics: [] },
        }),
      ),
    );
    await click(byText('Skills'));
    await click(byText('write_plan (Session MCP)'));
    expect(host.textContent).toContain('Active in the catalog: yes. Revision: 9.');
    expect(host.textContent).toContain('Granted to this connection: unknown');
    await click(
      [...host.querySelectorAll('li button')].find(
        (button) => button.textContent?.includes('po-use-plan (Session MCP)') && button.textContent.includes('guides'),
      ),
    );
    expect(host.textContent).toContain('Draft a reviewable plan.');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('renders member status cues for busy, text, both, absent, whitespace-only, hostile literal text, self, and non-peer nodes', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const scope = { id: 'session#1', level: 'session' } as const;
  const now = Date.parse('2026-12-06T12:00:00.000Z');
  const hostile = '<img src=x onerror=alert(1)> https://example.invalid/check';
  const peers = peersGraph(
    {
      peers: [
        {
          sessionId: 'self',
          name: 'This one',
          self: true,
          status: { busy: true, text: 'Should never render on self', expiresAt: '2026-12-06T13:00:00.000Z' },
          capabilities: { configured: [], applied: [] },
        },
        {
          sessionId: 'lead',
          name: 'Lead',
          status: { busy: true, expiresAt: '2026-12-06T12:30:00.000Z' },
          capabilities: { configured: [], applied: [] },
        },
        {
          sessionId: 'build',
          name: 'Build',
          status: { text: 'Reviewing billing retries', expiresAt: '2026-12-06T12:30:00.000Z' },
          capabilities: { configured: [], applied: [] },
        },
        {
          sessionId: 'billing',
          name: 'Billing',
          status: { busy: true, text: hostile, expiresAt: '2026-12-06T12:30:00.000Z' },
          capabilities: { configured: [], applied: [deploy] },
        },
        {
          sessionId: 'blank',
          name: 'Blank',
          status: { text: '   \t\n  ', expiresAt: '2026-12-06T12:30:00.000Z' },
          capabilities: { configured: [], applied: [] },
        },
        {
          sessionId: 'docs',
          name: 'Docs',
          capabilities: { configured: [], applied: [] },
        },
      ],
    },
    true,
  );
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await act(async () =>
      root.render(
        createElement(BrainView, {
          services: { scope, scopes: [scope], packages: [], services: [], consumers: [], edges: [], diagnostics: [] },
          peers,
          initialGraph: 'peers',
          initialSelection: 'peer:billing',
          now,
        }),
      ),
    );
    const btn = (id: string) => host.querySelector(`button[data-node="${id}"]`) as HTMLButtonElement | null;
    expect(btn('peer:lead')?.getAttribute('aria-label')).toBe('Lead, Busy');
    expect(btn('peer:build')?.getAttribute('aria-label')).toBe('Build, Reviewing billing retries');
    expect(btn('peer:billing')?.getAttribute('aria-label')).toBe(`Billing, Busy · ${hostile}`);
    // Absent, whitespace-only, self, and non-peer nodes show no status line or custom aria-label.
    expect(btn('peer:blank')?.getAttribute('aria-label')).toBeNull();
    expect(btn('peer:docs')?.getAttribute('aria-label')).toBeNull();
    expect(btn('peer:self')?.getAttribute('aria-label')).toBeNull();
    expect(host.textContent).not.toContain('Should never render on self');
    const capBtn = [...host.querySelectorAll('button[data-node]')].find((el) =>
      el.getAttribute('data-node')?.startsWith('peer-capability:'),
    );
    expect(capBtn?.getAttribute('aria-label')).toBeNull();
    // Hostile text is rendered literally in inspector, with no injected element or anchor link.
    expect(host.textContent).toContain(`Session status: Busy · ${hostile}`);
    expect(host.querySelector('img')).toBeNull();
    expect(host.querySelector('a[href*="example.invalid"]')).toBeNull();
    // Keyboard selection moves selection to Build.
    const buildBtn = btn('peer:build')!;
    await act(async () => {
      buildBtn.focus();
      buildBtn.click();
    });
    expect(buildBtn.getAttribute('aria-pressed')).toBe('true');
    expect(host.textContent).toContain('Session status: Reviewing billing retries');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('handles staggered expiries, far-future timer cap, fixed now, visibilitychange, and narrow All role label', async () => {
  vi.useFakeTimers();
  const base = Date.parse('2026-12-06T12:00:00.000Z');
  vi.setSystemTime(base);
  const host = document.createElement('div');
  const root = createRoot(host);
  const scope = { id: 'session#1', level: 'session' } as const;
  const onRefresh = vi.fn();
  const peers = peersGraph(
    {
      peers: [
        { sessionId: 'self', name: 'Self', self: true, capabilities: { configured: [], applied: [] } },
        {
          sessionId: 'first',
          name: 'First',
          status: { busy: true, text: 'Short task', expiresAt: new Date(base + 5_000).toISOString() },
          capabilities: { configured: [], applied: [] },
        },
        {
          sessionId: 'second',
          name: 'Second',
          status: { text: 'Later task', expiresAt: new Date(base + 15_000).toISOString() },
          capabilities: { configured: [], applied: [] },
        },
        {
          sessionId: 'far',
          name: 'Far',
          status: { busy: true, expiresAt: '2099-01-01T00:00:00.000Z' },
          capabilities: { configured: [], applied: [] },
        },
      ],
    },
    true,
  );
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    // 1. Fixed `now` disables timers completely.
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    await act(async () =>
      root.render(
        createElement(BrainView, {
          services: { scope, scopes: [scope], packages: [], services: [], consumers: [], edges: [], diagnostics: [] },
          peers,
          initialGraph: 'all',
          phone: true,
          initialSelection: 'peer:first',
          onRefresh,
          now: base,
        }),
      ),
    );
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    // Narrow All list keeps role in aria-label and renders status in font-sans.
    const firstBtn = host.querySelector('button[data-node="peer:first"]')!;
    expect(firstBtn.getAttribute('aria-label')).toBe('First, Peer, Busy · Short task');
    expect(firstBtn.querySelector('.font-sans.text-po-dim')?.textContent).toBe('Peer');
    expect(firstBtn.innerHTML).toContain('font-sans text-sm text-po-dim');
    expect(host.textContent).toContain('Session status: Busy · Short task');

    // 2. Live clock (no `now` prop): staggered expiries re-arm, keep selection, and never call onRefresh.
    setTimeoutSpy.mockClear();
    await act(async () =>
      root.render(
        createElement(BrainView, {
          services: { scope, scopes: [scope], packages: [], services: [], consumers: [], edges: [], diagnostics: [] },
          peers,
          initialGraph: 'all',
          phone: true,
          initialSelection: 'peer:first',
          onRefresh,
        }),
      ),
    );
    // Selected peer expires first at +5s: status removed, selection kept, aria-label drops status.
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(host.querySelector('button[data-node="peer:first"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(host.querySelector('button[data-node="peer:first"]')?.getAttribute('aria-label')).toBeNull();
    expect(host.textContent).not.toContain('Session status: Busy · Short task');
    expect(host.querySelector('button[data-node="peer:second"]')?.getAttribute('aria-label')).toBe(
      'Second, Peer, Later task',
    );
    expect(onRefresh).not.toHaveBeenCalled();

    // Second peer expires on visibilitychange resume past +15s without waiting for timer.
    vi.setSystemTime(base + 20_000);
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(host.querySelector('button[data-node="peer:second"]')?.getAttribute('aria-label')).toBeNull();

    // Only far-future peer remains: timer delay is capped at 2_147_483_647 ms and does not spin.
    const farCalls = setTimeoutSpy.mock.calls.filter(([, delay]) => delay === 2_147_483_647);
    expect(farCalls.length).toBeGreaterThan(0);
    setTimeoutSpy.mockRestore();
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('ignores a stale pending peers response after switching sessions', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  let resolveFirst!: (value: { ok: true; data: unknown }) => void;
  const firstPeers = new Promise<{ ok: true; data: unknown }>((resolve) => {
    resolveFirst = resolve;
  });
  const secondGraph = peersGraph(
    {
      peers: [
        { sessionId: 's2', name: 'Session Two', self: true, capabilities: { configured: [], applied: [] } },
        {
          sessionId: 'p2',
          name: 'Peer Two',
          status: { text: 'Fresh status', expiresAt: '2099-01-01T00:00:00.000Z' },
          capabilities: { configured: [], applied: [] },
        },
      ],
    },
    true,
  );
  const staleGraph = peersGraph(
    {
      peers: [
        { sessionId: 's1', name: 'Session One', self: true, capabilities: { configured: [], applied: [] } },
        {
          sessionId: 'p1',
          name: 'Stale Peer',
          status: { text: 'Stale status', expiresAt: '2099-01-01T00:00:00.000Z' },
          capabilities: { configured: [], applied: [] },
        },
      ],
    },
    true,
  );
  const scope = { id: 'session#1', level: 'session' } as const;
  client.services.mockResolvedValue({
    ok: true,
    data: { scope, scopes: [scope], packages: [], services: [], consumers: [], edges: [], diagnostics: [] },
  });
  client.peers.mockImplementationOnce(() => firstPeers).mockResolvedValueOnce({ ok: true, data: secondGraph });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await act(async () => root.render(createElement(BrainPage, { sessionId: 's1' })));
    await act(async () => root.render(createElement(BrainPage, { sessionId: 's2' })));
    await act(async () => {
      resolveFirst({ ok: true, data: staleGraph });
      await Promise.resolve();
    });
    const peersTab = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Peers');
    if (peersTab) {
      await act(async () => {
        (peersTab as HTMLButtonElement).click();
      });
    }
    expect(host.textContent).not.toContain('Stale status');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
