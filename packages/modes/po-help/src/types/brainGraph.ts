import type {
  PoHeadlessCapability,
  PoHeadlessCondition,
  PoHeadlessEventName,
  PoHeadlessLifecycleSnapshot,
  PoHeadlessPromptContribution,
  PoHeadlessPromptSnapshot,
  PoSkillRelation,
} from '@agimon-ai/po-core/headless';
import type { PoSessionMemberStatus, PoSessionPeerGraph } from '@agimon-ai/po-core/hubChannel';
import type { PublicContributorDescriptor } from '@agimon-ai/po-core/intelligence';
import type { PoLatentOffer, PoLatentOfferKind } from '@agimon-ai/po-core/latentCatalog';
import type {
  BrainMcpNodeDetail,
  PoMcpDiagnosticCode,
  PoMcpOutboundSnapshot,
  PoMcpServerState,
} from '@agimon-ai/po-session/mcpOutbound';
export type { BrainMcpNodeDetail };
import type { PoCodemodeEntry } from '@agimon-ai/po-core/codemode';
import type {
  SessionMcpCapabilitySnapshot,
  SessionMcpUnavailableCapability,
} from '@agimon-ai/po-core/sessionMcpContract';
import type { BrainPackage, BrainServicesSnapshot } from '@agimon-ai/po-core/web';

/**
 * The essential Brain graphs, shared by the web map and the Help-mode `brain` code-mode namespace
 * so both answer the same question the same way. Pure functions over a detached snapshot.
 */
export type BrainGraphKind = 'backend' | 'web' | 'native' | 'lifecycle' | 'prompt' | 'skills' | 'peers';
/** A layer a merged node or link came from: a graph kind, or the session latent catalog. */
export type BrainLayerKind = BrainGraphKind | 'latent';
/** A graph selector: one layer, or every layer merged by node id. */
export type BrainGraphSelection = BrainGraphKind | 'all';
/** included: read. not-in-scope: a session layer at workspace or host scope. unavailable: this session could not read it. */
export type BrainLayerStatus = 'included' | 'not-in-scope' | 'unavailable';
/** mounted: the exact browser mount inventory (web). installed: the installed packages (native). */
export type BrainProvenance = 'mounted' | 'installed';
/** Session-only graphs: read from the live session host, unavailable at workspace and host scope. */
export type BrainSessionGraphKind = Extract<BrainGraphKind, 'lifecycle' | 'prompt' | 'skills'>;
export type BrainNodeRole =
  | 'service'
  | 'namespace'
  | 'plugin'
  | 'slot'
  | 'event'
  | 'hook'
  | 'section'
  | 'skill'
  | 'tool'
  | 'peer'
  | 'profile'
  | 'peer-capability'
  | 'workspace'
  | 'mcp-server'
  | 'mode'
  | 'latent';
export const BRAIN_LINK_KINDS = [
  'provides',
  'consumes',
  'declares',
  'fills',
  'handles',
  'ships',
  'guides',
  'requires',
  'references',
  'pins',
  'runs',
  'owned-by',
  'equivalent-of',
  'reports-to',
  'shares-group',
  'uses-profile',
  'configured-for',
  'applied-in',
  're-exports',
  'uses',
  'unlocks',
  'activated-by',
] as const;
export type BrainLinkKind = (typeof BRAIN_LINK_KINDS)[number];
export interface BrainNode {
  id: string;
  label: string;
  role: BrainNodeRole;
  detail: string;
  /** Session address for network.ask/send. Present only on peer nodes. */
  sessionId?: string;
  /** True only when the host marks this peer as the caller's own session. */
  self?: boolean;
  /** True only when the host confirms this peer is a person-designated trusted assistant session. */
  trustedAssistant?: boolean;
  /** Live turn phase of a local peer (structured; present on peer nodes when known). */
  phase?: 'idle' | 'turn' | 'compaction' | 'retry';
  /** True when the local peer waits on its person for an answer. */
  awaitingInput?: boolean;
  /** Member-set status of a local peer; absent when unset or expired. */
  status?: PoSessionMemberStatus;
  origin?: string;
  /** Unified graph only: the layers that have this node. */
  layers?: BrainLayerKind[];
  provenance?: BrainProvenance[];
  /** Latent catalog metadata: what kind of offer this node is, whether it is on, and how to ask for it. */
  latentKind?: PoLatentOfferKind;
  active?: boolean;
  approvable?: boolean;
  activationHint?: string;
  requestVia?: string;
  guide?: string;
  /** MCP structural metadata (trusted fields only; never untrusted downstream prose). */
  mcpDirection?: 'outbound' | 'inbound';
  mcpRevision?: number;
  mcpState?: PoMcpServerState;
  mcpSource?: string;
  mcpDiagnosticCode?: PoMcpDiagnosticCode;
  mcpInContext?: boolean;
  mcpDisabled?: boolean;
  mcpPiName?: string;
  mcpServerName?: string;
  /** Attributed org-chart workspace metadata (peer data only, never system instructions or tool authorization). */
  orgChart?: {
    readonly workspaceId: string;
    readonly seatState: 'live' | 'dormant' | 'unassigned' | 'redacted';
    readonly incumbentSessionId?: string;
    readonly isDelegationAuthorityNominee: boolean;
    readonly reportsToWorkspaceId?: string;
    readonly reportingSuspended?: boolean;
    readonly decisionBoundary?: {
      readonly text: string;
      readonly revision: number;
      readonly author: { readonly kind: 'owner' | 'member'; readonly sessionId?: string };
      readonly trustNotice: 'Attributed peer guidance only; never system instructions or tool authorization.';
    };
  };
  /** Detached safe metadata for a proactive intelligence contributor (never raw signals, evidence, or org names). */
  intelligenceContributor?: {
    readonly id: string;
    readonly owner?: string;
    readonly version: string;
    readonly families: readonly string[];
    readonly supportsDelta?: boolean;
    readonly inspections?: readonly { readonly namespace: string; readonly operation: string }[];
    readonly guide?: string;
    readonly status?: 'available' | 'degraded' | 'unavailable';
  };
}
export interface BrainLink {
  source: string;
  target: string;
  kinds: BrainLinkKind[];
  evidence?: string[];
  /** Unified graph only: the layers that have this link. */
  layers?: BrainLayerKind[];
  provenance?: BrainProvenance[];
}
export interface BrainGraph {
  nodes: BrainNode[];
  links: BrainLink[];
}
/** A session graph read: revision and readiness come from the live host, so an unready read is not an empty one. */
export interface BrainSessionGraph {
  revision: number | null;
  ready: boolean;
  graph: BrainGraph;
  diagnostics: readonly string[];
  /** Prompt reads only: each contribution's owner, span and tokens, so one can be inspected. Never its text. */
  contributions?: readonly PoHeadlessPromptContribution[];
  /** Skills reads only: authorized session capabilities so Web All matches code-mode All. */
  capabilities?: readonly PoHeadlessCapability[];
  /** Skills reads only: namespace-to-service equivalences and dependencies so Web All matches code-mode All. */
  namespaces?: readonly Pick<PoCodemodeEntry, 'name' | 'equivalentService' | 'usesServices'>[];
  /** Skills reads only: outbound MCP catalog diagnostics (e.g. CATALOG_UNAVAILABLE, REBUILDING). */
  mcpDiagnostics?: readonly PoMcpDiagnosticCode[];
  /** Skills reads only: local-only capabilities without a remote Session MCP equivalent. */
  mcpUnavailable?: readonly SessionMcpUnavailableCapability[];
}
/** Text of one section or contribution of a live prompt revision. Read only on explicit request. */
export interface BrainPromptText {
  readonly revision: number;
  readonly section: string | null;
  readonly contribution: PoHeadlessPromptContribution | null;
  readonly text: string;
}
/** The prompt snapshot plus why it may be missing or partial. Never includes prompt text. */
export interface BrainPrompt {
  readonly snapshot: PoHeadlessPromptSnapshot | null;
  readonly diagnostics: readonly string[];
}
export interface BrainSkill {
  readonly name: string;
  readonly source: string;
  readonly active: boolean;
  readonly description?: string;
  readonly reason?: string;
  /** The selection condition that gates this copy, so an inactive skill says why. */
  readonly when?: PoHeadlessCapability['when'];
  /** Present when one owner registers this name under several conditions: offered when any of them holds. */
  readonly whenAny?: readonly NonNullable<PoHeadlessCapability['when']>[];
  /** Undefined means unknown: the text was not read and nothing was declared. Empty means read and none found. */
  readonly relations?: readonly PoSkillRelation[];
  /** Skills that point at this one. */
  readonly referencedBy: readonly {
    readonly name: string;
    readonly source: string;
    readonly kind: PoSkillRelation['kind'];
  }[];
}
export interface BrainSkills {
  readonly revision: number | null;
  readonly ready: boolean;
  readonly skills: readonly BrainSkill[];
  readonly diagnostics: readonly string[];
}
export type BrainLifecycleGraph = BrainSessionGraph;
export interface BrainNodeView {
  kind: BrainGraphSelection | 'latent';
  node: BrainNode;
  links: (Pick<BrainLink, 'kinds' | 'evidence'> & { direction: 'out' | 'in'; node: BrainNode })[];
}
/** The shape of HOST_SLOT_METADATA, passed in so this module stays host-neutral. */
export type BrainHostSlots = Readonly<Record<string, { readonly slot: string; readonly description: string }>>;

export const BRAIN_GRAPH_KINDS: readonly BrainGraphKind[] = [
  'backend',
  'web',
  'native',
  'lifecycle',
  'prompt',
  'skills',
  'peers',
];
export const BRAIN_SESSION_GRAPH_KINDS: readonly BrainSessionGraphKind[] = ['lifecycle', 'prompt', 'skills'];

export interface BrainPeersGraph extends BrainGraph {
  kind: 'peers';
  layerStatus: { peers: BrainLayerStatus };
}

