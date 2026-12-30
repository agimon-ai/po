import {
  HOST_SLOT_METADATA,
  bindSessionApiWorkspace,
  registerLocaleCatalog,
  resetLocaleForTests,
  setLocale,
  type BrainServicesSnapshot,
  type PoWebBrainMetadata,
} from '@agimon-ai/po-core/web';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';

import { BrainPage } from '../../src/extensions/(frontend)/fill/_components/BrainPage';
import { HelpGuidesFace } from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/HelpGuidesPanel';
import { MAX_BRAIN_SIMULATION_NODES } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/brainLayout';
import { BrainView } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/BrainView';
import {
  backendGraph,
  clientGraph,
  collapseToPlugins,
  lifecycleGraph,
  peersGraph,
  type BrainLifecycleGraph,
} from '../../src/types/brainGraph';

it('puts the session Brain action before guide search, even without guide fills', () => {
  const { props } = slotPropsFixture();
  const markup = renderToStaticMarkup(createElement(HelpGuidesFace, props));
  expect(markup).toMatch(
    /<button[^>]*>[^]*?>Po Brain<[^]*?>Explore services and hooks[^]*?<\/button>[^]*?aria-label="Search help"/u,
  );
});
const scope = { id: 'session#1', level: 'session' } as const;
const outer = { id: 'host#0', level: 'host' } as const;
const host = { kind: 'host', packageName: null, origin: 'unknown' } as const;
const pkg = (name: string) => ({ kind: 'package', packageName: name, origin: 'po' }) as const;
const service = (name: string, isPublic: boolean, at: typeof scope | typeof outer = scope) => ({
  id: `${at.id}:service:${name}`,
  name,
  scope: at,
  visibleFrom: at,
  owner: host,
  public: isPublic,
  description: null,
});
const consumer = (name: string) => ({ id: `${scope.id}:consumer:${name}`, name, scope, owner: pkg(name) });
const edge = (from: string, name: string, at: typeof scope | typeof outer = scope) => ({
  consumer: `${scope.id}:consumer:${from}`,
  service: `${at.id}:service:${name}`,
  name,
  status: 'resolved' as const,
});

const snapshot: BrainServicesSnapshot = {
  scope,
  scopes: [scope, outer],
  packages: [],
  services: [
    service('po/codemode', true),
    service('po/fs', true, outer),
    service('po/git-private', false),
    service('po/hidden', false),
    service('po/fiber-only', false),
    service('po/server-scope', true),
    service('po/host-services', true, outer),
    service('po/host-services', true, outer),
  ],
  consumers: [
    consumer('git'),
    consumer('reader'),
    { id: `${scope.id}:consumer:fiber:9`, name: 'fiber#9', scope, owner: pkg('git') },
  ],
  edges: [
    edge('git', 'po/codemode'),
    edge('git', 'po/git-private'),
    edge('git', 'po/server-scope'),
    edge('git', 'po/host-services', outer),
    edge('git', 'po/host-services', outer),
    edge('reader', 'po/fs', outer),
    edge('reader', 'po/hidden'),
    {
      consumer: `${scope.id}:consumer:fiber:9`,
      service: `${scope.id}:service:po/fiber-only`,
      name: 'po/fiber-only',
      status: 'resolved',
    },
    { consumer: `${scope.id}:consumer:reader`, service: null, name: 'po/missing', status: 'waiting' },
  ],
  diagnostics: [],
};

it('keeps resolved services with their consuming plugins, folding fibers into their plugin', () => {
  const graph = backendGraph(snapshot);
  expect(graph.nodes.map((node) => [node.id, node.role])).toEqual([
    ['plugin:git', 'plugin'],
    ['plugin:reader', 'plugin'],
    ['service:po/codemode', 'service'],
    ['service:po/fiber-only', 'service'],
    ['service:po/fs', 'service'],
    ['service:po/git-private', 'service'],
    ['service:po/hidden', 'service'],
  ]);
  expect(graph.links.map((link) => `${link.source} > ${link.target}`)).toEqual([
    'plugin:git > service:po/codemode',
    'plugin:git > service:po/fiber-only',
    'plugin:git > service:po/git-private',
    'plugin:reader > service:po/fs',
    'plugin:reader > service:po/hidden',
  ]);
});

