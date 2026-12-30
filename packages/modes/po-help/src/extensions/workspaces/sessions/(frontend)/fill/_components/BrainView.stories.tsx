import type { BrainServicesSnapshot, PoWebBrainMetadata } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import {
  Badge,
  Button,
  ConnectorIcon,
  EmptyState,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-web-components';
import { useId, useState, type CSSProperties } from 'react';

import {
  backendGraph,
  brainLinkLabel,
  lifecycleGraph,
  peersGraph,
  promptGraph,
  skillsGraph,
  unifiedGraph,
  type BrainGraphSelection,
  type BrainNode,
} from '../../../../../../types/brainGraph';
import { BrainView, type BrainViewProps } from './BrainView';

const globalScope = { id: 'host#1', level: 'host' } as const;
const session = { id: 'session#2', level: 'session' } as const;
const host = { kind: 'host', packageName: null, origin: 'unknown' } as const;
const pkg = (name: string, origin: 'po' | 'personal' = 'po') =>
  ({ kind: 'package', packageName: `@agimon-ai/${name}`, origin }) as const;

const PLUGINS = ['po-help', 'po-codemode', 'po-git', 'po-runner', 'po-task', 'po-author', 'po-browse', 'po-voice'];
const SERVICES = [
  { name: 'po/codemode', owner: pkg('po-codemode'), public: true, description: 'Register code-mode namespaces.' },
  { name: 'po/fs', owner: host, public: true, description: 'Read and change files.' },
  { name: 'po/shell', owner: host, public: true, description: 'Run commands.' },
  { name: 'po/config', owner: host, public: true, description: 'Session configuration.' },
  { name: 'po/server-scope', owner: host, public: false, description: null },
  { name: 'po/runner', owner: pkg('po-runner'), public: true, description: 'Supervised commands.' },
  { name: 'po/tasks', owner: pkg('po-task'), public: true, description: 'Task lists.' },
  { name: 'po/git-worktrees', owner: pkg('po-git'), public: false, description: null },
  { name: 'po/private-cache', owner: pkg('po-author'), public: false, description: null },
];
/** Which plugins inject which services; po-git, po-runner and po-task contribute to code mode. */
const USES: Record<string, string[]> = {
  'po-help': ['po/fs', 'po/config', 'po/server-scope'],
  'po-codemode': ['po/fs', 'po/shell', 'po/server-scope'],
  'po-git': ['po/codemode', 'po/shell', 'po/git-worktrees', 'po/server-scope'],
  'po-runner': ['po/codemode', 'po/shell', 'po/server-scope'],
  'po-task': ['po/codemode', 'po/tasks', 'po/server-scope'],
  'po-author': ['po/fs', 'po/private-cache', 'po/runner'],
  'po-browse': ['po/config', 'po/tasks'],
  'po-voice': ['po/config'],
};

const meta = (slots: string[], fills: string[]): PoWebBrainMetadata => ({
  version: 1,
  slots: slots.map((name) => ({ name, scope: 'session', kind: 'component' })),
  fills: fills.map((slot, index) => ({ id: `fill-${index}`, slot, scope: 'session', placement: 'verified' })),
  diagnostics: [],
});

const services: BrainServicesSnapshot = {
  scope: session,
  scopes: [globalScope, session],
  packages: [
    {
      scope: session,
      owner: pkg('po-help'),
      web: meta(['po-help.guides'], ['page', 'po-help.guides']),
      native: meta(['po-help.guides'], ['po-help.guides']),
    },
    {
      scope: session,
      owner: pkg('po-runner'),
      web: meta([], ['activity.runners', 'composer-actions']),
      native: meta([], ['activity.runners']),
    },
    { scope: session, owner: pkg('po-git'), web: meta([], ['activity.git', 'session-menu']), native: null },
    { scope: session, owner: pkg('po-author'), web: meta(['po-author.open-source'], ['context']), native: null },
    {
      scope: session,
      owner: pkg('po-voice', 'personal'),
      web: meta([], ['overlay', 'composer-actions']),
      native: null,
    },
  ],
  services: SERVICES.map((service) => ({
    id: `${session.id}:service:${service.name}`,
    name: service.name,
    scope: session,
    visibleFrom: session,
    owner: service.owner,
    public: service.public,
    description: service.description,
  })),
  consumers: [
    ...PLUGINS.map((name) => ({
      id: `${session.id}:consumer:@agimon-ai/${name}`,
      name: `@agimon-ai/${name}`,
      scope: session,
      owner: pkg(name, name === 'po-voice' ? 'personal' : 'po'),
    })),
    { id: `${session.id}:consumer:fiber:61`, name: 'fiber#61', scope: session, owner: pkg('po-help') },
  ],
  edges: [
    ...Object.entries(USES).flatMap(([name, used]) =>
      used.map((service) => ({
        consumer: `${session.id}:consumer:@agimon-ai/${name}`,
        service: `${session.id}:service:${service}`,
        name: service,
        status: 'resolved' as const,
      })),
    ),
    {
      consumer: `${session.id}:consumer:fiber:61`,
      service: `${session.id}:service:po/fs`,
      name: 'po/fs',
      status: 'resolved',
    },
    { consumer: `${session.id}:consumer:@agimon-ai/po-help`, service: null, name: 'po/optional', status: 'waiting' },
  ],
  diagnostics: ['Coverage: declared injections only. Runtime lookups are not tracked.'],
};

const lifecycle = {
  revision: 3,
  ready: true,
  graph: lifecycleGraph(
    {
      ready: true,
      hooks: [
        {
          event: 'agent_settled',
          order: 0,
          source: '@agimon-ai/po-task',
          name: 'remind-about-tasks',
          description: 'Reminds the agent about unfinished tasks after a turn.',
          stats: { calls: 5, errors: 0, totalDurationMs: 27, maxDurationMs: 8, lastDurationMs: 4 },
        },
        {
          event: 'agent_settled',
          order: 1,
          source: '@agimon-ai/po-voice',
          name: 'read-reply',
          description: 'Reads the reply aloud when voice is on.',
          when: { state: { voice: 'on' }, attribution: { kind: 'mode', name: 'voice' } },
          stats: { calls: 0, errors: 0, totalDurationMs: 0, maxDurationMs: 0, lastDurationMs: null },
        },
        {
          event: 'agent_settled',
          order: 2,
          source: '@agimon-ai/po-wake',
          name: 'plan-next-wake',
          description: 'Plans when this session should wake next.',
          stats: { calls: 5, errors: 0, totalDurationMs: 10, maxDurationMs: 4, lastDurationMs: 1 },
        },
        {
          event: 'operation_after',
          order: 0,
          source: '@agimon-ai/po-lint',
          name: 'track-file-edit',
          description: 'Queues changed files for review.',
          stats: { calls: 14, errors: 1, totalDurationMs: 49, maxDurationMs: 9, lastDurationMs: 2 },
        },
        {
          event: 'operation_before',
          order: 0,
          source: '@agimon-ai/po-lint',
          name: 'check-edit',
          description: 'Checks file edits before they run.',
          stats: { calls: 14, errors: 0, totalDurationMs: 70, maxDurationMs: 9, lastDurationMs: 5 },
        },
      ],
    },
    services.packages,
  ),
  diagnostics: ['Pi extension hooks, ownerless hub listeners and detached work are not measured.'],
} satisfies NonNullable<BrainViewProps['lifecycle']>;
const lifecyclePending = {
  revision: 3,
  ready: false,
  graph: { nodes: [], links: [] },
  diagnostics: ['The session has not finished applying its lifecycle hooks.'],
};
const contribution = (
  id: string,
  section: string,
  kind: 'core' | 'resource' | 'tool' | 'hook',
  sources: string[],
  tokens: number,
  attribution: 'exact' | 'shared' = 'exact',
) => ({
  id,
  section,
  owner: { kind, sources, name: id },
  operation: kind === 'hook' ? ('append' as const) : ('base' as const),
  attribution,
  span: { start: 0, end: tokens },
  tokens,
});
const promptSnapshot = {
  revision: 4,
  stage: 'effective' as const,
  estimator: 'gpt-tokenizer',
  totalTokens: 5210,
  sections: [
    { key: 'po', placement: 'committed' as const, fingerprint: 'a', tokens: 2100, changed: false },
    { key: 'po-tools', placement: 'committed' as const, fingerprint: 'b', tokens: 1480, changed: false },
    {
      key: 'po-skill-codemode-how-to-task',
      placement: 'committed' as const,
      fingerprint: 'c',
      tokens: 90,
      changed: false,
    },
    { key: 'po-context-tasks', placement: 'committed' as const, fingerprint: 'd', tokens: 240, changed: true },
    { key: 'po-session', placement: 'committed' as const, fingerprint: 'e', tokens: 180, changed: false },
    { key: 'po-hooks', placement: 'committed' as const, fingerprint: 'f', tokens: 820, changed: false },
    { key: 'po-mode-help', placement: 'request-tail' as const, fingerprint: 'g', tokens: 300, changed: false },
  ],
  removed: [],
  contributions: [
    contribution('base', 'po', 'core', [], 2100),
    contribution('read', 'po-tools', 'tool', ['@agimon-ai/po-codemode'], 620),
    contribution('bash', 'po-tools', 'tool', ['@agimon-ai/po-runner'], 560),
    contribution('guidelines', 'po-tools', 'tool', ['@agimon-ai/po-codemode', '@agimon-ai/po-runner'], 300, 'shared'),
    contribution('codemode-how-to-task', 'po-skill-codemode-how-to-task', 'resource', ['@agimon-ai/po-task'], 90),
    contribution('tasks', 'po-context-tasks', 'resource', ['@agimon-ai/po-task'], 240),
    contribution('session', 'po-session', 'core', [], 180),
    contribution('git-status', 'po-hooks', 'hook', ['@agimon-ai/po-git'], 520),
    contribution('remind', 'po-hooks', 'hook', ['@agimon-ai/po-task'], 300),
    contribution('help-mode', 'po-mode-help', 'hook', ['@agimon-ai/po-help'], 300),
  ],
};
const prompt = {
  revision: 4,
  ready: true,
  graph: promptGraph(promptSnapshot, services.packages),
  contributions: promptSnapshot.contributions,
  diagnostics: ['Tokens are gpt-tokenizer estimates. Cache placement is structural.'],
} satisfies NonNullable<BrainViewProps['prompt']>;
const skill = (name: string, source: string, relations?: { kind: 'requires' | 'references'; skill: string }[]) => ({
  name,
  source: `@agimon-ai/${source}`,
  kind: 'skill' as const,
  active: true,
  discoverable: true,
  ...(relations ? { relations: relations.map((relation) => ({ ...relation, evidence: 'declared' as const })) } : {}),
});
const skillsResult = skillsGraph(
  [
    skill('help-how-to-help', 'po-help', [{ kind: 'references', skill: 'codemode-how-to-brain' }]),
    skill('codemode-how-to-brain', 'po-help', [{ kind: 'references', skill: 'help-how-to-codemode-plugin' }]),
    skill('help-how-to-codemode-plugin', 'po-help', [{ kind: 'requires', skill: 'codemode-how-to-scaffold' }]),
    skill('codemode-how-to-scaffold', 'po-scaffold', []),
    skill('codemode-how-to-task', 'po-task'),
    skill('codemode-how-to-git', 'po-git', [{ kind: 'references', skill: 'codemode-how-to-task' }]),
  ],
  services.packages,
  [
    { name: 'tasks', source: '@agimon-ai/po-task', summary: 'Task lists.', guide: 'codemode-how-to-task' },
    { name: 'brain', source: '@agimon-ai/po-help', summary: 'Read this map.', guide: 'codemode-how-to-brain' },
  ],
);
const skills = {
  revision: 4,
  ready: true,
  graph: skillsResult.graph,
  diagnostics: ['1 skill has no declared or parsed relations.'],
  capabilities: [
    { kind: 'tool' as const, source: '@agimon-ai/po-codemode', name: 'exec', active: true, discoverable: true },
    { kind: 'tool' as const, source: '@agimon-ai/po-task', name: 'task_list', active: true, discoverable: true },
  ],
  namespaces: [{ name: 'tasks', equivalentService: 'po/tasks' }],
} satisfies NonNullable<BrainViewProps['skills']>;

const storyPeers = peersGraph(
  {
    peers: [
      {
        sessionId: 'self',
        name: 'Release',
        self: true,
        trustedAssistant: true,
        profile: { id: 'release', label: 'Release Ops' },
        capabilities: {
          configured: [{ kind: 'skill', source: '@agimon-ai/po-git', name: 'codemode-how-to-git' }],
          applied: [
            { kind: 'tool', source: '@agimon-ai/po-codemode', name: 'exec' },
            { kind: 'skill', source: '@agimon-ai/po-task', name: 'codemode-how-to-task' },
          ],
        },
      },
      {
        sessionId: 'lead',
        name: 'Lead',
        coordinator: true,
        trustedAssistant: true,
        capabilities: {
          configured: [],
          applied: [{ kind: 'skill', source: '@agimon-ai/po-help', name: 'codemode-how-to-brain' }],
        },
      },
      {
        sessionId: 'build',
        name: 'Build',
        coordinated: true,
        trustedAssistant: true,
        profile: { id: 'build', label: 'Build Assistant' },
        capabilities: {
          configured: [{ kind: 'skill', source: 'ops', name: 'release-check' }],
          applied: [{ kind: 'tool', source: 'ops', name: 'deploy' }],
        },
      },
    ],
  },
  true,
);

const storySelfOnlyPeers = peersGraph(
  {
    peers: [
      {
        sessionId: 'self',
        name: 'Release',
        self: true,
        trustedAssistant: true,
        profile: { id: 'release', label: 'Release Ops' },
        capabilities: {
          configured: [{ kind: 'skill', source: '@agimon-ai/po-git', name: 'codemode-how-to-git' }],
          applied: [{ kind: 'tool', source: '@agimon-ai/po-codemode', name: 'exec' }],
        },
      },
    ],
  },
  true,
);

// Selection and view controls use local React state only. No infrastructure hooks or effects.
function Target({
  dark = false,
  state = 'populated',
  selection,
  graph = 'backend',
  simulationState,
  lifecycle,
  prompt: promptRead,
  skills: skillsRead,
  peers: peersRead,
  snapshot = services,
  query,
  phone,
  scope,
  chrome,
  layers,
  now,
}: {
  dark?: boolean;
  state?: BrainViewProps['state'];
  selection?: string;
  graph?: BrainGraphSelection;
  simulationState?: 'ready' | 'saving' | 'error';
  lifecycle?: BrainViewProps['lifecycle'];
  prompt?: BrainViewProps['prompt'];
  skills?: BrainViewProps['skills'];
  peers?: BrainViewProps['peers'];
  snapshot?: BrainServicesSnapshot;
  query?: string;
  phone?: boolean;
  scope?: BrainViewProps['scope'];
  chrome?: BrainViewProps['chrome'];
  layers?: BrainViewProps['initialLayers'];
  now?: number;
}) {
  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!;
  const [simulating, setSimulating] = useState(false);
  return (
    <div
      style={
        { ...themeCssVariables(theme), colorScheme: theme.scheme, maxWidth: phone ? 390 : undefined } as CSSProperties
      }
    >
      <BrainView
        services={snapshot}
        state={state}
        initialSelection={selection}
        initialGraph={graph}
        initialQuery={query}
        phone={phone}
        scope={scope}
        chrome={chrome}
        initialLayers={layers}
        lifecycle={lifecycle}
        prompt={promptRead}
        skills={skillsRead}
        peers={peersRead}
        now={now}
        peerSessionAction={peersRead ? (peerId) => (peerId === 'lead' ? () => undefined : undefined) : undefined}
        onRefresh={() => {}}
        onReadPromptText={async (query) => {
          const target = 'section' in query ? query.section : query.contribution;
          return `## ${target}\nFixture text for ${target}. The live map reads it only on request.`;
        }}
        simulation={
          simulationState
            ? {
                enabled: simulating,
                pending: simulationState === 'saving',
                error:
                  simulationState === 'error' ? 'Simulation could not be changed. Your graph is unchanged.' : undefined,
                onChange: simulationState === 'ready' ? setSimulating : () => {},
              }
            : undefined
        }
      />
    </div>
  );
}

const selected = 'service:po/shell';

export default { title: 'Help/Brain', component: BrainView, tags: ['style-system', 'web'] };
export const Playground = { render: () => <Target /> };
export const PlaygroundDark = { render: () => <Target dark /> };
export const Populated = { render: () => <Target selection={selected} /> };
export const PopulatedDark = { render: () => <Target dark selection={selected} /> };
export const Loading = { render: () => <Target state="loading" /> };
export const LoadingDark = { render: () => <Target dark state="loading" /> };
export const Empty = { render: () => <Target state="empty" /> };
export const EmptyDark = { render: () => <Target dark state="empty" /> };
export const Error = { render: () => <Target state="error" /> };
export const ErrorDark = { render: () => <Target dark state="error" /> };
export const Plugin = { render: () => <Target selection="plugin:@agimon-ai/po-git" /> };
export const PluginDark = { render: () => <Target dark selection="plugin:@agimon-ai/po-git" /> };

export const Slots = { render: () => <Target graph="web" selection="slot:composer-actions" /> };
export const SlotsDark = { render: () => <Target dark graph="web" selection="slot:composer-actions" /> };
export const Native = { render: () => <Target graph="native" /> };
export const NativeDark = { render: () => <Target dark graph="native" /> };

export const Simulation = { render: () => <Target simulationState="ready" /> };
export const SimulationDark = { render: () => <Target dark simulationState="ready" /> };
export const SimulationSaving = { render: () => <Target simulationState="saving" /> };
export const SimulationError = { render: () => <Target simulationState="error" /> };

const lifecycleSelection = lifecycle.graph.nodes.find((node) => node.label === 'remind-about-tasks')?.id;
export const Lifecycle = {
  tags: ['mockup'],
  render: () => <Target graph="lifecycle" lifecycle={lifecycle} selection={lifecycleSelection} />,
};
export const LifecycleDark = {
  tags: ['mockup'],
  render: () => <Target dark graph="lifecycle" lifecycle={lifecycle} selection={lifecycleSelection} />,
};
export const LifecycleUnavailable = {
  tags: ['mockup'],
  render: () => <Target graph="lifecycle" lifecycle={lifecyclePending} />,
};

const promptSelection = 'section:po-hooks';
export const Prompt = {
  render: () => (
    <Target graph="prompt" lifecycle={lifecycle} prompt={prompt} skills={skills} selection={promptSelection} />
  ),
};
export const PromptDark = {
  render: () => (
    <Target dark graph="prompt" lifecycle={lifecycle} prompt={prompt} skills={skills} selection={promptSelection} />
  ),
};
const skillsSelection = skills.graph.nodes.find((node) => node.label === 'codemode-how-to-brain')?.id;
export const Skills = {
  // The namespace nodes have no approved render yet.
  tags: ['mockup'],
  render: () => (
    <Target graph="skills" lifecycle={lifecycle} prompt={prompt} skills={skills} selection={skillsSelection} />
  ),
};
export const SkillsDark = {
  tags: ['mockup'],
  render: () => (
    <Target dark graph="skills" lifecycle={lifecycle} prompt={prompt} skills={skills} selection={skillsSelection} />
  ),
};
export const SkillsUnavailable = {
  render: () => (
    <Target
      graph="skills"
      lifecycle={lifecycle}
      prompt={prompt}
      skills={{
        ...lifecyclePending,
        diagnostics: ['Coverage gap: selection is not coherently applied; skill inventory is unavailable.'],
      }}
    />
  ),
};

// The centralized map: every layer merged, grouped by layer in the inspector. Approved target: .tmp/design/po-help/Brain/approved/.
const sessionLayers = { lifecycle, prompt, skills };
export const Unified = {
  render: () => <Target graph="all" {...sessionLayers} selection="plugin:@agimon-ai/po-task" />,
};
export const UnifiedDark = {
  render: () => <Target dark graph="all" {...sessionLayers} selection="plugin:@agimon-ai/po-task" />,
};
const crowded: BrainServicesSnapshot = {
  ...services,
  services: [
    ...services.services,
    ...Array.from({ length: 420 }, (_, index) => ({
      ...services.services[0]!,
      id: `${session.id}:service:po/browse-${index}`,
      name: `po/browse-${index}`,
      owner: pkg('po-browse'),
      description: 'One of many browser services.',
    })),
  ],
};
export const OverLimitCollapsed = {
  render: () => <Target graph="all" snapshot={crowded} selection="plugin:@agimon-ai/po-browse" />,
};
export const PhoneWidth = {
  render: () => <Target phone graph="all" {...sessionLayers} query="task" selection="plugin:@agimon-ai/po-task" />,
};

export const AllWithPeersProduction = {
  tags: ['mockup'],
  render: () => <Target scope="session" graph="all" {...sessionLayers} peers={storyPeers} selection="peer:build" />,
};

export const AllWithPeersProductionDark = {
  tags: ['mockup'],
  render: () => (
    <Target dark scope="session" graph="all" {...sessionLayers} peers={storyPeers} selection="peer:build" />
  ),
};

export const PeersSelfOnlyProductionDark = {
  tags: ['mockup'],
  render: () => <Target dark scope="session" graph="all" {...sessionLayers} peers={storySelfOnlyPeers} />,
};

export const PhoneAllWithPeers = {
  tags: ['mockup'],
  parameters: { viewport: { width: 375, height: 812 } },
  render: () => (
    <Target phone scope="session" graph="all" {...sessionLayers} peers={storyPeers} selection="peer:build" />
  ),
};

// Header variants: a session page names its scope; a session tab drops the visible heading and description.
export const SessionScope = {
  tags: ['mockup'],
  render: () => <Target scope="session" graph="all" {...sessionLayers} selection="plugin:@agimon-ai/po-task" />,
};
export const TabChrome = {
  tags: ['mockup'],
  render: () => (
    <Target scope="session" chrome="tab" graph="all" {...sessionLayers} selection="plugin:@agimon-ai/po-task" />
  ),
};
// Recovery states carry one Refresh, inside the card; only a session promises it is unchanged.
export const ErrorState = { tags: ['mockup'], render: () => <Target scope="session" state="error" /> };
export const ErrorStateDark = { tags: ['mockup'], render: () => <Target dark scope="host" state="error" /> };
export const AllLayersFiltered = {
  tags: ['mockup'],
  render: () => (
    <Target
      scope="session"
      graph="all"
      {...sessionLayers}
      layers={['backend', 'skills']}
      selection="plugin:@agimon-ai/po-task"
    />
  ),
};
// Prompt text opens only on request: capture this story after pressing Show text in the Selection card.
export const PromptTextOpen = {
  tags: ['mockup'],
  render: () => <Target scope="session" graph="prompt" {...sessionLayers} selection={promptSelection} />,
};

// Visual targets only. The existing BrainView has no peer tab or host snapshot copy yet.
const hostService = {
  ...services.services[0]!,
  id: `${globalScope.id}:service:po/codemode`,
  scope: globalScope,
  visibleFrom: globalScope,
};
const hostSnapshot: BrainServicesSnapshot = {
  scope: globalScope,
  scopes: [globalScope],
  packages: [],
  services: [hostService],
  consumers: [{ id: 'host-help', name: '@agimon-ai/po-help', owner: pkg('po-help'), scope: globalScope }],
  edges: [{ consumer: 'host-help', service: hostService.id, name: hostService.name, status: 'resolved' }],
  diagnostics: [],
};

function SnapshotHeading({ scope }: { scope: 'Host' | 'Session' }) {
  return (
    <header>
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="text-2xl font-semibold text-po-hi">Brain</h1>
        <Badge>{scope} snapshot</Badge>
      </div>
      <p className="text-sm text-po-dim">
        {scope === 'Host' ? 'What is available on Studio Mac.' : 'What this session can reach.'}
      </p>
    </header>
  );
}

function HostSnapshotTarget({ dark = false }: { dark?: boolean }) {
  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!;
  return (
    <section
      className="min-h-screen bg-po-bg p-4 font-sans text-po-text"
      style={{ ...themeCssVariables(theme), colorScheme: theme.scheme } as CSSProperties}
    >
      <SnapshotHeading scope="Host" />
      <BrainView chrome="tab" services={hostSnapshot} />
    </section>
  );
}

const noCapabilities = { configured: [], applied: [] };
const caller = { sessionId: 'release', name: 'Release', self: true, capabilities: noCapabilities } as const;
const deploy = { kind: 'tool', source: '@agimon-ai/po-runner', name: 'Deploy' } as const;
const peerFixture = peersGraph(
  {
    peers: [
      caller,
      { sessionId: 'lead', name: 'Lead', coordinator: true, capabilities: noCapabilities },
      {
        sessionId: 'build',
        name: 'Build',
        coordinated: true,
        profile: { id: 'studio-build', label: 'Build profile' },
        capabilities: { configured: [deploy], applied: [] },
      },
      { sessionId: 'docs', name: 'Docs', capabilities: { configured: [], applied: [deploy] } },
    ],
  },
  true,
);
const selfOnly = peersGraph({ peers: [caller] }, true);
const unavailable = peersGraph(undefined, true);
const capabilityId = peerFixture.nodes.find((node) => node.role === 'peer-capability')!.id;
// Navigation evidence is independent of reachability and reporting edges. No real routes are used.
const authorizedSessionIds = new Set(['lead']);
const backendFixture = backendGraph({
  ...services,
  services: services.services.slice(0, 1),
  edges: services.edges.filter(
    (edge) => edge.consumer === `${session.id}:consumer:@agimon-ai/po-git` && edge.name === 'po/codemode',
  ),
});
const MEMBER_STATUS_NOW = Date.parse('2026-12-06T12:00:00.000Z');
const LONG_URL_NOTE =
  'Investigating webhook timeout at https://status.example.internal/incidents/2026-12-06/billing-retry-queue-backoff-analysis-long-unbroken-segment before re-enabling retries';

function formatStoryMemberStatus(status: BrainNode['status'], now: number): string | undefined {
  if (!status) return undefined;
  const expiresMs = Date.parse(status.expiresAt);
  if (!Number.isFinite(expiresMs) || expiresMs <= now) return undefined;
  const text = status.text?.trim() ?? '';
  if (status.busy && text) return `Busy · ${text}`;
  if (status.busy) return 'Busy';
  return text || undefined;
}

const memberStatusPeerFixture = peersGraph(
  {
    peers: [
      caller,
      {
        sessionId: 'lead',
        name: 'Lead',
        coordinator: true,
        status: { busy: true, expiresAt: '2099-01-01T00:00:00.000Z' },
        capabilities: noCapabilities,
      },
      {
        sessionId: 'build',
        name: 'Build',
        coordinated: true,
        profile: { id: 'studio-build', label: 'Build profile' },
        status: { text: 'Reviewing billing retries', expiresAt: '2026-12-06T12:30:00.000Z' },
        capabilities: { configured: [deploy], applied: [] },
      },
      {
        sessionId: 'billing',
        name: 'Billing',
        status: { busy: true, text: LONG_URL_NOTE, expiresAt: '2026-12-06T13:00:00.000Z' },
        capabilities: { configured: [], applied: [deploy] },
      },
      { sessionId: 'docs', name: 'Docs', capabilities: { configured: [], applied: [deploy] } },
    ],
  },
  true,
);

const points: Record<string, readonly [number, number]> = {
  'peer:build': [65, 116],
  'peer:release': [200, 116],
  'peer:lead': [335, 116],
  'peer:billing': [200, 172],
  'profile:studio-build': [65, 224],
  [capabilityId]: [200, 224],
  'peer:docs': [335, 224],
  'plugin:@agimon-ai/po-git': [65, 36],
  'service:po/codemode': [200, 36],
  'plugin:@agimon-ai/po-codemode': [335, 36],
};

const STORY_ROLE_LABEL: Record<string, string> = {
  peer: 'Peer',
  profile: 'Profile',
  'peer-capability': 'Capability',
  plugin: 'Plugin',
  service: 'Service',
};

function PeerTarget({
  dark = false,
  startInAll = false,
  peers = peerFixture,
  initialSelection = capabilityId,
  fixedNow = MEMBER_STATUS_NOW,
  listMode = false,
}: {
  dark?: boolean;
  startInAll?: boolean;
  peers?: typeof peerFixture;
  initialSelection?: string;
  fixedNow?: number;
  listMode?: boolean;
}) {
  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!;
  const markerId = useId();
  const toggleId = useId();
  const [tab, setTab] = useState(startInAll ? 'all' : 'peers');
  const [includePeers, setIncludePeers] = useState(startInAll);
  const [selection, setSelection] = useState(initialSelection);
  const [opened, setOpened] = useState<string>();
  const graph =
    tab === 'all' ? unifiedGraph({ layers: { backend: backendFixture, ...(includePeers ? { peers } : {}) } }) : peers;
  const selectedNode = graph.nodes.find((node) => node.id === selection) ?? graph.nodes[0];
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const reporting = graph.links.filter((link) => link.kinds.includes('reports-to'));
  const evidence = (node: NonNullable<typeof selectedNode>) =>
    graph.links.filter(
      (link) =>
        (link.source === node.id || link.target === node.id) &&
        (link.kinds.includes('configured-for') || link.kinds.includes('applied-in')),
    );
  const content =
    tab === 'peers' && peers.layerStatus.peers === 'unavailable' ? (
      <EmptyState
        icon={<ConnectorIcon />}
        title="Peer information unavailable"
        description="This session’s runtime does not provide peer information. Other Brain views are still available."
      />
    ) : tab === 'peers' && peers.nodes.filter((node) => node.role === 'peer').length <= 1 ? (
      <EmptyState
        icon={<ConnectorIcon />}
        title="No other reachable peers"
        description="Only this session is visible. Other sessions appear here when this session can message them."
      />
    ) : (
      <div className="grid gap-4 md:grid-cols-2">
        <section aria-label="Brain map" className="min-w-0 rounded-lg border border-po-border bg-po-panel p-3">
          <svg
            aria-hidden="true"
            viewBox={tab === 'peers' ? '0 80 400 180' : includePeers ? '0 0 400 260' : '0 0 400 80'}
            className="mx-auto w-full max-w-lg text-po-dim"
          >
            <defs>
              <marker
                id={markerId}
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="8"
                markerHeight="8"
                orient="auto"
              >
                <path d="M 0 0 L 10 5 L 0 10 z" fill="currentColor" />
              </marker>
            </defs>
            {graph.links.map((link) => {
              const [x1, y1] = points[link.source]!;
              const [x2, y2] = points[link.target]!;
              const distance = Math.hypot(x2 - x1, y2 - y1);
              const dx = (x2 - x1) / distance;
              const dy = (y2 - y1) / distance;
              const reports = link.kinds.includes('reports-to');
              return (
                <line
                  key={`${link.source}-${link.target}`}
                  x1={x1 + dx * 10}
                  y1={y1 + dy * 10}
                  x2={x2 - dx * 13}
                  y2={y2 - dy * 13}
                  stroke="currentColor"
                  strokeWidth={reports ? 2 : 1}
                  strokeDasharray={link.kinds.includes('configured-for') ? '4 3' : undefined}
                  markerEnd={reports ? `url(#${markerId})` : undefined}
                />
              );
            })}
            {graph.nodes.map((node) => {
              const [x, y] = points[node.id]!;
              return (
                <g key={node.id} className={node.id === selectedNode?.id ? 'text-po-green' : 'text-po-dim'}>
                  <circle cx={x} cy={y} r="8" stroke="currentColor" fill="var(--po-panel)" strokeWidth="2" />
                  <text x={x} y={y + (node.id === 'peer:build' ? -15 : 25)} textAnchor="middle" fill="var(--po-text)">
                    {node.label.replace('@agimon-ai/', '')}
                  </text>
                </g>
              );
            })}
          </svg>
          {reporting.length > 0 && (
            <ul aria-label="Reporting relationships" className="mb-3 space-y-1 text-sm text-po-dim">
              {reporting.map((link) => (
                <li key={link.source}>
                  {byId.get(link.source)?.label} reports to {byId.get(link.target)?.label}
                </li>
              ))}
            </ul>
          )}
          <ul aria-label="Map nodes" className={tab === 'all' ? 'space-y-1' : 'flex flex-wrap gap-2'}>
            {graph.nodes.map((node) => {
              const displayLabel = node.label.replace('@agimon-ai/', '');
              const statusLine =
                node.role === 'peer' && !node.self ? formatStoryMemberStatus(node.status, fixedNow) : undefined;
              const roleLabel = listMode ? (STORY_ROLE_LABEL[node.role] ?? node.role) : undefined;
              const accessibleLabel = statusLine
                ? roleLabel
                  ? `${displayLabel}, ${roleLabel}, ${statusLine}`
                  : `${displayLabel}, ${statusLine}`
                : undefined;
              const buttonClass =
                tab === 'peers'
                  ? statusLine
                    ? 'h-auto min-h-11 max-w-full flex-col items-start justify-center gap-0.5 py-1.5 text-left whitespace-normal break-words'
                    : 'min-h-11 whitespace-normal break-words'
                  : statusLine
                    ? 'h-auto w-full max-w-full flex-col items-start justify-center gap-0.5 py-1 text-left font-mono whitespace-normal break-all'
                    : 'h-auto w-full justify-start whitespace-normal break-all py-1 text-left font-mono';
              return (
                <li key={node.id} className={statusLine || tab === 'all' ? 'max-w-full' : undefined}>
                  <Button
                    variant={tab === 'peers' ? 'outline' : 'ghost'}
                    className={buttonClass}
                    aria-label={accessibleLabel}
                    aria-pressed={selectedNode?.id === node.id}
                    onClick={() => {
                      setSelection(node.id);
                      setOpened(undefined);
                    }}
                  >
                    {roleLabel ? (
                      <span className="flex flex-wrap items-baseline gap-1.5">
                        <span>{displayLabel}</span>
                        <span className="font-sans text-po-dim">{roleLabel}</span>
                      </span>
                    ) : (
                      displayLabel
                    )}
                    {statusLine && (
                      <span className="block w-full min-w-0 max-w-64 truncate font-sans text-sm text-po-dim">
                        {statusLine}
                      </span>
                    )}
                  </Button>
                </li>
              );
            })}
          </ul>
        </section>
        {selectedNode && (
          <section
            aria-label="Selection"
            className="min-w-0 space-y-3 rounded-lg border border-po-border bg-po-panel p-4"
          >
            <div aria-live="polite">
              <p className="text-sm text-po-dim">Selection</p>
              <h2 className="text-lg font-semibold text-po-hi">{selectedNode.label}</h2>
              <p className="break-words text-sm text-po-dim">{selectedNode.detail}</p>
              {selectedNode.role === 'peer' &&
                !selectedNode.self &&
                (() => {
                  const selectedStatus = formatStoryMemberStatus(selectedNode.status, fixedNow);
                  return selectedStatus ? (
                    <p className="mt-1 text-sm text-po-dim [overflow-wrap:anywhere]">
                      Session status: {selectedStatus}
                    </p>
                  ) : null;
                })()}
              {evidence(selectedNode).length > 0 && (
                <ul className="mt-3 space-y-2" aria-label="Capability evidence">
                  {evidence(selectedNode).map((link) => (
                    <li key={`${link.source}-${link.target}`} className="flex flex-wrap items-center gap-2">
                      <Badge>{brainLinkLabel(link)}</Badge>
                      <span>{byId.get(link.source === selectedNode.id ? link.target : link.source)?.label}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            {selectedNode.sessionId &&
              selectedNode.sessionId !== caller.sessionId &&
              (authorizedSessionIds.has(selectedNode.sessionId) ? (
                <Button className="min-h-11" onClick={() => setOpened(selectedNode.label)}>
                  Open session
                </Button>
              ) : (
                <Badge>Read only</Badge>
              ))}
            {opened && (
              <p role="status" className="text-sm text-po-dim">
                Would open {opened} on Studio Mac in the app.
              </p>
            )}
          </section>
        )}
      </div>
    );
  return (
    <section
      className="min-h-screen space-y-3 bg-po-bg p-4 font-sans text-base text-po-text"
      style={{ ...themeCssVariables(theme), colorScheme: theme.scheme } as CSSProperties}
    >
      <SnapshotHeading scope="Session" />
      <Tabs
        value={tab}
        onValueChange={(value) => {
          setTab(value);
          setOpened(undefined);
        }}
      >
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <TabsList aria-label="Graph" className="h-auto">
            <TabsTrigger className="min-h-11 min-w-11" value="all">
              All
            </TabsTrigger>
            <TabsTrigger className="min-h-11 min-w-11" value="peers">
              Peers
            </TabsTrigger>
          </TabsList>
          {tab === 'all' && (
            <label htmlFor={toggleId} className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
              <Switch
                id={toggleId}
                checked={includePeers}
                onCheckedChange={(checked) => {
                  setIncludePeers(checked);
                  setOpened(undefined);
                }}
              />
              Include peers
            </label>
          )}
        </div>
        <TabsContent value={tab}>{content}</TabsContent>
      </Tabs>
    </section>
  );
}

export const HostSnapshot = { tags: ['mockup'], render: () => <HostSnapshotTarget /> };
export const HostSnapshotDark = { tags: ['mockup'], render: () => <HostSnapshotTarget dark /> };
export const Peers = { tags: ['mockup'], render: () => <PeerTarget /> };
export const PeersDark = { tags: ['mockup'], render: () => <PeerTarget dark /> };
export const AllWithPeers = { tags: ['mockup'], render: () => <PeerTarget startInAll /> };
export const AllWithPeersDark = { tags: ['mockup'], render: () => <PeerTarget dark startInAll /> };
export const PeersUnavailable = { tags: ['mockup'], render: () => <PeerTarget peers={unavailable} /> };
export const PeersUnavailableDark = { tags: ['mockup'], render: () => <PeerTarget dark peers={unavailable} /> };
export const PeersSelfOnly = { tags: ['mockup'], render: () => <PeerTarget peers={selfOnly} /> };
export const PeersSelfOnlyDark = { tags: ['mockup'], render: () => <PeerTarget dark peers={selfOnly} /> };
export const PeersMemberStatus = {
  render: () => <Target graph="peers" peers={memberStatusPeerFixture} selection="peer:build" now={MEMBER_STATUS_NOW} />,
};
export const PeersMemberStatusDark = {
  render: () => (
    <Target dark graph="peers" peers={memberStatusPeerFixture} selection="peer:build" now={MEMBER_STATUS_NOW} />
  ),
};
export const PeersMemberStatusNarrow = {
  parameters: { viewport: { width: 375, height: 812 } },
  render: () => <Target graph="peers" peers={memberStatusPeerFixture} selection="peer:build" now={MEMBER_STATUS_NOW} />,
};
export const PeersMemberLongNoteSelected = {
  render: () => (
    <Target graph="peers" peers={memberStatusPeerFixture} selection="peer:billing" now={MEMBER_STATUS_NOW} />
  ),
};
export const AllMemberStatus = {
  render: () => (
    <Target graph="all" phone peers={memberStatusPeerFixture} selection="peer:billing" now={MEMBER_STATUS_NOW} />
  ),
};