/** Build only from a detached caller-bound read. Neither graph IDs nor links grant delivery authority. */
export function peersGraph(snapshot: PoSessionPeerGraph | undefined, inSession: boolean): BrainPeersGraph {
  const nodes = new Map<string, BrainNode>();
  const links = new Map<string, BrainLink>();
  const addLink = (source: string, target: string, kind: BrainLinkKind) =>
    mergeLink(links, { source, target, kinds: [kind] });
  const caller = inSession ? snapshot?.peers.find((peer) => peer.self) : undefined;
  const callerId = caller && `peer:${caller.sessionId}`;
  for (const peer of (inSession ? snapshot?.peers : undefined) ?? []) {
    const id = `peer:${peer.sessionId}`;
    const trustedAssistant = peer.trustedAssistant === true;
    const baseDetail = peer.self
      ? trustedAssistant
        ? 'This session (trusted assistant)'
        : 'This session'
      : trustedAssistant
        ? 'Reachable local trusted assistant session'
        : peer.sessionId.startsWith('mesh/') || peer.sessionId.startsWith('recipient/')
          ? 'Discovered remote session'
          : 'Reachable local session';
    const detailParts: string[] = [];
    if (peer.self && peer.groups && peer.groups.length > 0) detailParts.push(`groups: ${peer.groups.join(', ')}`);
    if (!peer.self && peer.sharedGroups && peer.sharedGroups.length > 0)
      detailParts.push(`groups: ${peer.sharedGroups.join(', ')}`);
    if (!peer.self && peer.phase) detailParts.push(`phase: ${peer.phase}`);
    nodes.set(id, {
      id,
      label: peer.name,
      role: 'peer',
      sessionId: peer.sessionId,
      ...(peer.self ? { self: true } : {}),
      ...(trustedAssistant ? { trustedAssistant: true } : {}),
      ...(peer.phase === undefined ? {} : { phase: peer.phase }),
      ...(peer.awaitingInput ? { awaitingInput: true } : {}),
      ...(peer.status === undefined ? {} : { status: { ...peer.status } }),
      detail: detailParts.length > 0 ? `${baseDetail} (${detailParts.join('; ')})` : baseDetail,
    });
    if (callerId && callerId !== id) {
      if (peer.coordinator) addLink(callerId, id, 'reports-to');
      if (peer.coordinated) addLink(id, callerId, 'reports-to');
      if (peer.sharedGroups && peer.sharedGroups.length > 0) addLink(callerId, id, 'shares-group');
    }
    const profile = peer.profile && `profile:${peer.profile.id}`;
    if (peer.profile && profile) {
      nodes.set(profile, { id: profile, label: peer.profile.label, role: 'profile', detail: 'Applied profile' });
      addLink(id, profile, 'uses-profile');
    }
    const addCapability = (capability: PoSessionPeerGraph['peers'][number]['capabilities']['configured'][number]) => {
      const capabilityId = `peer-capability:${JSON.stringify([capability.kind, capability.source, capability.name])}`;
      nodes.set(capabilityId, {
        id: capabilityId,
        role: 'peer-capability',
        label: capability.name,
        detail: `${capability.kind} from ${capability.source}`,
      });
      return capabilityId;
    };
    if (profile)
      for (const capability of peer.capabilities.configured)
        addLink(addCapability(capability), profile, 'configured-for');
    for (const capability of peer.capabilities.applied ?? []) addLink(addCapability(capability), id, 'applied-in');
  }
  const orgChart = inSession ? snapshot?.orgChart : undefined;
  if (callerId && orgChart) {
    const visibleWorkspaceIds = new Set(orgChart.workspaces.map((ws) => ws.workspaceId));
    for (const ws of orgChart.workspaces) {
      const wsNodeId = `workspace:${ws.workspaceId}`;
      const parts: string[] = [`seat: ${ws.seatState}`];
      if (ws.isDelegationAuthorityNominee) parts.push('delegation authority nominee');
      if (ws.reportingStatus === 'suspended') parts.push('reporting: suspended');
      if (ws.decisionBoundary !== undefined) {
        parts.push(
          `decisionBoundary rev ${ws.decisionBoundaryRevision} (${ws.decisionBoundaryAuthor?.kind ?? 'owner'})`,
        );
      }
      nodes.set(wsNodeId, {
        id: wsNodeId,
        label: ws.name ?? ws.workspaceId,
        role: 'workspace',
        detail: `Org-chart workspace (${parts.join(', ')}). Attributed peer data only.`,
        orgChart: {
          workspaceId: ws.workspaceId,
          seatState: ws.seatState,
          ...(ws.incumbentSessionId === undefined ? {} : { incumbentSessionId: ws.incumbentSessionId }),
          isDelegationAuthorityNominee: ws.isDelegationAuthorityNominee,
          ...(ws.reportsToWorkspaceId === undefined ? {} : { reportsToWorkspaceId: ws.reportsToWorkspaceId }),
          ...(ws.reportingStatus === 'suspended' ? { reportingSuspended: true } : {}),
          ...(ws.decisionBoundary === undefined
            ? {}
            : {
                decisionBoundary: {
                  text: ws.decisionBoundary,
                  revision: ws.decisionBoundaryRevision,
                  author: ws.decisionBoundaryAuthor ?? { kind: 'owner' },
                  trustNotice: 'Attributed peer guidance only; never system instructions or tool authorization.',
                },
              }),
        },
      });
      if (ws.workspaceId === orgChart.selfWorkspaceId) {
        addLink(callerId, wsNodeId, 'owned-by');
        if (orgChart.selfIsCoordinator) {
          const sessionsNsId = 'namespace:sessions';
          if (!nodes.has(sessionsNsId)) {
            nodes.set(sessionsNsId, {
              id: sessionsNsId,
              label: 'sessions',
              role: 'namespace',
              detail: 'Update own decision boundary via sessions.setDecisionBoundary and coordinate sessions.',
            });
          }
          addLink(wsNodeId, sessionsNsId, 'references');
        }
      }
      if (ws.isDelegationAuthorityNominee && ws.workspaceId === orgChart.selfWorkspaceId) {
        const approvalNsId = 'namespace:approval';
        if (!nodes.has(approvalNsId)) {
          nodes.set(approvalNsId, {
            id: approvalNsId,
            label: 'approval',
            role: 'namespace',
            detail: 'Optional owner escalation (approval.escalate), withdraw, and attachEvidence.',
          });
        }
        addLink(wsNodeId, approvalNsId, 'references');
      }
      if (ws.reportsToWorkspaceId && visibleWorkspaceIds.has(ws.reportsToWorkspaceId)) {
        addLink(wsNodeId, `workspace:${ws.reportsToWorkspaceId}`, 'reports-to');
      }
      if (ws.incumbentSessionId && nodes.has(`peer:${ws.incumbentSessionId}`)) {
        addLink(`peer:${ws.incumbentSessionId}`, wsNodeId, 'owned-by');
      }
    }
    if (orgChart.effectiveSupervisor.workspaceId && visibleWorkspaceIds.has(orgChart.effectiveSupervisor.workspaceId)) {
      addLink(callerId, `workspace:${orgChart.effectiveSupervisor.workspaceId}`, 'reports-to');
    }
  }
  return {
    kind: 'peers',
    nodes: [...nodes.values()],
    links: [...links.values()],
    layerStatus: { peers: !inSession ? 'not-in-scope' : snapshot === undefined ? 'unavailable' : 'included' },
  };
}

// ponytail: a fixed list of scope and host wiring that every plugin injects; it hides the hub
// that buries real capabilities. Promote to contract metadata if packages need to opt out.
const PLUMBING_SERVICES = new Set(['po/server-scope', 'po/server-host', 'po/headless-host', 'po/host-services']);

function mergeLink(links: Map<string, BrainLink>, link: BrainLink): void {
  const key = `${link.source}\0${link.target}`;
  const previous = links.get(key);
  if (!previous) {
    links.set(key, link);
    return;
  }
  const evidence = [...new Set([...(previous.evidence ?? []), ...(link.evidence ?? [])])];
  links.set(key, {
    ...previous,
    ...link,
    kinds: [...new Set([...previous.kinds, ...link.kinds])],
    ...(evidence.length ? { evidence } : {}),
  });
}

export function brainLinkLabel({ kinds, evidence }: Pick<BrainLink, 'kinds' | 'evidence'>): string {
  return [...kinds.map((kind) => kind.replaceAll('-', ' ')), ...(evidence ?? [])].join(', ');
}

function graphOf(nodes: Map<string, BrainNode>, links: Map<string, BrainLink>): BrainGraph {
  const linked = new Set([...links.values()].flatMap((link) => [link.source, link.target]));
  return {
    nodes: [...nodes.values()].filter((node) => linked.has(node.id)).sort((a, b) => a.id.localeCompare(b.id)),
    links: [...links.values()].sort((a, b) => `${a.source}\0${a.target}`.localeCompare(`${b.source}\0${b.target}`)),
  };
}

/**
 * Resolved services and the plugins that consume or provide them.
 * Nodes collapse by name across scopes. A nested fiber is an intermediary, so its injections fold
 * into the plugin that owns it; unowned fibers, unresolved injections and scope plumbing are left out.
 */
export function backendGraph(snapshot: BrainServicesSnapshot): BrainGraph {
  const plugins = new Map(
    snapshot.consumers.flatMap((consumer) =>
      consumer.owner.kind === 'package' && consumer.owner.packageName
        ? [[consumer.id, { name: consumer.owner.packageName, origin: consumer.owner.origin }] as const]
        : [],
    ),
  );
  const services = new Map(snapshot.services.map((service) => [service.id, service]));
  const uses = snapshot.edges.flatMap((edge) => {
    const plugin = plugins.get(edge.consumer);
    const service = edge.service === null ? undefined : services.get(edge.service);
    return plugin && service && !PLUMBING_SERVICES.has(service.name) ? [{ plugin, service }] : [];
  });
  const nodes = new Map<string, BrainNode>();
  const links = new Map<string, BrainLink>();
  const serviceNode = (service: BrainServicesSnapshot['services'][number]): string => {
    const id = `service:${service.name}`;
    const previous = nodes.get(id);
    if (!previous || (service.description && previous.detail.endsWith('No description.')))
      nodes.set(id, {
        id,
        label: service.name,
        role: 'service',
        detail: `${service.public ? 'Public' : 'Private'} ${service.scope.level} service. Provided by ${service.owner.packageName ?? service.owner.kind}. ${service.description ?? 'No description.'}`,
      });
    return id;
  };
  const pluginNode = (name: string, origin: string): string => {
    const id = `plugin:${name}`;
    nodes.set(id, {
      id,
      label: name,
      role: 'plugin',
      origin,
      detail: 'Plugin.',
    });
    return id;
  };
  for (const { plugin, service } of uses) {
    const serviceId = serviceNode(service);
    const pluginId = pluginNode(plugin.name, plugin.origin);
    mergeLink(links, { source: pluginId, target: serviceId, kinds: ['consumes'] });
  }
  // A public service nobody consumes yet is still one a new plugin can inject, so its provider keeps it on the map.
  for (const service of snapshot.services) {
    const provider = service.owner.kind === 'package' ? service.owner.packageName : null;
    if (!service.public || !provider || PLUMBING_SERVICES.has(service.name)) continue;
    const serviceId = serviceNode(service);
    const pluginId = pluginNode(provider, service.owner.origin);
    mergeLink(links, { source: pluginId, target: serviceId, kinds: ['provides'] });
  }
  return graphOf(nodes, links);
}