it('keeps a public service nobody consumes yet, linked to the plugin that provides it', () => {
  const graph = backendGraph({
    ...snapshot,
    services: [
      ...snapshot.services,
      { ...service('po/browse', true), owner: pkg('browse'), description: 'Drive the browser.' },
      { ...service('po/browse-private', false), owner: pkg('browse') },
    ],
  });
  expect(graph.nodes.find((node) => node.id === 'service:po/browse')).toEqual({
    id: 'service:po/browse',
    label: 'po/browse',
    role: 'service',
    detail: 'Public session service. Provided by browse. Drive the browser.',
  });
  expect(graph.nodes.map((node) => node.id)).not.toContain('service:po/browse-private');
  expect(graph.links).toContainEqual({ source: 'plugin:browse', target: 'service:po/browse', kinds: ['provides'] });
});

it('builds web and native graphs from their own metadata, plugin to slot', () => {
  const meta = (slots: string[], fills: (string | null)[]): PoWebBrainMetadata => ({
    version: 1,
    slots: slots.map((name) => ({ name, scope: 'session', kind: 'component' })),
    fills: fills.map((slot, index) => ({
      id: `f${index}`,
      slot,
      scope: 'session',
      placement: slot ? 'verified' : 'unverified',
    })),
    diagnostics: [],
  });
  const packages = [
    { scope, owner: pkg('a'), web: meta(['a.cards'], ['page', null]), native: meta([], ['page']) },
    { scope, owner: pkg('b'), web: meta([], ['a.cards']), native: null },
  ];
  expect(
    clientGraph(packages, 'web').links.map((link) => `${link.source} ${link.kinds.join(', ')} ${link.target}`),
  ).toEqual(['plugin:a declares slot:a.cards', 'plugin:a fills slot:page', 'plugin:b fills slot:a.cards']);
  expect(clientGraph(packages, 'native').nodes.map((node) => node.id)).toEqual(['plugin:a', 'slot:page']);
  expect(clientGraph(packages, 'native', HOST_SLOT_METADATA).nodes[1]!.detail).toContain('full page');
  const services = { ...snapshot, services: [], consumers: [], edges: [], packages: [], clientPackages: packages };
  expect(renderToStaticMarkup(createElement(BrainView, { services }))).toContain('a.cards');
  expect(renderToStaticMarkup(createElement(BrainView, { services, initialGraph: 'backend' }))).not.toContain(
    'a.cards',
  );
});

it.each([
  ['plugin:git', 'git', 3, 'po/git-private'],
  ['service:po/fs', 'po/fs', 1, 'reader'],
] as const)('lists direct connections for the selected node %s', (initialSelection, label, count, connection) => {
  const markup = renderToStaticMarkup(
    createElement(BrainView, {
      services: { ...snapshot, diagnostics: ['Some services could not be inspected.'] },
      initialSelection,
    }),
  );
  expect(markup).toMatch(new RegExp(`<h2[^>]*>${label}</h2>`));
  expect(markup).toContain(`Connected (${count})`);
  expect(markup).toContain(`<span class="font-mono">${connection}</span>`);
  expect(markup).toContain('Coverage notes (1)');
  expect(markup).toContain('Some services could not be inspected.');
});

it('does not carry a backend selection into the web graph', () => {
  const web: PoWebBrainMetadata = {
    version: 1,
    slots: [{ name: 'cards', scope: 'session', kind: 'component' }],
    fills: [],
    diagnostics: [],
  };
  const markup = renderToStaticMarkup(
    createElement(BrainView, {
      services: { ...snapshot, packages: [{ scope, owner: pkg('cards'), web, native: null }] },
      initialGraph: 'web',
      initialSelection: 'service:po/fs',
    }),
  );
  expect(markup).toContain('All nodes (2)');
  expect(markup).toContain('Pick a node to see what it connects to.');
  expect(markup).not.toContain('po/fs');
  expect(markup).toContain('stroke-dasharray="4 3"');
});