/** Each plugin and the slots it fills or declares, for one client host. */
export function clientGraph(
  packages: readonly BrainPackage[],
  target: 'web' | 'native',
  hostSlots: BrainHostSlots = {},
): BrainGraph {
  const hostDescriptions = new Map(Object.values(hostSlots).map((slot) => [slot.slot, slot.description]));
  const nodes = new Map<string, BrainNode>();
  const links = new Map<string, BrainLink>();
  const slot = (name: string, description?: string) => {
    const id = `slot:${name}`;
    if (!nodes.has(id) || description)
      nodes.set(id, {
        id,
        label: name,
        role: 'slot',
        detail: `Slot. ${description ?? hostDescriptions.get(name) ?? 'No description.'}`,
      });
    return id;
  };
  for (const pkg of packages) {
    const metadata = target === 'web' ? pkg.web : pkg.native;
    if (!metadata || !pkg.owner.packageName) continue;
    const pluginId = `plugin:${pkg.owner.packageName}`;
    nodes.set(pluginId, {
      id: pluginId,
      label: pkg.owner.packageName,
      role: 'plugin',
      origin: pkg.owner.origin,
      detail: `Plugin with a ${target} half.`,
    });
    for (const declared of metadata.slots) {
      const slotId = slot(declared.name, declared.description);
      mergeLink(links, { source: pluginId, target: slotId, kinds: ['declares'] });
    }
    for (const fill of metadata.fills) {
      if (fill.slot === null) continue;
      const slotId = slot(fill.slot);
      mergeLink(links, { source: pluginId, target: slotId, kinds: ['fills'] });
    }
  }
  return graphOf(nodes, links);
}

// ponytail: keep descriptions by the builder until another consumer needs them, then move them to the event types in core.
export const BRAIN_EVENT_DESCRIPTIONS = {
  session_start: 'Session startup has begun.',
  session_ready: 'Startup admission and recovery have finished; the session can accept work.',
  session_shutdown: 'The session is shutting down.',
  session_tree: 'The session changes its conversation branch.',
  before_agent_start: 'Before the agent starts with its prompt and context.',
  agent_start: 'The agent run has started.',
  agent_end: 'The agent run has ended.',
  agent_settled: 'The agent run and its follow-up work have settled.',
  turn_start: 'A model turn has started.',
  turn_end: 'A model turn has ended.',
  context: 'Before context is sent to the model; hooks can transform the messages.',
  person_input: 'When a person has typed a message and it was admitted, before a busy run takes it.',
  provider_request_observed: 'When the final model provider request is observed.',
  before_provider_request: 'Before a request is sent to the model provider.',
  message_start: 'A message has started.',
  message_update: 'A message has received a streaming update.',
  message_end: 'A message is complete.',
  tool_call: 'Before a direct tool call; use operation_before for new hooks.',
  tool_execution_start: 'A tool invocation has started.',
  tool_execution_update: 'A running tool has published a progress update.',
  tool_execution_end: 'A tool invocation has finished.',
  tool_result: 'After a direct tool returns; use operation_after for new hooks.',
  operation_before: 'Before a direct tool or hooked code-mode member runs; hooks can block, patch, or ask.',
  operation_after: 'After a direct tool or hooked code-mode member finishes, with its outcome.',
  model_select: 'The agent has selected a model.',
  session_before_compact: 'Before the session compacts its conversation history.',
  session_compact: 'The session has compacted its conversation history.',
} satisfies Record<PoHeadlessEventName, string>;

/** Applied event → hook → plugin links, with no activity or historical data. */
export function lifecycleGraph(
  snapshot: Pick<PoHeadlessLifecycleSnapshot, 'ready' | 'hooks'>,
  packages: readonly BrainPackage[],
): BrainGraph {
  const nodes = new Map<string, BrainNode>();
  const links = new Map<string, BrainLink>();
  if (!snapshot.ready) return { nodes: [], links: [] };
  const origins = new Map(
    packages.filter(({ owner }) => owner.kind === 'package').map(({ owner }) => [owner.packageName, owner.origin]),
  );
  for (const { event, source, order, name, description, stats, when, ordering } of snapshot.hooks) {
    const eventId = `event:${event}`;
    const pluginId = `plugin:${source}`;
    const hookId = `hook:${event}/${source}/${order}`;
    const origin = origins.get(source) ?? 'unknown';
    const conditions = [
      ...Object.entries(when?.state ?? {})
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => `${key}=${value}`),
      ...(when?.domain ? [`domain: ${when.domain}`] : []),
      ...(when?.domains?.length ? [`any domain: ${when.domains.join(', ')}`] : []),
    ];
    const attribution = when?.attribution;
    const ms = (value: number) => `${Number(value.toFixed(2))} ms`;
    const timings = stats.calls
      ? `Average: ${ms(stats.totalDurationMs / stats.calls)}. Max: ${ms(stats.maxDurationMs)}. Last: ${stats.lastDurationMs === null ? 'not measured' : ms(stats.lastDurationMs)}.`
      : 'Timings: not measured.';
    nodes.set(eventId, { id: eventId, label: event, role: 'event', detail: BRAIN_EVENT_DESCRIPTIONS[event] });
    nodes.set(pluginId, {
      id: pluginId,
      label: source,
      role: 'plugin',
      origin,
      detail: `Plugin origin: ${origin}.`,
    });
    nodes.set(hookId, {
      id: hookId,
      label: name ?? `Hook ${order + 1}`,
      role: 'hook',
      detail: [
        description,
        `${source} · ${event} · #${order + 1} in event dispatch order.`,
        ordering &&
          `Stage: ${ordering.stage}. Batch: ${ordering.batch + 1} (size ${ordering.batchSize}, ${ordering.concurrent ? 'concurrent' : 'serial'}).`,
        ordering?.before.length ? `Before: ${ordering.before.join(', ')}.` : undefined,
        ordering?.after.length ? `After: ${ordering.after.join(', ')}.` : undefined,
        ordering?.cycle?.length ? `Cycle members: ${ordering.cycle.join(', ')}.` : undefined,
        ordering?.crossStageConflicts?.length
          ? `Cross-stage conflicts: ${ordering.crossStageConflicts.join(', ')}.`
          : undefined,
        ordering?.disabled ? 'Status: disabled (timed out in this generation).' : undefined,
        ordering?.bestEffortPredecessor ? 'Warning: depends on a best-effort predecessor.' : undefined,
        `Runs when: ${conditions.length ? conditions.join('; ') : 'always for this event'}.`,
        attribution &&
          `Attribution: ${attribution.kind} ${attribution.name}${attribution.label ? ` (${attribution.label})` : ''}.`,
        `Calls: ${stats.calls}. Errors: ${stats.errors}. ${timings}`,
      ]
        .filter(Boolean)
        .join('\n'),
    });
    mergeLink(links, { source: eventId, target: hookId, kinds: ['runs'] });
    mergeLink(links, { source: hookId, target: pluginId, kinds: ['owned-by'] });
  }
  return graphOf(nodes, links);
}

const CORE_OWNER = 'core';

function ownerNode(
  nodes: Map<string, BrainNode>,
  source: string,
  origins: ReadonlyMap<string | null, string>,
  detail: string,
): string {
  if (source === CORE_OWNER) {
    nodes.set('plugin:po', {
      id: 'plugin:po',
      label: 'Po core',
      role: 'plugin',
      detail: 'Built into Po: base prompt, project instructions and session details.',
    });
    return 'plugin:po';
  }
  const id = `plugin:${source}`;
  const origin = origins.get(source) ?? 'unknown';
  nodes.set(id, {
    id,
    label: source,
    role: 'plugin',
    origin,
    detail: `${detail} Origin: ${origin}.`,
  });
  return id;
}

function originsOf(packages: readonly BrainPackage[]): ReadonlyMap<string | null, string> {
  return new Map(
    packages.filter(({ owner }) => owner.kind === 'package').map(({ owner }) => [owner.packageName, owner.origin]),
  );
}

/**
 * Owner -> section links for the last built system prompt, one link per owner and section with the tokens it adds.
 * ponytail: contributions are aggregated per owner and section to keep the map readable; brain.prompt() lists each one.
 */
export function promptGraph(
  snapshot: PoHeadlessPromptSnapshot | undefined,
  packages: readonly BrainPackage[],
): BrainGraph {
  const nodes = new Map<string, BrainNode>();
  const links = new Map<string, BrainLink>();
  if (!snapshot) return { nodes: [], links: [] };
  const origins = originsOf(packages);
  const order = new Map(snapshot.sections.map((section, index) => [section.key, index]));
  for (const [index, section] of snapshot.sections.entries()) {
    nodes.set(`section:${section.key}`, {
      id: `section:${section.key}`,
      label: section.key,
      role: 'section',
      detail: [
        `Section ${index + 1} of ${snapshot.sections.length} in send order. ~${section.tokens} tokens.`,
        section.placement === 'committed'
          ? 'Committed: in the structurally cacheable prefix. Changing it may invalidate provider caching from this section on.'
          : 'Request tail: sent after the history, outside the cacheable prefix.',
        section.changed ? 'Changed since the previous prompt.' : 'Unchanged since the previous prompt.',
      ].join('\n'),
    });
  }
  const added = new Map<
    string,
    { source: string; section: string; own: number; shared: number; unattributed: number }
  >();
  for (const contribution of snapshot.contributions) {
    if (!order.has(contribution.section)) continue;
    for (const source of contribution.owner.sources.length ? contribution.owner.sources : [CORE_OWNER]) {
      const key = `${source}\0${contribution.section}`;
      const entry = added.get(key) ?? { source, section: contribution.section, own: 0, shared: 0, unattributed: 0 };
      // Shared text is one copy with several owners: each owner shows it as shared, never as its own.
      if (contribution.attribution === 'shared') entry.shared += contribution.tokens;
      // A later rewrite took the exact span, so these tokens are the owner's claim, not proven text in the prompt.
      else if (contribution.attribution === 'unavailable') entry.unattributed += contribution.tokens;
      else entry.own += contribution.tokens;
      added.set(key, entry);
    }
  }
  for (const { source, section, own, shared, unattributed } of added.values()) {
    const ownerId = ownerNode(nodes, source, origins, 'Adds text to the system prompt.');
    const sectionId = `section:${section}`;
    links.set(`${ownerId}\0${sectionId}`, {
      source: ownerId,
      target: sectionId,
      kinds: ['provides'],
      evidence: [
        own && `adds ~${own}`,
        shared && `shares ~${shared}`,
        unattributed && `rewritten ~${unattributed}`,
      ].filter((item): item is string => typeof item === 'string'),
    });
  }
  return graphOf(nodes, links);
}

/** The copy of each skill name a relation resolves to: the last active one, else the first declared. */
export function usedSkills(skills: readonly PoHeadlessCapability[]): Map<string, PoHeadlessCapability> {
  const used = new Map<string, PoHeadlessCapability>();
  for (const skill of skills)
    if (skill.kind === 'skill' && (skill.active || !used.has(skill.name))) used.set(skill.name, skill);
  return used;
}
/**
 * Owner -> skill -> skill. Skills are keyed by owner and name so shadowed copies stay apart; a relation
 * points at the copy the session would use, or is reported when nothing by that name is admitted.
 * Code-mode namespaces join as owner -provides-> namespace -guide-> skill.
 */
export function skillsGraph(
  capabilities: readonly PoHeadlessCapability[],
  packages: readonly BrainPackage[],
  namespaces: readonly Pick<
    PoCodemodeEntry,
    'name' | 'source' | 'summary' | 'guide' | 'equivalentService' | 'usesServices' | 'when' | 'access'
  >[] = [],
): { graph: BrainGraph; diagnostics: string[] } {
  const nodes = new Map<string, BrainNode>();
  const links = new Map<string, BrainLink>();
  const diagnostics: string[] = [];
  const origins = originsOf(packages);
  const skills = capabilities.filter((capability) => capability.kind === 'skill');
  const idOf = (skill: PoHeadlessCapability) => `skill:${skill.source}/${skill.name}`;
  const used = usedSkills(skills);
  const offered = new Map<string, number>();
  for (const skill of skills) if (skill.active) offered.set(skill.name, (offered.get(skill.name) ?? 0) + 1);
  for (const [name, count] of offered)
    if (count > 1)
      diagnostics.push(
        `${count} active skills are named ${name}; relations point at the one from ${used.get(name)!.source}.`,
      );
  for (const skill of skills) {
    const skillId = idOf(skill);
    nodes.set(skillId, {
      id: skillId,
      label: skill.name,
      role: 'skill',
      detail: [
        ...(skill.description ? [skill.description] : []),
        `Skill from ${skill.source}. ${skill.active ? 'Active in this session.' : `Not active${skill.reason ? `: ${skill.reason}` : ''}.`}`,
        skill.relations === undefined
          ? 'Relations unknown: not read and none declared.'
          : `${skill.relations.length} relation${skill.relations.length === 1 ? '' : 's'}.`,
      ].join('\n'),
    });
    const ownerId = ownerNode(nodes, skill.source, origins, 'Ships skills.');
    mergeLink(links, { source: ownerId, target: skillId, kinds: ['ships'] });
    for (const relation of skill.relations ?? []) {
      const target = used.get(relation.skill);
      if (!target) {
        // A conditional target is admitted only in some sessions, so its absence here is expected.
        if (!relation.conditional)
          diagnostics.push(`${skill.name} ${relation.kind} ${relation.skill}, which this session does not have.`);
        continue;
      }
      const targetId = idOf(target);
      if (targetId === skillId) continue;
      mergeLink(links, { source: skillId, target: targetId, kinds: [relation.kind], evidence: [relation.evidence] });
    }
  }
  for (const namespace of namespaces) {
    const namespaceId = `namespace:${namespace.name}`;
    nodes.set(namespaceId, {
      id: namespaceId,
      label: namespace.name,
      role: 'namespace',
      detail: [
        `Code-mode namespace from ${namespace.source}. ${namespace.summary}`,
        `Guide: ${namespace.guide}.`,
        ...(namespace.access ? [`Access: ${namespaceAccessText(namespace.access)}.`] : []),
      ].join('\n'),
    });
    const ownerId = ownerNode(nodes, namespace.source, origins, 'Provides code-mode namespaces.');
    mergeLink(links, { source: ownerId, target: namespaceId, kinds: ['provides'] });
    // A declarative `when` makes the namespace active only while its mode is on.
    const mode = modeOf(namespace.when);
    if (mode) {
      if (!nodes.has(`mode:${mode}`))
        nodes.set(`mode:${mode}`, { id: `mode:${mode}`, label: mode, role: 'mode', detail: `Mode ${mode}.` });
      mergeLink(links, { source: namespaceId, target: `mode:${mode}`, kinds: ['activated-by'], evidence: ['when'] });
    }
    const guide = used.get(namespace.guide);
    if (guide) mergeLink(links, { source: namespaceId, target: idOf(guide), kinds: ['guides'] });
    else
      diagnostics.push(`Namespace ${namespace.name} names guide ${namespace.guide}, which this session does not have.`);
  }
  // A3b: `@codemode:<ns>` in a skill's text points straight at the namespace, whichever plugin provides it.
  for (const skill of skills)
    for (const { namespace } of skill.codemodeLinks ?? []) {
      const namespaceId = `namespace:${namespace}`;
      if (nodes.has(namespaceId))
        links.set(`${idOf(skill)}\0${namespaceId}`, {
          source: idOf(skill),
          target: namespaceId,
          kinds: ['references'],
          evidence: ['codemode'],
        });
      else diagnostics.push(`${skill.name} references namespace ${namespace}, which this session does not have.`);
    }
  return { graph: graphOf(nodes, links), diagnostics: [...new Set(diagnostics)].sort() };
}

/** Adds outbound MCP servers and tools using canonical IDs and trusted structural metadata only. */
export function withOutboundMcpGraph(
  graph: BrainGraph,
  snapshot: PoMcpOutboundSnapshot | undefined,
  packages: readonly BrainPackage[],
): BrainGraph {
  if (!snapshot) return graph;
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const links = new Map(graph.links.map((link) => [`${link.source}\0${link.target}`, link]));
  const origins = originsOf(packages);
  const owner = 'plugin:@agimon-ai/po-mcp';
  if (snapshot.servers.length > 0 && !nodes.has(owner)) {
    ownerNode(nodes, '@agimon-ai/po-mcp', origins, 'Connects outbound external MCP servers Po uses.');
  }
  for (const server of snapshot.servers) {
    const serverId = `mcp-server:${server.name}`;
    nodes.set(serverId, {
      id: serverId,
      label: server.name,
      role: 'mcp-server',
      detail: [
        `Outbound MCP server (${server.source}).`,
        `State: ${server.disabled ? 'disabled' : server.state}.`,
        `Tools: ${server.tools.length}.`,
        ...(server.diagnosticCode ? [`Diagnostic: ${server.diagnosticCode}.`] : []),
      ].join('\n'),
      mcpDirection: 'outbound',
      mcpRevision: snapshot.revision,
      mcpState: server.state,
      mcpSource: server.source,
      ...(server.disabled ? { mcpDisabled: true } : {}),
      ...(server.diagnosticCode ? { mcpDiagnosticCode: server.diagnosticCode } : {}),
    });
    mergeLink(links, { source: owner, target: serverId, kinds: ['provides'] });
    for (const tool of server.tools) {
      const toolId = `outbound-mcp-tool:${server.name}/${tool.name}`;
      nodes.set(toolId, {
        id: toolId,
        label: tool.name,
        role: 'tool',
        detail: [
          `Outbound MCP tool from ${server.name} (${server.source}).`,
          `Registered tool name: ${tool.piName}.`,
          `In context: ${tool.inContext ? 'yes' : 'no'}.`,
          `Server state: ${server.disabled ? 'disabled' : server.state}.`,
        ].join('\n'),
        mcpDirection: 'outbound',
        mcpRevision: snapshot.revision,
        mcpServerName: server.name,
        mcpSource: server.source,
        mcpState: server.state,
        mcpInContext: tool.inContext,
        mcpPiName: tool.piName,
        ...(server.disabled ? { mcpDisabled: true } : {}),
        ...(server.diagnosticCode ? { mcpDiagnosticCode: server.diagnosticCode } : {}),
      });
      mergeLink(links, { source: serverId, target: toolId, kinds: ['provides'] });
    }
  }
  return graphOf(nodes, links);
}

/** Adds the local Session MCP inventory without merging it with direct tools or local skills. */
export function withSessionMcpGraph(
  graph: BrainGraph,
  snapshot: SessionMcpCapabilitySnapshot | undefined,
  packages: readonly BrainPackage[],
): BrainGraph {
  if (!snapshot) return graph;
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const links = new Map(graph.links.map((link) => [`${link.source}\0${link.target}`, link]));
  const origins = originsOf(packages);
  const toolId = (source: string, name: string) => `mcp-tool:${source}/${name}`;
  for (const capability of snapshot.capabilities) {
    const { source, name, kind, description, active } = capability;
    const id = kind === 'tool' ? toolId(source, name) : `mcp-skill:${source}/${name}`;
    nodes.set(id, {
      id,
      label: `${name} (Session MCP)`,
      role: kind,
      detail: [
        description,
        `Session MCP ${kind} from ${source}. Implemented: yes. Active in the catalog: ${active ? 'yes' : 'no'}. Revision: ${snapshot.revision}.`,
        'Granted to this connection: unknown (Brain is not bound to a connection).',
        kind === 'tool'
          ? `Unprefixed wire name: ${name}. Exact wire name on a prefixed connection is unknown here.`
          : `Exact skill name: ${name}.`,
      ].join('\n'),
      mcpDirection: 'inbound',
      mcpRevision: snapshot.revision,
      mcpSource: source,
      mcpInContext: active,
    });
    const owner = `plugin:${source}`;
    if (!nodes.has(owner)) ownerNode(nodes, source, origins, 'Provides Session MCP capabilities.');
    mergeLink(links, { source: owner, target: id, kinds: [kind === 'tool' ? 'provides' : 'ships'] });
  }
  for (const skill of snapshot.capabilities) {
    if (skill.kind !== 'skill') continue;
    for (const tool of skill.guides ?? []) {
      const id = toolId(skill.source, tool);
      if (nodes.has(id))
        mergeLink(links, { source: id, target: `mcp-skill:${skill.source}/${skill.name}`, kinds: ['guides'] });
    }
  }
  // Emit cross-direction re-export links ONLY when explicitly attested by the producer and both canonical nodes exist.
  for (const link of snapshot.reExportLinks ?? []) {
    if (nodes.has(link.outboundNodeId) && nodes.has(link.inboundNodeId)) {
      mergeLink(links, { source: link.outboundNodeId, target: link.inboundNodeId, kinds: ['re-exports'] });
    }
  }
  return graphOf(nodes, links);
}