it('distinguishes a pending snapshot from a graph with no native metadata', () => {
  const loading = renderToStaticMarkup(createElement(BrainView, { services: snapshot, state: 'loading' }));
  expect(loading).toContain('Reading the Brain snapshot');
  expect(loading).not.toContain('Nothing to map yet');

  const empty = renderToStaticMarkup(createElement(BrainView, { services: snapshot, initialGraph: 'native' }));
  expect(empty).toContain('Nothing to map yet');
  expect(empty).toContain('No native slot metadata yet.');
  expect(empty).not.toContain('aria-label="Selection"');
});

it('keeps oversized graphs browsable without allowing motion to be enabled', () => {
  const services = Array.from({ length: MAX_BRAIN_SIMULATION_NODES }, (_, i) => ({
    ...service(`po/test-${i}`, true),
    owner: pkg('provider'),
  }));
  const markup = renderToStaticMarkup(
    createElement(BrainView, {
      services: { ...snapshot, services, consumers: [], edges: [] },
      simulation: { enabled: false, onChange: () => {} },
    }),
  );
  expect(markup).toContain(`Layout is paused above ${MAX_BRAIN_SIMULATION_NODES} nodes.`);
  expect(markup).toContain(`All nodes (${services.length + 1})`);
  expect(markup).toMatch(/<button(?=[^>]*role="switch")(?=[^>]*\sdisabled="")[^>]*>[^]*?Motion<\/label>/u);
});

it('offers Refresh inside a failed read, and promises an unchanged session only for a session', () => {
  const failed = renderToStaticMarkup(
    createElement(BrainView, { services: snapshot, state: 'error', scope: 'session', onRefresh: () => {} }),
  );
  expect(failed).toContain('The Brain snapshot could not be read');
  expect(failed).toContain('role="alert"');
  expect(failed).toContain('Your session is unchanged.');
  // One Refresh only: the header does not repeat the empty state's action.
  expect(failed.match(/Refresh/gu)).toHaveLength(1);
  const host = renderToStaticMarkup(
    createElement(BrainView, { services: snapshot, state: 'error', scope: 'host', onRefresh: () => {} }),
  );
  expect(host).not.toContain('Your session is unchanged.');
  const noRefresh = renderToStaticMarkup(createElement(BrainView, { services: snapshot, state: 'error' }));
  expect(noRefresh).toContain('The Brain snapshot could not be read');
  expect(noRefresh).not.toContain('Refresh');
  // A populated map keeps one quiet Refresh in its header, busy while a read is in flight.
  const busy = renderToStaticMarkup(
    createElement(BrainView, { services: snapshot, scope: 'session', refreshing: true, onRefresh: () => {} }),
  );
  expect(busy).toMatch(/<button(?=[^>]*aria-disabled="true")(?=[^>]*aria-busy="true")[^>]*>Refresh<\/button>/u);
  expect(busy).toContain('Session snapshot');
});

it('drops the visible heading and description in a tab, keeping a heading for assistive technology', () => {
  const tab = renderToStaticMarkup(createElement(BrainView, { services: snapshot, scope: 'session', chrome: 'tab' }));
  expect(tab).toContain('<h1 class="sr-only">Brain</h1>');
  expect(tab).not.toContain('What this scope can reach');
  expect(tab).toContain('Session snapshot');
});

const cardsWeb: PoWebBrainMetadata = {
  version: 1,
  slots: [{ name: 'cards', scope: 'session', kind: 'component' }],
  fills: [{ id: 'f0', slot: 'cards', scope: 'session', placement: 'verified' }],
  diagnostics: [],
};
const withWeb = { ...snapshot, packages: [{ scope, owner: pkg('git'), web: cardsWeb, native: null }] };