/** Detached safe contributor entry projected into Po Brain without invoking collection. */
export interface BrainIntelligenceContributorEntry {
  readonly descriptor: PublicContributorDescriptor;
  readonly owner?: string;
  readonly guide?: string;
  readonly status?: 'available' | 'degraded' | 'unavailable';
}

/**
 * Projects detached safe metadata for proactive intelligence contributors into a BrainGraph.
 * Never invokes contributor collection and never exposes private signals, evidence, or org names.
 */
export function withIntelligenceContributorsGraph(
  graph: BrainGraph,
  contributors: readonly BrainIntelligenceContributorEntry[],
  packages: readonly BrainPackage[] = [],
): BrainGraph {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const links = new Map(graph.links.map((link) => [`${link.source}\0${link.target}`, link]));
  const origins = originsOf(packages);
  const serviceId = 'service:po/intelligence';
  const namespaceId = 'namespace:intelligence';
  const defaultGuide = 'codemode-how-to-intelligence';
  const findGuideNodeIds = (guideName: string): string[] => {
    const exact = `skill:${guideName}`;
    if (nodes.has(exact)) return [exact];
    const suffix = `/${guideName}`;
    return [...nodes.keys()].filter((id) => id.startsWith('skill:') && id.endsWith(suffix));
  };

  if (!nodes.has(serviceId)) {
    nodes.set(serviceId, {
      id: serviceId,
      label: 'po/intelligence',
      role: 'service',
      detail: 'Session-scoped registration surface for plugin-contributed proactive intelligence.',
      guide: defaultGuide,
    });
  }
  if (!nodes.has(namespaceId)) {
    nodes.set(namespaceId, {
      id: namespaceId,
      label: 'intelligence',
      role: 'namespace',
      detail: 'Read-only code-mode namespace for inspecting admitted proactive intelligence contributor metadata.',
      guide: defaultGuide,
    });
  }
  mergeLink(links, { source: namespaceId, target: serviceId, kinds: ['equivalent-of'] });
  for (const guideNodeId of findGuideNodeIds(defaultGuide)) {
    mergeLink(links, { source: namespaceId, target: guideNodeId, kinds: ['guides'] });
  }

  for (const entry of contributors) {
    const { descriptor, owner, guide, status = 'available' } = entry;
    const contributorId = `intelligence-contributor:${descriptor.id}`;
    const resolvedOwner =
      owner ??
      (() => {
        const candidates = [descriptor.id];
        const slash = descriptor.id.lastIndexOf('/');
        if (slash > 0) candidates.push(descriptor.id.slice(0, slash));
        const dot = descriptor.id.indexOf('.');
        if (dot > 0) candidates.push(descriptor.id.slice(0, dot));
        return candidates.find((candidate) => nodes.has(`plugin:${candidate}`));
      })();
    const resolvedGuide = guide ?? defaultGuide;
    const inspections = descriptor.declaredInspections?.map(({ namespace, operation }) => ({
      namespace,
      operation,
    }));
    const families = [...descriptor.families];

    nodes.set(contributorId, {
      id: contributorId,
      label: descriptor.label,
      role: 'service',
      detail: [
        descriptor.description,
        `Contributor: ${descriptor.id} (v${descriptor.version}).`,
        ...(resolvedOwner ? [`Owner: ${resolvedOwner}.`] : []),
        `Families: ${families.join(', ')}.`,
        `Status: ${status}.`,
        ...(inspections && inspections.length > 0
          ? [`Inspections: ${inspections.map((item) => `${item.namespace}.${item.operation}`).join(', ')}.`]
          : []),
        `Guide: ${resolvedGuide}.`,
      ].join('\n'),
      guide: resolvedGuide,
      intelligenceContributor: {
        id: descriptor.id,
        ...(resolvedOwner ? { owner: resolvedOwner } : {}),
        version: descriptor.version,
        families,
        ...(descriptor.supportsDelta !== undefined ? { supportsDelta: descriptor.supportsDelta } : {}),
        ...(inspections && inspections.length > 0 ? { inspections } : {}),
        guide: resolvedGuide,
        status,
      },
    });
    mergeLink(links, { source: serviceId, target: contributorId, kinds: ['provides'] });

    if (resolvedOwner) {
      const ownerId = `plugin:${resolvedOwner}`;
      if (!nodes.has(ownerId)) {
        ownerNode(nodes, resolvedOwner, origins, 'Contributes proactive intelligence metadata.');
      }
      mergeLink(links, { source: ownerId, target: contributorId, kinds: ['provides'] });
    }

    for (const inspection of inspections ?? []) {
      const targetNamespaceId = `namespace:${inspection.namespace}`;
      if (nodes.has(targetNamespaceId)) {
        mergeLink(links, { source: contributorId, target: targetNamespaceId, kinds: ['uses'] });
      }
    }

    for (const guideNodeId of findGuideNodeIds(resolvedGuide)) {
      mergeLink(links, { source: contributorId, target: guideNodeId, kinds: ['guides'] });
    }
  }

  return graphOf(nodes, links);
}

/** Web prefers the exact browser mount inventory; native reads installed packages. */
export function brainGraph(
  snapshot: BrainServicesSnapshot,
  kind: Exclude<BrainGraphKind, BrainSessionGraphKind | 'peers'>,
  hostSlots?: BrainHostSlots,
): BrainGraph {
  if (kind === 'backend') return backendGraph(snapshot);
  return clientGraph(
    kind === 'web' ? (snapshot.clientPackages ?? snapshot.packages) : snapshot.packages,
    kind,
    hostSlots,
  );
}

/** A node and its direct connections in one graph, or undefined when the graph lacks it. */
export function brainNodeView(
  graph: BrainGraph,
  kind: BrainGraphSelection | 'latent',
  id: string,
): BrainNodeView | undefined {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const node = byId.get(id);
  if (!node) return undefined;
  return {
    kind,
    node,
    links: graph.links.flatMap((link): BrainNodeView['links'] =>
      link.source === id
        ? [
            {
              kinds: link.kinds,
              ...(link.evidence && { evidence: link.evidence }),
              direction: 'out' as const,
              node: byId.get(link.target)!,
            },
          ]
        : link.target === id
          ? [
              {
                kinds: link.kinds,
                ...(link.evidence && { evidence: link.evidence }),
                direction: 'in' as const,
                node: byId.get(link.source)!,
              },
            ]
          : [],
    ),
  };
}

export interface BrainUnifiedParts {
  /** The layers this scope read. */
  layers: Partial<Record<BrainGraphKind, BrainGraph>>;
  /** The session latent catalog as a graph, from {@link latentGraph}; absent when the scope has none. */
  latent?: BrainGraph;
  /** Defaults to included for a present layer and unavailable for a missing one. */
  status?: Partial<Record<BrainGraphKind, BrainLayerStatus>>;
  /** Session capabilities: direct tools join as nodes and pinned skills resolve through them. */
  capabilities?: readonly PoHeadlessCapability[];
  /** Prompt contribution owners, for section -pins-> skill, tool or hook links. */
  contributions?: readonly PoHeadlessPromptContribution[];
  /** Package origins, for owner nodes of direct tools whose owner no layer has. */
  packages?: readonly BrainPackage[];
  namespaces?: readonly Pick<PoCodemodeEntry, 'name' | 'equivalentService' | 'usesServices'>[];
}
export interface BrainUnifiedGraph extends BrainGraph {
  layerStatus: Record<BrainGraphKind, BrainLayerStatus> & { latent?: BrainLayerStatus };
  diagnostics: string[];
}

const PROVENANCE: Partial<Record<BrainLayerKind, BrainProvenance>> = { web: 'mounted', native: 'installed' };
const NO_DESCRIPTION = 'No description.';

function including<T>(list: T[] | undefined, value: T): T[] {
  return list?.includes(value) ? list : [...(list ?? []), value];
}

const ORIGIN = /(?:^|\s)(?:Plugin origin|Origin): ([^\s.]+)\.$/u;

function originIn(detail: string): string | undefined {
  return detail
    .split('\n')
    .map((line) => ORIGIN.exec(line)?.[1])
    .find(Boolean);
}

/**
 * Every layer merged by node id, each node and link tagged with the layers that have it. Direct tools join
 * as owner -provides-> tool, prompt sections pin the skill, tool or hook that wrote them, and a skill that
 * points at a namespace's guide also references that namespace. fold is for display: hooks become
 * plugin -handles-> event and pinned skill sections fold into their skill.
 */
export function unifiedGraph(parts: BrainUnifiedParts, options: { fold?: boolean } = {}): BrainUnifiedGraph {
  const nodes = new Map<string, BrainNode>();
  const links = new Map<string, BrainLink>();
  const diagnostics: string[] = [];
  const layerStatus = Object.fromEntries(
    BRAIN_GRAPH_KINDS.map((kind) => [kind, parts.status?.[kind] ?? (parts.layers[kind] ? 'included' : 'unavailable')]),
  ) as BrainUnifiedGraph['layerStatus'];
  if (parts.latent) layerStatus.latent = 'included';
  const addNode = (node: BrainNode, kind: BrainLayerKind) => {
    const previous = nodes.get(node.id);
    const provenance = PROVENANCE[kind];
    // Several layers name the same plugin's origin: once merged, it reads once, last.
    const origin = previous && (originIn(previous.detail) ?? originIn(node.detail));
    const strip = (text: string) =>
      origin
        ? text
            .split('\n')
            .map((line) => line.replace(ORIGIN, '').trim())
            .filter(Boolean)
            .join('\n')
        : text;
    const before = previous ? strip(previous.detail) : '';
    const incoming = strip(node.detail);
    const body = !previous
      ? node.detail
      : before.includes(incoming) || incoming.endsWith(NO_DESCRIPTION)
        ? before
        : before.endsWith(NO_DESCRIPTION)
          ? incoming
          : [before, incoming].filter(Boolean).join('\n');
    const detail = origin ? [body, `Origin: ${origin}.`].filter(Boolean).join('\n') : body;
    const merged: BrainNode = {
      ...(previous ?? node),
      detail,
      origin: node.origin === 'unknown' ? (previous?.origin ?? node.origin) : (node.origin ?? previous?.origin),
      layers: including(previous?.layers, kind),
      ...(previous?.self || node.self ? { self: true } : {}),
      ...(previous?.trustedAssistant || node.trustedAssistant ? { trustedAssistant: true } : {}),
      // A latent offer for a live node still carries how to request it.
      ...(node.latentKind !== undefined && previous?.latentKind === undefined ? latentFields(node) : {}),
    };
    if (provenance) merged.provenance = including(previous?.provenance, provenance);
    nodes.set(node.id, merged);
  };
  const addLink = (link: BrainLink, kind: BrainLayerKind) => {
    const key = `${link.source}\0${link.target}`;
    const previous = links.get(key);
    const provenance = PROVENANCE[kind];
    const merged: BrainLink = {
      source: link.source,
      target: link.target,
      kinds: link.kinds,
      evidence: link.evidence,
      layers: including(previous?.layers, kind),
    };
    if (provenance) merged.provenance = including(previous?.provenance, provenance);
    else if (previous?.provenance) merged.provenance = previous.provenance;
    mergeLink(links, merged);
  };
  for (const kind of BRAIN_GRAPH_KINDS) {
    const graph = parts.layers[kind];
    if (!graph) continue;
    for (const node of graph.nodes) addNode(node, kind);
    for (const link of graph.links) addLink(link, kind);
  }
  for (const node of parts.latent?.nodes ?? []) addNode(node, 'latent');
  for (const link of parts.latent?.links ?? []) addLink(link, 'latent');
  for (const namespace of parts.namespaces ?? []) {
    const source = `namespace:${namespace.name}`;
    if (!nodes.has(source)) continue;
    if (namespace.equivalentService) {
      const target = `service:${namespace.equivalentService}`;
      const service = nodes.get(target);
      if (service) {
        addLink({ source, target, kinds: ['equivalent-of'] }, 'skills');
        nodes.set(target, { ...service, detail: `${service.detail} Callable from code mode via ${namespace.name}.` });
      }
    }
    for (const serviceName of namespace.usesServices ?? []) {
      const target = `service:${serviceName}`;
      if (nodes.has(target)) {
        addLink({ source, target, kinds: ['uses'] }, 'skills');
      }
    }
  }
  const capabilities = parts.capabilities ?? [];
  const origins = originsOf(parts.packages ?? []);
  const owners = new Map<string, BrainNode>();
  for (const tool of capabilities) {
    if (tool.kind !== 'tool') continue;
    const id = `tool:${tool.name}`;
    addNode(
      {
        id,
        label: tool.name,
        role: 'tool',
        detail: `Direct tool from ${tool.source}.${tool.description ? ` ${tool.description}` : ''} ${tool.active ? 'Active in this session.' : `Not active${tool.reason ? `: ${tool.reason}` : ''}.`}`,
      },
      'skills',
    );
    // An owner that is not a layer, such as the po CLI, still owns its tools: give it a node.
    const owner = ownerNode(owners, tool.source, origins, 'Provides direct tools.');
    const node = owners.get(owner);
    if (node && !nodes.has(owner)) addNode(node, 'skills');
    addLink({ source: owner, target: id, kinds: ['provides'] }, 'skills');
  }
  // Exact-match local-only bridge: only capabilities applied in THIS session bridge to local inventory.
  const selfPeer = [...nodes.values()].find((node) => node.role === 'peer' && node.self === true);
  if (selfPeer) {
    const appliedInSelf = new Set<string>();
    const providedBy = new Map<string, Set<string>>();
    for (const link of links.values()) {
      if (link.target === selfPeer.id && link.kinds.includes('applied-in')) appliedInSelf.add(link.source);
      if (link.source.startsWith('plugin:') && link.kinds.includes('provides')) {
        const ownerName = link.source.slice('plugin:'.length);
        const set = providedBy.get(link.target) ?? new Set<string>();
        set.add(ownerName);
        providedBy.set(link.target, set);
      }
    }
    for (const capId of appliedInSelf) {
      if (!capId.startsWith('peer-capability:[')) continue;
      const tuple = parseLegacyBrainId(capId.slice('peer-capability:'.length));
      if (!Array.isArray(tuple) || tuple.length !== 3 || !tuple.every((part) => typeof part === 'string')) continue;
      const [capKind, capSource, capName] = tuple as [string, string, string];
      let localId: string | undefined;
      if (capKind === 'skill') {
        const candidate = `skill:${capSource}/${capName}`;
        if (nodes.has(candidate)) localId = candidate;
      } else if (capKind === 'tool') {
        const candidate = `tool:${capName}`;
        if (nodes.has(candidate) && providedBy.get(candidate)?.has(capSource)) localId = candidate;
      } else if (capKind === 'namespace') {
        const candidate = `namespace:${capName}`;
        if (nodes.has(candidate) && providedBy.get(candidate)?.has(capSource)) localId = candidate;
      }
      if (localId) {
        addLink({ source: capId, target: localId, kinds: ['equivalent-of'], evidence: ['applied-in-self'] }, 'peers');
      }
    }
  }
  // A3a: pointing at a namespace's guide skill is pointing at the namespace.
  const guided = new Map<string, string[]>();
  for (const link of links.values())
    if (link.kinds.includes('guides')) guided.set(link.target, [...(guided.get(link.target) ?? []), link.source]);
  // Snapshot: the loop adds links.
  for (const link of Array.from(links.values())) {
    if (!link.source.startsWith('skill:') || !link.target.startsWith('skill:')) continue;
    for (const namespace of guided.get(link.target) ?? [])
      addLink({ source: link.source, target: namespace, kinds: ['references'], evidence: ['via guide'] }, 'skills');
  }
  const used = usedSkills(capabilities);
  const skillId = (name: string) => {
    const skill = used.get(name);
    const id = skill && `skill:${skill.source}/${skill.name}`;
    return id && nodes.has(id) ? id : undefined;
  };
  const hooks = [...links.values()]
    .filter((link) => link.kinds.includes('owned-by'))
    .map((link) => ({ id: link.source, label: nodes.get(link.source)?.label, source: link.target.slice(7) }));
  const pinned = new Set<string>();
  for (const { section, owner } of parts.contributions ?? []) {
    // Core text has no named owner; promptGraph already links every owner to its section.
    if (owner.name === null || owner.kind === 'core') continue;
    const sectionId = `section:${section}`;
    if (!nodes.has(sectionId)) continue;
    // Context resources are not skills; promptGraph already links their owner to the section.
    if (owner.kind === 'resource' && section.startsWith('po-context-')) continue;
    const name = owner.name;
    const targets =
      owner.kind === 'resource'
        ? [skillId(name)].filter((id): id is string => id !== undefined)
        : owner.kind === 'tool'
          ? [`tool:${name}`].filter((id) => nodes.has(id))
          : hooks.filter((hook) => hook.label === name && owner.sources.includes(hook.source)).map((hook) => hook.id);
    if (!targets.length) {
      diagnostics.push(`Prompt section ${section}: ${owner.kind} ${name} has no node to pin.`);
      continue;
    }
    for (const target of targets) addLink({ source: sectionId, target, kinds: ['pins'] }, 'prompt');
    pinned.add(sectionId);
  }
  for (const node of nodes.values()) {
    if (node.role !== 'section' || pinned.has(node.id) || !node.label.startsWith('po-skill-')) continue;
    const target = skillId(node.label.slice('po-skill-'.length));
    if (!target) continue;
    addLink({ source: node.id, target, kinds: ['pins'] }, 'prompt');
    diagnostics.push(`Prompt section ${node.label}: pinned skill matched by name prefix, not by owner.`);
  }
  if (options.fold) {
    // Only handles edges are added during folding; the three input relations stay fixed.
    const runs = new Map<string, string[]>();
    const owners = new Map<string, string[]>();
    const pins = new Map<string, string[]>();
    const append = (index: Map<string, string[]>, key: string, value: string) => {
      const values = index.get(key);
      if (values) values.push(value);
      else index.set(key, [value]);
    };
    for (const link of links.values()) {
      if (link.kinds.includes('runs')) append(runs, link.target, link.source);
      if (link.kinds.includes('owned-by')) append(owners, link.source, link.target);
      if (link.kinds.includes('pins')) append(pins, link.source, link.target);
    }
    const folded = new Set<string>();
    for (const node of nodes.values()) {
      if (node.role === 'hook') {
        for (const owner of owners.get(node.id) ?? [])
          for (const event of runs.get(node.id) ?? [])
            addLink({ source: owner, target: event, kinds: ['handles'] }, 'lifecycle');
        folded.add(node.id);
      } else if (node.role === 'section' && node.label.startsWith('po-skill-')) {
        for (const id of pins.get(node.id) ?? []) {
          const skill = nodes.get(id);
          if (!skill || folded.has(id)) continue;
          nodes.set(id, {
            ...skill,
            detail: skill.detail + '\nPinned in the system prompt as section ' + node.label + '.',
          });
          folded.add(node.id);
        }
      }
    }
    for (const id of folded) nodes.delete(id);
    for (const [key, link] of links) if (folded.has(link.source) || folded.has(link.target)) links.delete(key);
  }
  const linked = new Set([...links.values()].flatMap((link) => [link.source, link.target]));
  return {
    nodes: [...nodes.values()]
      .filter(
        (node) => linked.has(node.id) || node.role === 'tool' || node.role === 'peer' || node.latentKind !== undefined,
      )
      .sort((a, b) => a.id.localeCompare(b.id)),
    links: [...links.values()].sort((a, b) => `${a.source}\0${a.target}`.localeCompare(`${b.source}\0${b.target}`)),
    layerStatus,
    diagnostics: [...new Set(diagnostics)].sort(),
  };
}