it('maps every layer in one All view with layer chips, search and a layer-grouped inspector', () => {
  const markup = renderToStaticMarkup(
    createElement(BrainView, { services: withWeb, initialGraph: 'all', initialSelection: 'plugin:git' }),
  );
  expect(markup).toMatch(/<button[^>]*role="tab"[^>]*aria-selected="true"[^>]*>All<\/button>/u);
  expect(markup).toContain('aria-label="Graph"');
  expect(markup).toContain('>Layers</button>');
  // Host scope supplies no session reads, so their layers have no chips.
  expect(markup).not.toContain('>Lifecycle<');
  expect(markup).toContain('aria-label="Search the map"');
  expect(markup).toContain('Backend (3)');
  expect(markup).toContain('Web (1)');

  const webOnly = renderToStaticMarkup(
    createElement(BrainView, {
      services: withWeb,
      initialGraph: 'all',
      initialLayers: ['web'],
      initialSelection: 'plugin:git',
    }),
  );
  expect(webOnly).toContain('All nodes (2)');
  expect(webOnly).toContain('>Layers (1 of 3)</button>');
  expect(webOnly).not.toContain('Backend (');

  const searched = renderToStaticMarkup(
    createElement(BrainView, { services: withWeb, initialGraph: 'all', initialQuery: 'git' }),
  );
  expect(searched).toMatch(/All nodes \(2 of \d+\)/u);
  expect(searched).toMatch(/<details[^>]*open=""/u);
});

it('folds nodes into their only owning plugin, keeping shared nodes and plugin wiring', () => {
  const graph = collapseToPlugins({
    nodes: ['plugin:a', 'plugin:b', 'slot:x', 'slot:y', 'service:z'].map((id) => ({
      id,
      label: id,
      role: 'slot' as const,
      detail: '',
    })),
    links: [
      { source: 'plugin:a', target: 'slot:x', kinds: ['fills'] },
      { source: 'plugin:b', target: 'slot:x', kinds: ['fills'] },
      { source: 'plugin:a', target: 'slot:y', kinds: ['declares'] },
      { source: 'slot:y', target: 'service:z', kinds: ['consumes'] },
    ],
  });
  expect(graph.nodes.map((node) => node.id)).toEqual(['plugin:a', 'plugin:b', 'slot:x', 'service:z']);
  expect(graph.nodes[0]!.detail).toContain('Groups 1 owned nodes.');
  expect(graph.links.map((link) => `${link.source} ${link.kinds.join(', ')} ${link.target}`)).toEqual([
    'plugin:a fills slot:x',
    'plugin:b fills slot:x',
    'plugin:a consumes service:z',
  ]);
});

it('collapses an All map over the layout limit into plugins, with a way to show every node', () => {
  const services = Array.from({ length: MAX_BRAIN_SIMULATION_NODES }, (_, i) => ({
    ...service(`po/test-${i}`, true),
    owner: pkg('provider'),
  }));
  const markup = renderToStaticMarkup(
    createElement(BrainView, { services: { ...snapshot, services, consumers: [], edges: [] }, initialGraph: 'all' }),
  );
  expect(markup).toContain(`Over ${MAX_BRAIN_SIMULATION_NODES} nodes`);
  expect(markup).toContain('>Show every node<');
  expect(markup).toContain('All nodes (1)');
});

it('shows a phone list instead of the map, with roles and no motion', () => {
  const markup = renderToStaticMarkup(
    createElement(BrainView, {
      services: withWeb,
      initialGraph: 'all',
      phone: true,
      simulation: { enabled: false, onChange: () => {} },
    }),
  );
  expect(markup).not.toContain('data-graph=');
  expect(markup).not.toContain('<details');
  expect(markup).toMatch(/<h2[^>]*>All nodes \(\d+\)<\/h2>/u);
  expect(markup).toContain('>Plugin</span>');
  // One view picker instead of a row of tabs, and no motion where there is no map.
  expect(markup).toMatch(/<button(?=[^>]*role="combobox")(?=[^>]*aria-label="Graph")[^>]*>/u);
  expect(markup).not.toContain('role="tab"');
  expect(markup).not.toContain('role="switch"');
  expect(markup).not.toContain('lg:grid-cols-');
});

it('renders lifecycle independently of backend failures, distinguishing read states and omitting the slot legend', () => {
  const graph = lifecycleGraph(
    {
      ready: true,
      hooks: [
        {
          event: 'agent_settled',
          source: 'git',
          order: 0,
          name: 'record-settle',
          description: 'Records session idle.',
          stats: { calls: 0, errors: 0, totalDurationMs: 0, maxDurationMs: 0, lastDurationMs: null },
        },
      ],
    },
    [],
  );
  const data = { revision: 1, ready: true, graph, diagnostics: ['Raw lifecycle coverage.'] };
  const render = (lifecycle?: BrainLifecycleGraph | 'loading' | 'error') =>
    renderToStaticMarkup(
      createElement(BrainView, {
        services: snapshot,
        state: 'error',
        initialGraph: 'lifecycle',
        lifecycle,
        initialSelection: graph.nodes.find(({ role }) => role === 'hook')?.id,
        onRefresh() {},
      }),
    );
  expect(render()).not.toContain('>Lifecycle<');
  expect(render('loading')).toContain('Reading lifecycle hooks');
  expect(render('error')).toContain('Lifecycle hooks could not be read');
  expect(render('error')).toContain('Refresh');
  const empty = { ...data, graph: { nodes: [], links: [] } };
  expect(render(empty)).toContain('No lifecycle hooks');
  const unavailable = render({ ...empty, revision: null, ready: false });
  expect(unavailable).toContain('Lifecycle hooks are unavailable');
  expect(unavailable).not.toContain('No lifecycle hooks');
  const populated = render(data);
  for (const copy of [
    '>Lifecycle<',
    'Event</span>',
    'Hook</span>',
    'Raw lifecycle coverage.',
    'Timings: not measured.',
    'All nodes (3)',
  ]) {
    expect(populated).toContain(copy);
  }
  expect(populated).not.toContain('Slot</span>');
  expect(populated).not.toContain('The Brain snapshot could not be read');
});

it('localizes Brain chrome and counts while leaving graph names, details and diagnostics raw', () => {
  registerLocaleCatalog('zh-CN', {
    'help.brain.title': '大脑',
    'help.brain.backend': '后端',
    'help.brain.service': '公共服务',
    'help.brain.lifecycle': '生命周期',
    'help.brain.connected': '连接（{count}）',
    'help.brain.allNodes': '所有节点（{count}）',
    'help.brain.coverageNotes': '覆盖说明（{count}）',
    'help.brain.motion': '动态效果',
    'help.brain.reading': '正在读取大脑快照…',
    'help.brain.readFailed': '无法读取大脑快照',
    'help.brain.emptyNative': '尚无原生插槽元数据。',
    'help.brain.sessionSnapshot': '会话快照',
    'help.brain.workspaceSnapshot': '工作区快照',
    'help.brain.hostSnapshot': '主机快照',
    'help.brain.refresh': '刷新',
  });
  setLocale('zh-CN');
  bindSessionApiWorkspace(() => 'w');
  try {
    const markup = renderToStaticMarkup(
      createElement(BrainView, {
        services: { ...snapshot, diagnostics: ['Raw coverage note.'] },
        initialSelection: 'service:po/fs',
        simulation: { enabled: false, onChange: () => {} },
      }),
    );
    for (const copy of [
      '大脑',
      '后端',
      '公共服务',
      '连接（1）',
      '覆盖说明（1）',
      '动态效果',
      'po/fs',
      'reader',
      'Public host service.',
      'Raw coverage note.',
      'consumes',
    ]) {
      expect(markup).toContain(copy);
    }
    const failed = renderToStaticMarkup(
      createElement(BrainView, { services: snapshot, state: 'error', onRefresh: () => {} }),
    );
    expect(failed).toContain('无法读取大脑快照');
    expect(failed).toContain('刷新');
    const empty = renderToStaticMarkup(createElement(BrainView, { services: snapshot, initialGraph: 'native' }));
    expect(empty).toContain('尚无原生插槽元数据。');
    for (const [props, label] of [
      [{ sessionId: 's' }, '会话快照'],
      [{ sessionId: null, workspaceId: 'w' }, '工作区快照'],
      [{ sessionId: null, dashboardApi: { key: 'local', request: async () => new Response() } }, '主机快照'],
    ] as const) {
      const page = renderToStaticMarkup(createElement(BrainPage, props));
      expect(page).toContain(label);
      expect(page).toContain('刷新');
      expect(page).toContain('正在读取大脑快照…');
      expect(page.includes('>生命周期<')).toBe(Boolean(props.sessionId));
    }
  } finally {
    resetLocaleForTests();
    bindSessionApiWorkspace(() => undefined);
  }
});