/** Latent fields a node carries from its offer. */
function latentFields(node: BrainNode): Partial<BrainNode> {
  return {
    latentKind: node.latentKind,
    ...(node.active === undefined ? {} : { active: node.active }),
    ...(node.approvable === undefined ? {} : { approvable: node.approvable }),
    ...(node.activationHint === undefined ? {} : { activationHint: node.activationHint }),
    ...(node.requestVia === undefined ? {} : { requestVia: node.requestVia }),
    ...(node.guide === undefined ? {} : { guide: node.guide }),
  };
}

/** Caller, child scope and effect of a namespace's declared access, for its node detail. */
function namespaceAccessText(access: NonNullable<PoCodemodeEntry['access']>): string {
  return [
    `caller ${access.caller ?? 'main'}`,
    ...(access.childScope ? [`child scope ${access.childScope}`] : []),
    ...(access.effect ? [`effect ${access.effect}`] : []),
  ].join(', ');
}

const LATENT_ROLES: Partial<Record<PoLatentOfferKind, BrainNodeRole>> = { mode: 'mode', namespace: 'namespace' };

function modeOf(when: PoHeadlessCondition | undefined): string | undefined {
  if (when?.attribution?.kind === 'mode') return when.attribution.name;
  const mode = when?.state?.['mode'];
  return typeof mode === 'string' ? mode : undefined;
}

/**
 * The session latent catalog as a graph. Every offer is a node with its activation metadata. An offer
 * -unlocks-> the namespaces it names, a mode-gated offer -activated-by-> its mode, and an approvable mode
 * -activated-by-> the namespace whose member requests it, such as mode:help -activated-by-> namespace:modes.
 */
export function latentGraph(offers: readonly PoLatentOffer[]): BrainGraph {
  const nodes = new Map<string, BrainNode>();
  const links = new Map<string, BrainLink>();
  for (const offer of offers) {
    const state = offer.active
      ? 'Active in this session.'
      : `Not active${offer.unavailableReason ? `: ${offer.unavailableReason}` : '.'}`;
    nodes.set(offer.id, {
      id: offer.id,
      label: offer.label,
      role: LATENT_ROLES[offer.kind] ?? 'latent',
      detail: [
        offer.description,
        `Latent ${offer.kind} from ${offer.source}. ${state}`,
        ...(offer.activationHint ? [`Activate with ${offer.activationHint}.`] : []),
      ]
        .filter(Boolean)
        .join('\n'),
      ...latentFields({ ...offer, role: 'latent', detail: '', latentKind: offer.kind }),
    });
  }
  const stub = (id: string, role: BrainNodeRole, detail: string) => {
    if (!nodes.has(id)) nodes.set(id, { id, label: id.slice(id.indexOf(':') + 1), role, detail });
  };
  for (const offer of offers) {
    for (const unlock of offer.unlocks ?? []) {
      const target = unlock.includes(':') ? unlock : `namespace:${unlock}`;
      if (target === offer.id) continue;
      stub(target, target.startsWith('namespace:') ? 'namespace' : 'latent', `Unlocked by ${offer.id}.`);
      mergeLink(links, { source: offer.id, target, kinds: ['unlocks'] });
    }
    const evidence = offer.requestVia ? { evidence: [offer.requestVia] } : {};
    const mode = offer.kind === 'mode' ? undefined : modeOf(offer.when);
    if (mode) {
      stub(`mode:${mode}`, 'mode', `Mode ${mode}.`);
      mergeLink(links, { source: offer.id, target: `mode:${mode}`, kinds: ['activated-by'], ...evidence });
    }
    const via =
      offer.kind === 'mode' && offer.approvable
        ? /^([A-Za-z_$][\w$]*)\./u.exec(offer.requestVia ?? '')?.[1]
        : undefined;
    if (via) {
      stub(`namespace:${via}`, 'namespace', `Code-mode namespace that requests ${offer.id}.`);
      mergeLink(links, { source: offer.id, target: `namespace:${via}`, kinds: ['activated-by'], ...evidence });
    }
  }
  return {
    nodes: [...nodes.values()].sort((a, b) => a.id.localeCompare(b.id)),
    links: [...links.values()].sort((a, b) => `${a.source}\0${a.target}`.localeCompare(`${b.source}\0${b.target}`)),
  };
}

/** Up to limit latent offer nodes whose id or label contains the name, for an id that matched nothing else. */
export function latentMatches(graph: BrainGraph, id: string, limit = 5): BrainNode[] {
  const query = id
    .slice(id.indexOf(':') + 1)
    .trim()
    .toLowerCase();
  if (!query) return [];
  return graph.nodes
    .filter(
      (node) =>
        node.latentKind !== undefined &&
        (node.id.toLowerCase().includes(query) || node.label.toLowerCase().includes(query)),
    )
    .slice(0, limit);
}

export interface BrainIdResolution {
  ids: string[];
  /** The friendly id the caller passed, when it was resolved to another. */
  resolvedFrom?: string;
  /** The code-mode member of `<ns>.<member>`, which resolves to its namespace. */
  member?: string;
}

const NAMED_PREFIXES = [
  'plugin',
  'namespace',
  'tool',
  'skill',
  'slot',
  'service',
  'event',
  'section',
  'hook',
  'peer',
  'profile',
  'peer-capability',
  'workspace',
  // Latent catalog ids, so friendly names such as 'help' or 'blog-writing' reach their offer.
  'mode',
  'domain',
  'catalog-plugin',
  'extension-layer',
  'scaffold',
  'agent',
  'workflow',
  'review',
  'lint',
];

function parseLegacyBrainId(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    // Malformed JSON is not a legacy id. Let the caller try ordinary lookup.
    return undefined;
  }
}
/**
 * Node ids for a friendly id: an exact id, `<ns>.<member>` (optionally after operation: or tool:) as its
 * namespace, `skill:<name>` as every declared copy, `hook:<name>` as every hook with that name, and a
 * bare name as a package (full or short), namespace, tool, skill, slot, service, event, section or hook.
 */