it.each([
  ['loading', 'Reading peer information'],
  [peersGraph(undefined, true), 'Peer information unavailable'],
  [peersGraph({ peers: [] }, true), 'No other reachable peers'],
] as const)('distinguishes peer read states from a failed service snapshot (%j)', (peers, title) => {
  const markup = renderToStaticMarkup(
    createElement(BrainView, { services: snapshot, state: 'error', peers, initialGraph: 'peers' }),
  );
  expect(markup).toContain(title);
  expect(markup).not.toContain('The Brain snapshot could not be read');
  expect(markup).not.toContain('data-graph=');
});

it('renders a self-only session with its profile and capabilities alongside a quiet note', () => {
  const selfOnly = peersGraph(
    {
      peers: [
        {
          sessionId: 'self',
          name: 'Dev Po',
          self: true,
          trustedAssistant: true,
          profile: { id: 'p-dev', label: 'Dev Po' },
          capabilities: {
            configured: [{ kind: 'skill', source: 'pkg', name: 'planned-skill' }],
            applied: [{ kind: 'tool', source: 'pkg', name: 'live-tool' }],
          },
        },
      ],
    },
    true,
  );
  const markup = renderToStaticMarkup(
    createElement(BrainView, {
      services: snapshot,
      state: 'error',
      peers: selfOnly,
      initialGraph: 'peers',
      initialSelection: 'peer:self',
    }),
  );
  expect(markup).toContain('data-graph="peers"');
  expect(markup).toContain('No other reachable sessions yet.');
  expect(markup).toContain('Dev Po');
  expect(markup).toContain('>Assistant<');
  expect(markup).toContain('live-tool');
  expect(markup).toContain('>live<');
  expect(markup).not.toContain('Contact ID');
});

it('still shows the Assistant badge for a legacy remote peer node marked only with the old field', () => {
  const current = peersGraph(
    {
      peers: [
        { sessionId: 'self', name: 'Caller', self: true, capabilities: { configured: [], applied: [] } },
        { sessionId: 'legacy-peer', name: 'Legacy', capabilities: { configured: [], applied: [] } },
      ],
    },
    true,
  );
  const legacy = {
    ...current,
    nodes: current.nodes.map((node) =>
      // po-assistant-terminology: ignore - legacy remote host field.
      node.id === 'peer:legacy-peer' ? { ...node, bot: true } : node,
    ),
  };
  const markup = renderToStaticMarkup(
    createElement(BrainView, {
      services: snapshot,
      peers: legacy,
      initialGraph: 'peers',
      initialSelection: 'peer:legacy-peer',
    }),
  );
  expect(markup).toContain('>Assistant<');
});

it('shows Contact ID only for reachable non-self peers and maps direct tools in Web All', () => {
  const peerGraph = peersGraph(
    {
      peers: [
        { sessionId: 'self', name: 'Caller', self: true, capabilities: { configured: [], applied: [] } },
        {
          sessionId: 'assistant-atlas',
          name: 'Atlas',
          trustedAssistant: true,
          capabilities: {
            configured: [{ kind: 'skill', source: 'pkg', name: 'deploy' }],
            applied: [{ kind: 'tool', source: 'pkg', name: 'ship' }],
          },
        },
      ],
    },
    true,
  );
  const markup = renderToStaticMarkup(
    createElement(BrainView, {
      services: snapshot,
      peers: peerGraph,
      skills: {
        revision: 1,
        ready: true,
        graph: { nodes: [], links: [] },
        diagnostics: [],
        capabilities: [{ kind: 'tool', source: 'git', name: 'direct_status', active: true, discoverable: true }],
      },
      initialGraph: 'all',
      initialSelection: 'peer:assistant-atlas',
    }),
  );
  expect(markup).toContain('Contact ID');
  expect(markup).toContain('assistant-atlas');
  expect(markup).toContain('>Assistant<');
  expect(markup).toContain('direct_status');
});