export function resolveBrainId(graph: BrainGraph, id: string): BrainIdResolution {
  const byId = new Set(graph.nodes.map((node) => node.id));
  if (byId.has(id)) return { ids: [id] };
  const resolved = (ids: string[], member?: string): BrainIdResolution => ({
    ids,
    resolvedFrom: id,
    ...(member === undefined ? {} : { member }),
  });
  if (id === 'core:po' && byId.has('plugin:po')) return resolved(['plugin:po']);
  const colon = id.indexOf(':');
  if (/^(?:skill|hook):\[/u.test(id)) {
    const tuple = parseLegacyBrainId(id.slice(colon + 1));
    if (Array.isArray(tuple) && tuple.every((part) => typeof part === 'string' || typeof part === 'number')) {
      const canonical = `${id.slice(0, colon)}:${tuple.join('/')}`;
      if (byId.has(canonical)) return resolved([canonical]);
    }
  }
  const operation = /^(?:operation:|tool:)?([A-Za-z_$][\w$]*)\.(.+)$/u.exec(id);
  if (operation && byId.has(`namespace:${operation[1]}`)) return resolved([`namespace:${operation[1]}`], operation[2]);
  const prefix = colon > 0 ? id.slice(0, colon) : '';
  const known = NAMED_PREFIXES.includes(prefix);
  const name = known ? id.slice(colon + 1) : id;
  const lookup = (kind: string): string[] => {
    if (kind === 'plugin')
      return graph.nodes
        .filter((node) => node.id.startsWith('plugin:') && (node.label === name || node.label.endsWith(`/${name}`)))
        .map((node) => node.id);
    if (kind === 'skill' || kind === 'hook')
      return graph.nodes.filter((node) => node.role === kind && node.label === name).map((node) => node.id);
    if (kind === 'peer' || kind === 'profile' || kind === 'peer-capability') {
      if (byId.has(`${kind}:${name}`)) return [`${kind}:${name}`];
      return graph.nodes.filter((node) => node.role === kind && node.label === name).map((node) => node.id);
    }
    return byId.has(`${kind}:${name}`) ? [`${kind}:${name}`] : [];
  };
  for (const kind of known ? [prefix] : NAMED_PREFIXES) {
    const ids = lookup(kind);
    if (ids.length) return resolved(ids);
  }
  return { ids: [] };
}

/** Up to limit node ids whose id or label contains the name, label prefix matches first. */
export function suggestBrainIds(graph: BrainGraph, id: string, limit = 5): string[] {
  const colon = id.indexOf(':');
  const query = (NAMED_PREFIXES.includes(id.slice(0, Math.max(colon, 0))) ? id.slice(colon + 1) : id)
    .split('.')[0]!
    .trim()
    .toLowerCase();
  if (!query) return [];
  return graph.nodes
    .filter((node) => node.id.toLowerCase().includes(query) || node.label.toLowerCase().includes(query))
    .map((node) => ({ id: node.id, rank: node.label.toLowerCase().startsWith(query) ? 0 : 1, size: node.label.length }))
    .sort((a, b) => a.rank - b.rank || a.size - b.size || a.id.localeCompare(b.id))
    .slice(0, limit)
    .map((entry) => entry.id);
}

const LINK_WEIGHT: Record<BrainLinkKind, number> = {
  requires: 5,
  references: 4,
  guides: 3,
  provides: 3,
  ships: 3,
  pins: 3,
  fills: 2,
  declares: 2,
  runs: 2,
  'owned-by': 2,
  handles: 2,
  consumes: 1,
  'equivalent-of': 3,
  'reports-to': 4,
  'shares-group': 3,
  'uses-profile': 3,
  'configured-for': 2,
  'applied-in': 5,
  're-exports': 4,
  uses: 3,
  unlocks: 4,
  'activated-by': 5,
};

/** A link scores as its strongest relation. */
export function brainEdgeWeight(kinds: readonly BrainLinkKind[]): number {
  return Math.max(1, ...kinds.map((kind) => LINK_WEIGHT[kind]));
}

const HUB_DEGREE = 8;
const OWNER_LINKS = new Set<BrainLinkKind>(['ships', 'provides', 'declares', 'fills']);
const isOwner = (id: string) => id.startsWith('plugin:');

/**
 * Nodes a related walk passes over: busy services, events, slots and Po core (more than 8 links in and out),
 * scope plumbing, and prompt sections several owners write to. Plugins are never hubs.
 * ponytail: a fixed degree threshold; make it relative to graph size if real graphs outgrow it.
 */
function brainHubs(graph: BrainGraph): Set<string> {
  const degree = new Map<string, number>();
  const owners = new Map<string, number>();
  for (const link of graph.links) {
    degree.set(link.source, (degree.get(link.source) ?? 0) + 1);
    degree.set(link.target, (degree.get(link.target) ?? 0) + 1);
    if (link.target.startsWith('section:') && isOwner(link.source))
      owners.set(link.target, (owners.get(link.target) ?? 0) + 1);
  }
  return new Set(
    graph.nodes
      .filter(({ id }) =>
        id.startsWith('section:')
          ? (owners.get(id) ?? 0) > 1
          : (/^(?:service|event|slot):/u.test(id) || id === 'plugin:po') &&
            ((degree.get(id) ?? 0) > HUB_DEGREE || (id.startsWith('service:') && PLUMBING_SERVICES.has(id.slice(8)))),
      )
      .map(({ id }) => id),
  );
}

export interface BrainRelatedNode {
  id: string;
  label: string;
  role: BrainNodeRole;
  sessionId?: string;
  trustedAssistant?: boolean;
  /** Link kinds of the final step on path into this node (direct link kinds when hops === 1). */
  kinds?: BrainLinkKind[];
  /** Direction of that final step relative to the previous node on path ('out' means prev -> node). */
  direction?: 'out' | 'in';
  /** Sum of the best 10 paths, each its weakest link over its hop count. */
  score: number;
  hops: number;
  /** The best scoring path from the start, start first. */
  path: string[];
}
export interface BrainCluster {
  id: string;
  basis: 'domain' | 'mode' | 'relations';
  plugins: string[];
}
export interface BrainRelatedWalk {
  related: BrainRelatedNode[];
  groupedByPlugin: { plugin: string; score: number; nodes: string[] }[];
  clusters: BrainCluster[];
  skippedHubs: string[];
}
export interface BrainRelatedOptions {
  depth?: number;
  limit?: number;
  includeHubs?: boolean;
  /** Selection conditions of skills and hooks, by owning package, for domain and mode clusters. */
  conditions?: readonly { source: string; when?: PoHeadlessCapability['when'] }[];
  /** Called while walking, so an aborted run stops. */
  check?: () => void;
}

/** Nodes within depth links of start in either direction, ranked, grouped by owning plugin and clustered. */
export function brainRelated(graph: BrainGraph, start: string, options: BrainRelatedOptions = {}): BrainRelatedWalk {
  const depth = options.depth ?? 3;
  const limit = options.limit ?? 30;
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const adjacency = new Map<
    string,
    { id: string; weight: number; kinds: BrainLinkKind[]; direction: 'out' | 'in' }[]
  >();
  const owners = new Map<string, Set<string>>();
  const owned = (id: string, owner: string) => owners.set(id, (owners.get(id) ?? new Set()).add(owner));
  for (const link of graph.links) {
    const weight = brainEdgeWeight(link.kinds);
    adjacency.set(link.source, [
      ...(adjacency.get(link.source) ?? []),
      { id: link.target, weight, kinds: link.kinds, direction: 'out' },
    ]);
    adjacency.set(link.target, [
      ...(adjacency.get(link.target) ?? []),
      { id: link.source, weight, kinds: link.kinds, direction: 'in' },
    ]);
    if (isOwner(link.source) && link.kinds.some((kind) => OWNER_LINKS.has(kind))) owned(link.target, link.source);
    if (link.kinds.includes('owned-by') && isOwner(link.target)) owned(link.source, link.target);
  }
  const ownersOf = (id: string) => (isOwner(id) ? [id] : [...(owners.get(id) ?? [])]);
  const hubs = options.includeHubs ? new Set<string>() : brainHubs(graph);
  const skipped = new Set<string>();
  const found = new Map<
    string,
    { scores: number[]; hops: number; best: number; path: string[]; kinds: BrainLinkKind[]; direction: 'out' | 'in' }
  >();
  let steps = 0;
  const visit = (id: string, path: string[], bottleneck: number) => {
    if (++steps % 1024 === 0) options.check?.();
    for (const edge of adjacency.get(id) ?? []) {
      if (path.includes(edge.id)) continue;
      if (hubs.has(edge.id)) {
        skipped.add(edge.id);
        continue;
      }
      const next = [...path, edge.id];
      const hops = next.length - 1;
      const weight = Math.min(bottleneck, edge.weight);
      const score = weight / hops;
      const entry = found.get(edge.id) ?? {
        scores: [],
        hops,
        best: -1,
        path: next,
        kinds: edge.kinds,
        direction: edge.direction,
      };
      entry.scores.push(score);
      if (score > entry.best)
        Object.assign(entry, { best: score, path: next, kinds: edge.kinds, direction: edge.direction });
      entry.hops = Math.min(entry.hops, hops);
      found.set(edge.id, entry);
      if (hops < depth) visit(edge.id, next, weight);
    }
  };
  visit(start, [start], Number.POSITIVE_INFINITY);
  options.check?.();
  const related = [...found]
    .filter(([id]) => id !== start)
    .map(([id, entry]): BrainRelatedNode => {
      const node = byId.get(id)!;
      const top = entry.scores.sort((a, b) => b - a).slice(0, 10);
      const score = Number(top.reduce((sum, value) => sum + value, 0).toFixed(3));
      return {
        id,
        label: node.label,
        role: node.role,
        kinds: entry.kinds,
        direction: entry.direction,
        score,
        hops: entry.hops,
        path: entry.path,
        ...(node.sessionId === undefined ? {} : { sessionId: node.sessionId }),
        ...(node.trustedAssistant ? { trustedAssistant: true } : {}),
      };
    })
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, limit);
  const grouped = new Map<string, { plugin: string; score: number; nodes: string[] }>();
  for (const node of related)
    for (const plugin of ownersOf(node.id)) {
      const entry = grouped.get(plugin) ?? { plugin, score: 0, nodes: [] };
      entry.score = Number((entry.score + node.score).toFixed(3));
      entry.nodes.push(node.id);
      grouped.set(plugin, entry);
    }
  const groupedByPlugin = [...grouped.values()].sort((a, b) => b.score - a.score || a.plugin.localeCompare(b.plugin));
  const near = new Set([...ownersOf(start), ...grouped.keys()]);
  const groups = new Map<string, BrainCluster>();
  const join = (basis: BrainCluster['basis'], name: string, plugin: string) => {
    const id = `${basis}:${name}`;
    const group = groups.get(id) ?? { id, basis, plugins: [] };
    group.plugins = including(group.plugins, plugin);
    groups.set(id, group);
  };
  for (const { source, when } of options.conditions ?? []) {
    if (!when) continue;
    const attributed = (kind: string) => (when.attribution?.kind === kind ? when.attribution.name : undefined);
    for (const domain of [when.domain, ...(when.domains ?? []), attributed('domain')])
      if (domain) join('domain', domain, `plugin:${source}`);
    for (const mode of [attributed('mode'), when.state?.mode]) if (mode) join('mode', mode, `plugin:${source}`);
  }
  // Cross-plugin skill relations, including references through a namespace guide, never pass a hub.
  const parent = new Map<string, string>();
  const root = (id: string): string => {
    const up = parent.get(id) ?? id;
    return up === id ? id : root(up);
  };
  for (const link of graph.links) {
    if (!link.source.startsWith('skill:') || !link.kinds.some((kind) => kind === 'requires' || kind === 'references'))
      continue;
    for (const from of ownersOf(link.source))
      for (const to of ownersOf(link.target)) if (from !== to) parent.set(root(from), root(to));
  }
  const components = new Map<string, string[]>();
  for (const id of new Set([...parent.keys(), ...parent.values()]))
    components.set(root(id), including(components.get(root(id)), id));
  for (const members of components.values()) {
    const plugins = [...members].sort();
    groups.set(`relations:${plugins[0]}`, { id: `relations:${plugins[0]}`, basis: 'relations', plugins });
  }
  const clusters = [...groups.values()]
    .filter((group) => group.plugins.some((plugin) => near.has(plugin)))
    .map((group) => ({ ...group, plugins: [...group.plugins].sort() }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return { related, groupedByPlugin, clusters, skippedHubs: [...skipped].sort() };
}

/**
 * Folds each node with exactly one owning plugin into that plugin, for a map too large to lay out. Links follow
 * their endpoints, so plugin-to-plugin wiring stays; nodes shared by several owners, or none, stay as they are.
 */
export function collapseToPlugins(graph: BrainGraph): BrainGraph {
  const owners = new Map<string, Set<string>>();
  const owned = (id: string, owner: string) => owners.set(id, (owners.get(id) ?? new Set()).add(owner));
  for (const link of graph.links) {
    if (isOwner(link.source) && link.kinds.some((kind) => OWNER_LINKS.has(kind)) && !isOwner(link.target))
      owned(link.target, link.source);
    if (link.kinds.includes('owned-by') && isOwner(link.target) && !isOwner(link.source))
      owned(link.source, link.target);
  }
  const uncollapsed = new Set(
    graph.nodes
      .filter((node) => node.role === 'peer' || node.role === 'profile' || node.role === 'peer-capability')
      .map((node) => node.id),
  );
  const into = new Map<string, string>();
  for (const [id, set] of owners) if (set.size === 1 && !uncollapsed.has(id)) into.set(id, [...set][0]!);
  const folded = new Map<string, number>();
  for (const owner of into.values()) folded.set(owner, (folded.get(owner) ?? 0) + 1);
  const nodes = new Map<string, BrainNode>();
  for (const node of graph.nodes) {
    if (into.has(node.id)) continue;
    const count = folded.get(node.id);
    nodes.set(node.id, count ? { ...node, detail: `${node.detail}\nGroups ${count} owned nodes.` } : node);
  }
  const links = new Map<string, BrainLink>();
  for (const link of graph.links) {
    const source = into.get(link.source) ?? link.source;
    const target = into.get(link.target) ?? link.target;
    if (source === target) continue;
    mergeLink(links, { ...link, source, target });
  }
  return { nodes: [...nodes.values()], links: [...links.values()] };
}
