import { HOST_SLOT_METADATA, useT, type BrainServicesSnapshot } from '@agimon-ai/po-core/web';
import {
  Badge,
  Button,
  Checkbox,
  ConnectorIcon,
  EmptyState,
  Input,
  LoadingState,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-web-components';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';

import {
  BRAIN_GRAPH_KINDS,
  brainGraph,
  brainLinkLabel,
  brainRelated,
  collapseToPlugins,
  resolveBrainId,
  unifiedGraph,
  type BrainCluster,
  type BrainGraph,
  type BrainGraphKind,
  type BrainGraphSelection,
  type BrainMcpNodeDetail,
  type BrainNode,
  type BrainNodeRole,
  type BrainPeersGraph,
  type BrainSessionGraph,
  type BrainSessionGraphKind,
} from '../../../../../../types/brainGraph';
import {
  brainNeighborhood,
  brainPhysicsStep,
  brainSeed,
  brainSettle,
  MAX_BRAIN_SIMULATION_NODES,
  type BrainPoint,
} from './brainLayout';

export interface BrainViewProps {
  services: BrainServicesSnapshot;
  state?: 'populated' | 'loading' | 'empty' | 'error';
  /** Only session pages supply session read states. */
  lifecycle?: BrainSessionGraph | 'loading' | 'error';
  prompt?: BrainSessionGraph | 'loading' | 'error';
  skills?: BrainSessionGraph | 'loading' | 'error';
  peers?: BrainPeersGraph | 'loading' | 'error';
  peerSessionAction?: (peerId: string) => (() => void) | undefined;
  initialSelection?: string;
  initialGraph?: BrainGraphSelection;
  /** Layers the All map starts with; defaults to every layer this scope supplies (including Peers at session scope). */
  initialLayers?: readonly BrainGraphKind[];
  initialQuery?: string;
  /** Forces the phone list (true) or the map (false); otherwise a list below 640px wide. */
  phone?: boolean;
  simulation?: { enabled: boolean; pending?: boolean; error?: string; onChange(enabled: boolean): void };
  /** Reads the snapshot again. */
  onRefresh?: () => void;
  /** True while a read is in flight, so Refresh shows busy instead of stacking reads. */
  refreshing?: boolean;
  /** Names the scope in a badge beside the views. */
  scope?: 'session' | 'workspace' | 'host';
  /** A tab drops the visible heading and description, since the tab already names the Brain. */
  chrome?: 'page' | 'tab';
  /** Each new request moves the open view to its graph and optional canonical node selection. */
  graphRequest?: { graph: BrainGraphKind; selection?: string } | undefined;
  /** Reads one prompt section's or contribution's text for a live revision, only when the person asks. */
  onReadPromptText?: (input: PromptTextQuery, signal: AbortSignal) => Promise<string>;
  /** Reads canonical-ID sanitized detail for an outbound or inbound MCP node on selection. */
  onReadMcpNodeDetail?: (
    input: { nodeId: string; revision: number },
    signal: AbortSignal,
  ) => Promise<BrainMcpNodeDetail>;
  /** Direction-specific inspector actions contributed through help.brain.node-actions. */
  nodeActions?: readonly {
    readonly id: string;
    readonly label: string;
    matches(node: BrainNode): boolean;
    run(node: BrainNode): void;
  }[];
  /** Fixes the clock for member-status expiry checks; disables the expiry timer when set. */
  now?: number;
}
export type PromptTextQuery = { revision: number } & ({ section: string } | { contribution: string });
type TextTarget = { section: string } | { contribution: string };

const defaultLayersWithoutPeers = BRAIN_GRAPH_KINDS.filter((kind) => kind !== 'peers');
const TONE: Record<BrainNodeRole, string> = {
  peer: 'var(--po-green)',
  profile: 'var(--po-cyan)',
  'peer-capability': 'var(--po-blue)',
  service: 'var(--po-green)',
  namespace: 'var(--po-blue)',
  plugin: 'var(--po-text)',
  slot: 'var(--po-cyan)',
  event: 'var(--po-cyan)',
  hook: 'var(--po-yellow)',
  section: 'var(--po-cyan)',
  skill: 'var(--po-blue)',
  tool: 'var(--po-green)',
  workspace: 'var(--po-cyan)',
  'mcp-server': 'var(--po-orange)',
  mode: 'var(--po-yellow)',
  latent: 'var(--po-dim)',
};
const EMPTY_GRAPH: BrainGraph = { nodes: [], links: [] };
const isSession = (value: BrainGraphSelection): value is BrainSessionGraphKind | 'peers' =>
  value === 'lifecycle' || value === 'prompt' || value === 'skills' || value === 'peers';

/** Hubs keep their names at any zoom, like a map's capitals. */
const HUB_LABELS = 12;
const PAD = 40;
const MIN_VIEW = 420;
const MAX_MEMBER_STATUS_TIMER_MS = 2_147_483_647;

/** Older remote hosts still send the legacy marker, so the badge reads both. */
function isPeerTrustedAssistant(node: BrainNode): boolean {
  // po-assistant-terminology: ignore - legacy remote host field read for compatibility.
  return node.trustedAssistant === true || (node as { bot?: boolean }).bot === true;
}

function isOtherPeer(node: BrainNode): boolean {
  return node.role === 'peer' && node.self !== true && node.detail !== 'This session';
}

// ponytail: lift to @agimon-ai/po-core/web if a third caller appears.
function memberStatusLine(status: BrainNode['status'], now: number, t: ReturnType<typeof useT>): string | undefined {
  if (!status) return undefined;
  const expiresMs = Date.parse(status.expiresAt);
  if (!Number.isFinite(expiresMs) || expiresMs <= now) return undefined;
  const text = status.text?.trim() ?? '';
  if (status.busy && text) return t('help.brain.memberBusyWithText', 'Busy · {text}', { text });
  if (status.busy) return t('help.brain.memberBusy', 'Busy');
  return text || undefined;
}

interface ViewBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

function fit(points: readonly BrainPoint[]): ViewBox {
  if (points.length === 0) return { x: -100, y: -100, w: 200, h: 200 };
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  // A floor keeps a graph of a few nodes from filling the canvas with giant dots.
  const w = Math.max(MIN_VIEW, Math.max(...xs) - Math.min(...xs) + PAD * 2);
  const h = Math.max(MIN_VIEW, Math.max(...ys) - Math.min(...ys) + PAD * 2);
  return { x: (Math.max(...xs) + Math.min(...xs) - w) / 2, y: (Math.max(...ys) + Math.min(...ys) - h) / 2, w, h };
}

export function BrainView({
  services,
  state: servicesState = 'populated',
  lifecycle,
  prompt,
  skills,
  peers,
  peerSessionAction,
  initialSelection,
  initialGraph,
  initialLayers,
  initialQuery = '',
  phone,
  simulation,
  onRefresh,
  refreshing = false,
  scope,
  chrome = 'page',
  graphRequest,
  onReadPromptText,
  onReadMcpNodeDetail,
  nodeActions,
  now,
}: BrainViewProps) {
  const t = useT();
  const [statusClock, setStatusClock] = useState(() => Date.now());
  const effectiveNow = now ?? statusClock;
  useEffect(() => {
    if (now !== undefined) return;
    const peerNodes = typeof peers === 'object' ? peers.nodes : [];
    const currentNow = Date.now();
    let earliest = Infinity;
    let missed = false;
    for (const node of peerNodes) {
      if (!isOtherPeer(node) || !node.status) continue;
      const exp = Date.parse(node.status.expiresAt);
      if (!Number.isFinite(exp)) continue;
      if (exp <= currentNow) {
        if (exp > statusClock) missed = true;
        continue;
      }
      if (exp < earliest) earliest = exp;
    }
    if (missed) {
      setStatusClock(currentNow);
      return;
    }
    const timer = Number.isFinite(earliest)
      ? setTimeout(() => setStatusClock(Date.now()), Math.min(earliest - currentNow, MAX_MEMBER_STATUS_TIMER_MS))
      : undefined;
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        setStatusClock(Date.now());
      }
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [now, peers, statusClock]);
  const GRAPHS: { id: BrainGraphSelection; label: string }[] = [
    { id: 'all', label: t('help.brain.all', 'All') },
    { id: 'backend', label: t('help.brain.backend', 'Backend') },
    { id: 'web', label: t('help.brain.web', 'Web') },
    { id: 'native', label: t('help.brain.native', 'Native') },
  ];
  if (lifecycle) GRAPHS.push({ id: 'lifecycle', label: t('help.brain.lifecycle', 'Lifecycle') });
  if (prompt) GRAPHS.push({ id: 'prompt', label: t('help.brain.prompt', 'Prompt') });
  if (skills) GRAPHS.push({ id: 'skills', label: t('help.brain.skills', 'Skills') });
  if (peers) GRAPHS.push({ id: 'peers', label: t('help.brain.peers', 'Peers') });
  const sessionReads: Partial<
    Record<BrainSessionGraphKind | 'peers', BrainSessionGraph | BrainPeersGraph | 'loading' | 'error'>
  > = {
    lifecycle,
    prompt,
    skills,
    peers,
  };

  const ROLE_LABEL: Record<BrainNodeRole, string> = {
    peer: t('help.brain.peer', 'Peer'),
    profile: t('help.brain.profile', 'Profile'),
    'peer-capability': t('help.brain.peerCapability', 'Capability'),
    service: t('help.brain.service', 'Service'),
    namespace: t('help.brain.namespace', 'Code-mode namespace'),
    plugin: t('help.brain.plugin', 'Plugin'),
    slot: t('help.brain.slot', 'Slot'),
    event: t('help.brain.event', 'Event'),
    hook: t('help.brain.hook', 'Hook'),
    section: t('help.brain.promptSection', 'Prompt section'),
    skill: t('help.brain.skill', 'Skill'),
    tool: t('help.brain.tool', 'Tool'),
    workspace: t('help.brain.workspace', 'Workspace'),
    'mcp-server': t('help.brain.mcpServer', 'MCP server'),
    mode: t('help.brain.mode', 'Mode'),
    latent: t('help.brain.latent', 'Latent offer'),
  };

  const EMPTY_TEXT: Record<BrainGraphSelection, string> = {
    all: t('help.brain.emptyAll', 'The chosen layers have nothing to map in this scope yet.'),
    backend: t('help.brain.emptyBackend', 'No service connections in this scope yet.'),
    web: t('help.brain.emptyWeb', 'No web slots or fills are published in this scope yet.'),
    native: t('help.brain.emptyNative', 'No native slot metadata yet. Packages publish it on their next build.'),
    lifecycle: t('help.brain.emptyLifecycle', 'This session has no applied lifecycle hooks.'),
    prompt: t('help.brain.emptyPrompt', 'No system prompt has been built in this session yet.'),
    skills: t('help.brain.emptySkills', 'This session has no skills.'),
    peers: t(
      'help.brain.emptyPeers',
      'Only this session is visible. Other sessions appear here when this session can message them.',
    ),
  };
  const CLUSTER_LABEL: Record<BrainCluster['basis'], string> = {
    domain: t('help.brain.clusterDomain', 'Domain'),
    mode: t('help.brain.clusterMode', 'Mode'),
    relations: t('help.brain.clusterRelations', 'Skill links'),
  };
  const READING: Record<BrainSessionGraphKind | 'peers', string> = {
    lifecycle: t('help.brain.readingLifecycle', 'Reading lifecycle hooks…'),
    prompt: t('help.brain.readingPrompt', 'Reading the system prompt…'),
    skills: t('help.brain.readingSkills', 'Reading skills…'),
    peers: t('help.brain.readingPeers', 'Reading peer information…'),
  };
  const READ_FAILED: Record<BrainSessionGraphKind | 'peers', string> = {
    lifecycle: t('help.brain.lifecycleReadFailed', 'Lifecycle hooks could not be read'),
    prompt: t('help.brain.promptReadFailed', 'The system prompt could not be read'),
    skills: t('help.brain.skillsReadFailed', 'Skills could not be read'),
    peers: t('help.brain.peersReadFailed', 'Peer information could not be read'),
  };
  const UNAVAILABLE: Record<BrainSessionGraphKind | 'peers', string> = {
    lifecycle: t('help.brain.lifecycleUnavailable', 'Lifecycle hooks are unavailable'),
    prompt: t('help.brain.promptUnavailable', 'The system prompt is unavailable'),
    skills: t('help.brain.skillsUnavailable', 'Skills are unavailable'),
    peers: t('help.brain.peersUnavailable', 'Peer information unavailable'),
  };

  const [selectedTab, setKind] = useState<BrainGraphSelection | undefined>(initialGraph);
  // A client-only host has no service graph. Respect explicit selections, including Backend.
  const tab = selectedTab ?? (!services.packages.length && services.clientPackages?.length ? 'web' : 'backend');
  const [layers, setLayers] = useState<readonly BrainGraphKind[]>(
    () => initialLayers ?? (peers !== undefined ? BRAIN_GRAPH_KINDS : defaultLayersWithoutPeers),
  );
  const includePeersId = useId();
  const reportingArrowId = useId();
  const [query, setQuery] = useState(initialQuery);
  const [expanded, setExpanded] = useState(false);
  const [expandedServers, setExpandedServers] = useState<ReadonlySet<string>>(() => new Set());
  const [showUnavailableMcp, setShowUnavailableMcp] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const [seenRequest, setSeenRequest] = useState(graphRequest);
  const [pendingSelection, setPendingSelection] = useState<string | undefined>(graphRequest?.selection);
  const [selectionNotice, setSelectionNotice] = useState<string>();
  if (graphRequest !== seenRequest) {
    setSeenRequest(graphRequest);
    if (graphRequest) {
      setKind(graphRequest.graph);
      setPendingSelection(graphRequest.selection);
      setSelectionNotice(undefined);
    }
  }
  useEffect(() => {
    // Without media queries (some embedded views and DOM shims) the map stays on.
    if (phone !== undefined || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia('(max-width: 639px)');
    const update = () => setNarrow(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [phone]);
  const kind = isSession(tab) && !sessionReads[tab] ? 'backend' : tab;
  const listMode = phone ?? (narrow && kind !== 'peers');
  const usePicker = phone ?? (narrow && !peers);
  const sessionRead = isSession(kind) ? sessionReads[kind] : undefined;
  const sessionSnapshot = typeof sessionRead === 'object' && 'graph' in sessionRead ? sessionRead : undefined;
  const peerSnapshot = typeof peers === 'object' ? peers : undefined;
  const peerCount = peerSnapshot ? peerSnapshot.nodes.filter((node) => node.role === 'peer').length : 0;
  const peerState = peerSnapshot
    ? peerSnapshot.layerStatus.peers !== 'included'
      ? 'unavailable'
      : peerCount === 0
        ? 'empty'
        : 'populated'
    : peers;
  const selfOnlyPeers = peerState === 'populated' && peerCount === 1;
  const peersInAll = kind === 'all' && layers.includes('peers');
  const lifecycleSnapshot = typeof lifecycle === 'object' ? lifecycle : undefined;
  const sessionModel = sessionSnapshot?.graph;
  const state =
    kind === 'peers'
      ? (peerState ?? 'loading')
      : isSession(kind)
        ? sessionSnapshot
          ? sessionSnapshot.ready
            ? 'populated'
            : 'unavailable'
          : sessionRead === 'error'
            ? 'error'
            : 'loading'
        : peersInAll && peerState === 'populated'
          ? 'populated'
          : servicesState;
  const [selected, select] = useState(initialSelection);
  const [hovered, hover] = useState<string>();
  const [lifecycleRevision, setLifecycleRevision] = useState(lifecycleSnapshot?.revision);
  // Hook ids are local to an applied revision. Do not reselect the same position after a replacement.
  if (lifecycleSnapshot && lifecycleSnapshot.revision !== lifecycleRevision) {
    setLifecycleRevision(lifecycleSnapshot.revision);
    if (selected?.startsWith('hook:')) select(undefined);
    if (hovered?.startsWith('hook:')) hover(undefined);
  }
  // A section selected in one prompt revision is not the same text in the next.
  const promptRevision = typeof prompt === 'object' ? prompt.revision : undefined;
  const [seenPromptRevision, setSeenPromptRevision] = useState(promptRevision);
  if (promptRevision !== seenPromptRevision) {
    setSeenPromptRevision(promptRevision);
    if (selected?.startsWith('section:')) select(undefined);
    if (hovered?.startsWith('section:')) hover(undefined);
  }
  // Text belongs to one revision and section. Leaving either aborts the read and drops the text, so returning never reveals it unasked.
  const [promptText, setPromptText] = useState<{ key: string; value: { text: string } | 'loading' | 'error' }>();
  const textRead = useRef<AbortController | undefined>(undefined);
  const needle = query.trim().toLowerCase();
  const matchesSafeMetadata = useCallback(
    (node: BrainNode, term: string) =>
      node.label.toLowerCase().includes(term) ||
      node.id.toLowerCase().includes(term) ||
      (node.mcpServerName?.toLowerCase().includes(term) ?? false) ||
      (node.mcpPiName?.toLowerCase().includes(term) ?? false) ||
      (node.mcpSource?.toLowerCase().includes(term) ?? false) ||
      (node.mcpDirection?.toLowerCase().includes(term) ?? false),
    [],
  );
  const model = useMemo(() => {
    let rawGraph: BrainGraph;
    let merged: string[] = [];
    let collapsed = false;
    if (kind === 'all') {
      const reads: Partial<Record<BrainGraphKind, BrainGraph>> = {};
      for (const layer of layers) {
        if (layer === 'peers') {
          if (peerState === 'populated') reads.peers = peerSnapshot;
          continue;
        }
        const read = isSession(layer) ? { lifecycle, prompt, skills }[layer] : undefined;
        if (!isSession(layer)) reads[layer] = brainGraph(services, layer, HOST_SLOT_METADATA);
        else if (typeof read === 'object' && read.ready) reads[layer] = read.graph;
      }
      const skillsIncluded = typeof skills === 'object' && skills.ready && reads.skills !== undefined;
      const unified = unifiedGraph(
        {
          layers: reads,
          capabilities: skillsIncluded ? skills.capabilities : undefined,
          namespaces: skillsIncluded ? skills.namespaces : undefined,
          contributions: typeof prompt === 'object' && reads.prompt !== undefined ? prompt.contributions : undefined,
          packages: services.packages,
        },
        { fold: true },
      );
      merged = unified.diagnostics;
      // Search runs BEFORE 400-node folding so matching folded children and their parents stay reachable.
      const hasSearchMatch =
        needle.length > 0 &&
        (resolveBrainId(unified, query.trim()).ids.length > 0 ||
          unified.nodes.some((node) => matchesSafeMetadata(node, needle)));
      collapsed = !expanded && !hasSearchMatch && unified.nodes.length > MAX_BRAIN_SIMULATION_NODES;
      rawGraph = collapsed ? collapseToPlugins(unified) : unified;
    } else {
      rawGraph =
        kind === 'peers'
          ? (peerSnapshot ?? EMPTY_GRAPH)
          : isSession(kind)
            ? (sessionModel ?? EMPTY_GRAPH)
            : brainGraph(services, kind, HOST_SLOT_METADATA);
    }
    // Collapse disconnected/disabled outbound MCP server children by default unless expanded, searched, or selected.
    const hiddenServerIds = new Set<string>();
    for (const node of rawGraph.nodes) {
      if (
        node.role === 'mcp-server' &&
        (node.mcpDisabled || (node.mcpState !== undefined && node.mcpState !== 'connected')) &&
        !expandedServers.has(node.label)
      ) {
        hiddenServerIds.add(node.label);
      }
    }
    let graph = rawGraph;
    if (hiddenServerIds.size > 0) {
      const visibleNodes = rawGraph.nodes.filter((node) => {
        if (node.mcpDirection !== 'outbound' || node.role !== 'tool' || !node.mcpServerName) return true;
        if (!hiddenServerIds.has(node.mcpServerName)) return true;
        if (selected === node.id || pendingSelection === node.id) return true;
        if (needle.length > 0 && matchesSafeMetadata(node, needle)) return true;
        return false;
      });
      const visibleIds = new Set(visibleNodes.map((n) => n.id));
      graph = {
        nodes: visibleNodes,
        links: rawGraph.links.filter((l) => visibleIds.has(l.source) && visibleIds.has(l.target)),
      };
    }
    const degree = new Map<string, number>();
    for (const link of graph.links)
      for (const id of [link.source, link.target]) degree.set(id, (degree.get(id) ?? 0) + 1);
    const hubs = new Set(
      [...graph.nodes]
        .sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0))
        .slice(0, HUB_LABELS)
        .map((node) => node.id),
    );
    const tooLarge = graph.nodes.length > MAX_BRAIN_SIMULATION_NODES;
    const seed = brainSeed(graph.nodes.map((node) => node.id));
    const settled = tooLarge ? seed : brainSettle(seed, graph.links);
    return { ...graph, merged, collapsed, degree, hubs, tooLarge, seed, settled, home: fit(settled) };
  }, [
    kind,
    layers,
    expanded,
    expandedServers,
    lifecycle,
    prompt,
    skills,
    peerSnapshot,
    peerState,
    sessionModel,
    services,
    needle,
    query,
    selected,
    pendingSelection,
    matchesSafeMetadata,
  ]);
  useEffect(() => {
    if (!pendingSelection || state !== 'populated') return;
    const found = model.nodes.find((node) => node.id === pendingSelection);
    if (found) {
      select(found.id);
      setSelectionNotice(undefined);
    } else {
      select(undefined);
      setSelectionNotice(t('help.brain.selectionMissing', 'The requested node is no longer present in this session.'));
    }
    setPendingSelection(undefined);
  }, [pendingSelection, state, model.nodes, t]);
  const diagnostics = isSession(kind)
    ? sessionSnapshot?.diagnostics
    : kind === 'backend'
      ? services.diagnostics
      : kind === 'all'
        ? [...services.diagnostics, ...model.merged]
        : undefined;

  const [frame, setFrame] = useState<{ model: typeof model; points: BrainPoint[] }>();
  const [reducedMotion, setReducedMotion] = useState(false);
  const enabled = simulation?.enabled === true;
  useEffect(() => {
    if (!enabled || state !== 'populated' || model.tooLarge || listMode) {
      setFrame(undefined);
      return;
    }
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    let points = model.seed;
    let scheduled = 0;
    let cancelled = false;
    const advance = () => {
      if (cancelled) return;
      points = brainPhysicsStep(points, model.links, 1000 / 60);
      setFrame({ model, points });
      if (points.some((p) => Math.abs(p.vx) + Math.abs(p.vy) > 0.02)) scheduled = requestAnimationFrame(advance);
    };
    const start = () => {
      cancelAnimationFrame(scheduled);
      setReducedMotion(media.matches);
      if (media.matches) {
        setFrame(undefined);
        return;
      }
      points = model.seed;
      scheduled = requestAnimationFrame(advance);
    };
    media.addEventListener('change', start);
    start();
    return () => {
      cancelled = true;
      cancelAnimationFrame(scheduled);
      media.removeEventListener('change', start);
    };
  }, [model, enabled, state, listMode]);
  const points = enabled && frame?.model === model ? frame.points : model.settled;
  const position = new Map(points.map((p) => [p.id, p]));

  const [view, setView] = useState<{ model: typeof model; box: ViewBox }>();
  const box = view?.model === model ? view.box : model.home;
  const svg = useRef<SVGSVGElement | null>(null);
  const pan = useRef<{ x: number; y: number; box: ViewBox }>(undefined);
  const zoomAt = (factor: number, cx = box.x + box.w / 2, cy = box.y + box.h / 2) => {
    const w = Math.min(model.home.w * 4, Math.max(model.home.w / 12, box.w * factor));
    const ratio = w / box.w;
    setView({ model, box: { x: cx - (cx - box.x) * ratio, y: cy - (cy - box.y) * ratio, w, h: box.h * ratio } });
  };
  const toWorld = (clientX: number, clientY: number) => {
    const matrix = svg.current?.getScreenCTM()?.inverse();
    if (!svg.current || !matrix) return { x: box.x + box.w / 2, y: box.y + box.h / 2 };
    const point = new DOMPoint(clientX, clientY).matrixTransform(matrix);
    return { x: point.x, y: point.y };
  };
  const hasGraph = state === 'populated' && model.nodes.length > 0;
  // React registers wheel listeners as passive, so a native one is needed to zoom instead of scrolling.
  // Plain scrolling stays with the page; Ctrl or Cmd with the wheel, and trackpad pinch, zoom the map.
  const wheel = useRef<(event: WheelEvent) => void>(() => {});
  wheel.current = (event) => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const at = toWorld(event.clientX, event.clientY);
    zoomAt(Math.exp(event.deltaY * 0.0015), at.x, at.y);
  };
  // A callback ref follows the element itself, so a remounted map never leaves a listener on a detached one.
  const attachSvg = useCallback((element: SVGSVGElement | null) => {
    svg.current = element;
    if (!element) return;
    const listener = (event: WheelEvent) => wheel.current(event);
    element.addEventListener('wheel', listener, { passive: false });
    return () => {
      element.removeEventListener('wheel', listener);
      svg.current = null;
    };
  }, []);
  const endPan = () => {
    pan.current = undefined;
  };
  const startPan = (event: ReactPointerEvent<SVGSVGElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    pan.current = { x: event.clientX, y: event.clientY, box };
  };
  const movePan = (event: ReactPointerEvent<SVGSVGElement>) => {
    const origin = pan.current;
    const rect = svg.current?.getBoundingClientRect();
    if (!origin || !rect?.width) return;
    const scale = Math.max(origin.box.w / rect.width, origin.box.h / rect.height);
    setView({
      model,
      box: {
        ...origin.box,
        x: origin.box.x - (event.clientX - origin.x) * scale,
        y: origin.box.y - (event.clientY - origin.y) * scale,
      },
    });
  };

  const selection = model.nodes.some((node) => node.id === selected) ? selected : undefined;
  const focus = hovered && position.has(hovered) ? hovered : selection;
  const neighbors = focus ? brainNeighborhood(focus, model.links) : undefined;
  const zoom = model.home.w / box.w;
  const fontSize = box.w * 0.017;
  const byId = new Map(model.nodes.map((node) => [node.id, node]));
  const current = selection ? byId.get(selection) : undefined;
  // Friendly ids such as browser.fill or lint resolve like brain.related does; any other text matches safe metadata.
  const matches = needle
    ? new Set([
        ...resolveBrainId(model, query.trim()).ids,
        ...model.nodes.filter((node) => matchesSafeMetadata(node, needle)).map((node) => node.id),
      ])
    : undefined;
  const listed = matches ? model.nodes.filter((node) => matches.has(node.id)) : model.nodes;
  const allNodesLabel = needle
    ? t('help.brain.allNodesFiltered', 'All nodes ({count} of {total})', {
        count: listed.length,
        total: model.nodes.length,
      })
    : t('help.brain.allNodes', 'All nodes ({count})', { count: listed.length });
  // On a phone the selection sits above the list, so a tapped row moves focus to its details and Back returns.
  const [revealed, reveal] = useState(0);
  const selectionHeading = useRef<HTMLHeadingElement>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (revealed) selectionHeading.current?.focus();
  }, [revealed]);
  const backToList = (id: string) => {
    const rows = listHeading.current?.parentElement?.querySelectorAll<HTMLElement>('[data-node]') ?? [];
    ([...rows].find((row) => row.dataset.node === id) ?? listHeading.current)?.focus();
  };
  const walk = useMemo(
    () => (kind === 'all' && selection ? brainRelated(model, selection, { depth: 2, limit: 20 }) : undefined),
    [kind, model, selection],
  );
  const relatedPlugins = (walk?.groupedByPlugin ?? [])
    .filter((group) => group.plugin !== selection && byId.has(group.plugin))
    .slice(0, 5);
  const LAYER_LABEL = new Map<string, string>(GRAPHS.map((graph) => [graph.id, graph.label]));
  const legend: readonly BrainNodeRole[] =
    kind === 'all'
      ? (Object.keys(TONE) as BrainNodeRole[]).filter((role) => model.nodes.some((node) => node.role === role))
      : kind === 'peers'
        ? ['peer', 'profile', 'peer-capability']
        : kind === 'backend'
          ? ['service', 'plugin']
          : kind === 'lifecycle'
            ? ['event', 'hook', 'plugin']
            : kind === 'prompt'
              ? ['section', 'plugin']
              : kind === 'skills'
                ? (Object.keys(TONE) as BrainNodeRole[]).filter((role) =>
                    model.nodes.some((node) => node.role === role),
                  )
                : ['slot', 'plugin'];
  const mcpDetailKey =
    current &&
    onReadMcpNodeDetail &&
    (current.id.startsWith('outbound-mcp-tool:') ||
      current.id.startsWith('mcp-tool:') ||
      current.id.startsWith('mcp-skill:'))
      ? `${current.id}\0${current.mcpRevision ?? 0}`
      : undefined;
  const [mcpDetailState, setMcpDetailState] = useState<{
    key: string;
    status: 'loading' | 'ready' | 'error';
    detail?: BrainMcpNodeDetail;
  }>();
  useEffect(() => {
    if (!mcpDetailKey || !current || !onReadMcpNodeDetail) {
      setMcpDetailState(undefined);
      return;
    }
    const controller = new AbortController();
    setMcpDetailState({ key: mcpDetailKey, status: 'loading' });
    onReadMcpNodeDetail({ nodeId: current.id, revision: current.mcpRevision ?? 0 }, controller.signal).then(
      (detail) => {
        if (!controller.signal.aborted) setMcpDetailState({ key: mcpDetailKey, status: 'ready', detail });
      },
      () => {
        if (!controller.signal.aborted) setMcpDetailState({ key: mcpDetailKey, status: 'error' });
      },
    );
    return () => {
      controller.abort();
    };
  }, [mcpDetailKey, current, onReadMcpNodeDetail]);
  const activeMcpDetail = mcpDetailState?.key === mcpDetailKey ? mcpDetailState : undefined;
  const skillsSnapshot = typeof skills === 'object' ? skills : undefined;
  const mcpDiagnostics = kind === 'skills' || kind === 'all' ? (skillsSnapshot?.mcpDiagnostics ?? []) : [];
  const mcpUnavailable = kind === 'skills' || kind === 'all' ? (skillsSnapshot?.mcpUnavailable ?? []) : [];
  const textRevision = kind === 'prompt' ? sessionSnapshot?.revision : undefined;
  const textSection = current?.role === 'section' ? current.id.slice('section:'.length) : undefined;
  // Everything shown belongs to this revision and section; the targets within it are the section and its contributions.
  const textScope = textRevision != null && textSection ? `${textRevision}\0${textSection}` : undefined;
  const sectionContributions = textScope
    ? (sessionSnapshot?.contributions ?? []).filter((entry) => entry.section === textSection)
    : [];
  const keyOf = (target: TextTarget) => `${textScope}\0${'contribution' in target ? target.contribution : ''}`;
  useEffect(
    () => () => {
      textRead.current?.abort();
      setPromptText(undefined);
    },
    [textScope],
  );
  const readPromptText = (target: TextTarget) => {
    if (!onReadPromptText || textRevision == null || !textScope) return;
    const key = keyOf(target);
    textRead.current?.abort();
    const controller = new AbortController();
    textRead.current = controller;
    setPromptText({ key, value: 'loading' });
    onReadPromptText({ revision: textRevision, ...target }, controller.signal).then(
      (text) => {
        if (!controller.signal.aborted) setPromptText({ key, value: { text } });
      },
      () => {
        if (!controller.signal.aborted) setPromptText({ key, value: 'error' });
      },
    );
  };
  const hidePromptText = () => {
    textRead.current?.abort();
    setPromptText(undefined);
  };
  const textControl = (target: TextTarget, textLabel: string, name: string) => {
    const shown = promptText?.key === keyOf(target) ? promptText.value : undefined;
    return (
      <>
        {shown === undefined || shown === 'error' ? (
          <Button
            size="xs"
            variant="outline"
            className="self-start"
            aria-label={t('help.brain.showTextFor', 'Show text: {name}', { name })}
            onClick={() => readPromptText(target)}
          >
            {t('help.brain.showText', 'Show text')}
          </Button>
        ) : (
          <Button
            size="xs"
            variant="outline"
            className="self-start"
            aria-label={t('help.brain.hideTextFor', 'Hide text: {name}', { name })}
            onClick={hidePromptText}
          >
            {t('help.brain.hideText', 'Hide text')}
          </Button>
        )}
        {shown === 'loading' ? (
          <p role="status" className="text-sm text-po-dim">
            {t('help.brain.readingText', 'Reading the text…')}
          </p>
        ) : shown === 'error' ? (
          <p role="alert" className="text-sm text-po-red">
            {t('help.brain.textReadFailed', 'The text could not be read. Refresh the map and try again.')}
          </p>
        ) : typeof shown === 'object' ? (
          <pre
            tabIndex={0}
            aria-label={textLabel}
            className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md border border-po-border bg-po-bg p-2 font-mono text-xs"
          >
            {shown.text}
          </pre>
        ) : null}
      </>
    );
  };
  const selfPeer = model.nodes.find(
    (node) => node.role === 'peer' && (node.self === true || node.detail === 'This session'),
  );
  const isSelfPeer = current?.role === 'peer' && (current.self === true || current.detail === 'This session');
  const connected = current
    ? model.links
        .filter((link) => link.source === current.id || link.target === current.id)
        .map((link) => ({ link, other: byId.get(link.source === current.id ? link.target : link.source)! }))
        .sort((a, b) => {
          const rank = (kinds: readonly string[]) =>
            kinds.includes('applied-in') ? 0 : kinds.includes('configured-for') ? 1 : 2;
          return rank(a.link.kinds) - rank(b.link.kinds) || a.other.label.localeCompare(b.other.label);
        })
    : [];
  const openPeer = current?.sessionId && !isSelfPeer ? peerSessionAction?.(current.sessionId) : undefined;
  const reporting = model.links.filter((link) => link.kinds.includes('reports-to'));
  const reportingList = reporting.length > 0 && (
    <ul aria-label={t('help.brain.reporting', 'Reporting relationships')} className="space-y-1 text-sm text-po-dim">
      {reporting.map((link) => (
        <li key={`${link.source}\0${link.target}`}>
          {t('help.brain.reportsTo', '{source} reports to {target}', {
            source: byId.get(link.source)!.label,
            target: byId.get(link.target)!.label,
          })}
        </li>
      ))}
    </ul>
  );
  // The All map groups connections by the layers that have them, so one list reads across layers.
  const connectedGroups = new Map<string, typeof connected>();
  for (const entry of connected) {
    const key =
      kind === 'all' ? (entry.link.layers ?? []).map((layer) => LAYER_LABEL.get(layer) ?? layer).join(' + ') : '';
    connectedGroups.set(key, [...(connectedGroups.get(key) ?? []), entry]);
  }
  const nodeList = (className: string) =>
    listed.length ? (
      <ul className={className}>
        {listed.map((node) => {
          const peerStatus = isOtherPeer(node) ? memberStatusLine(node.status, effectiveNow, t) : undefined;
          return (
            <li key={node.id} className={peerStatus ? 'max-w-full' : undefined}>
              <Button
                size="xs"
                variant={kind === 'peers' ? 'outline' : 'ghost'}
                aria-pressed={selection === node.id}
                aria-label={
                  peerStatus
                    ? listMode
                      ? t('help.brain.peerRoleWithStatus', '{name}, {role}, {status}', {
                          name: node.label,
                          role: ROLE_LABEL[node.role],
                          status: peerStatus,
                        })
                      : t('help.brain.peerWithStatus', '{name}, {status}', {
                          name: node.label,
                          status: peerStatus,
                        })
                    : undefined
                }
                aria-description={node.role === 'hook' ? node.detail : undefined}
                data-node={node.id}
                className={
                  kind === 'peers'
                    ? peerStatus
                      ? 'h-auto min-h-11 max-w-full flex-col items-start justify-center gap-0.5 py-1.5 text-left whitespace-normal break-words'
                      : 'min-h-11 whitespace-normal break-words'
                    : peerStatus
                      ? 'h-auto min-h-11 w-full max-w-full flex-col items-start justify-center gap-0.5 whitespace-normal break-all py-1.5 text-left font-mono'
                      : 'h-auto w-full justify-start whitespace-normal break-all py-1 text-left font-mono'
                }
                onClick={() => {
                  select(node.id);
                  if (listMode) reveal((count) => count + 1);
                }}
              >
                {peerStatus ? (
                  <>
                    <span className="flex max-w-full flex-wrap items-center gap-1.5">
                      <span>{node.label}</span>
                      {listMode && <span className="font-sans text-po-dim">{ROLE_LABEL[node.role]}</span>}
                    </span>
                    <span className="block w-full min-w-0 max-w-64 truncate font-sans text-sm text-po-dim">
                      {peerStatus}
                    </span>
                  </>
                ) : (
                  <>
                    {node.label}
                    {listMode && <span className="font-sans text-po-dim">{ROLE_LABEL[node.role]}</span>}
                  </>
                )}
              </Button>
            </li>
          );
        })}
      </ul>
    ) : (
      <p className="mt-2 flex flex-wrap items-center gap-2 text-sm text-po-dim">
        {t('help.brain.noMatch', 'No node matches.')}
        <Button size="xs" variant="ghost" onClick={() => setQuery('')}>
          {t('help.brain.clearSearch', 'Clear search')}
        </Button>
      </p>
    );
  const coverage = diagnostics?.length ? (
    <details className="rounded-lg border border-po-border p-3">
      <summary className="cursor-pointer text-sm text-po-dim">
        {t('help.brain.coverageNotes', 'Coverage notes ({count})', { count: diagnostics.length })}
      </summary>
      {diagnostics.map((diagnostic) => (
        <p key={diagnostic} className="mt-2 text-sm text-po-dim">
          {diagnostic}
        </p>
      ))}
    </details>
  ) : null;
  const SCOPE_LABEL = {
    session: t('help.brain.sessionSnapshot', 'Session snapshot'),
    workspace: t('help.brain.workspaceSnapshot', 'Workspace snapshot'),
    host: t('help.brain.hostSnapshot', 'Host snapshot'),
  };
  const scopeBadge = scope ? <Badge size="xs">{SCOPE_LABEL[scope]}</Badge> : null;
  const layerChoices = GRAPHS.flatMap((graph) =>
    graph.id === 'all' || graph.id === 'peers' ? [] : [{ ...graph, id: graph.id }],
  );
  const layersOn = layerChoices.filter((graph) => layers.includes(graph.id)).length;
  const overLimit = kind === 'all' && state === 'populated' && (model.collapsed || (expanded && model.tooLarge));
  const notices = [
    overLimit &&
      (model.collapsed
        ? t('help.brain.collapsed', 'Over {count} nodes, so each plugin holds the nodes only it owns.', {
            count: MAX_BRAIN_SIMULATION_NODES,
          })
        : t('help.brain.expandedAll', 'Showing every node.')),
    simulation &&
      !listMode &&
      hasGraph &&
      (model.tooLarge
        ? t('help.brain.layoutPaused', 'Layout is paused above {count} nodes.', { count: MAX_BRAIN_SIMULATION_NODES })
        : enabled &&
          reducedMotion &&
          t('help.brain.reducedMotion', 'Motion is paused for your reduced-motion preference.')),
  ].filter(Boolean);
  // Error and unavailable states offer Refresh as their own action, so the header does not repeat it.
  const refreshAction = onRefresh
    ? { label: t('help.brain.refresh', 'Refresh'), onAction: onRefresh, loading: refreshing }
    : undefined;
  // The map keeps its tab panel mounted across views; the phone list has no tab list to label it.
  const panel = (children: ReactNode) => (usePicker ? children : <TabsContent value={kind}>{children}</TabsContent>);
  return (
    <section className="break-words bg-po-bg p-4 font-sans text-base text-po-text">
      <Tabs value={kind} onValueChange={(value) => setKind(value as BrainGraphSelection)} activationMode="manual">
        <header className="mb-3 flex flex-col gap-3">
          {chrome === 'tab' ? (
            <h1 className="sr-only">{t('help.brain.title', 'Brain')}</h1>
          ) : (
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-2xl font-semibold text-po-hi">{t('help.brain.title', 'Brain')}</h1>
                {scopeBadge}
              </div>
              <p className="text-sm text-po-dim">
                {t('help.brain.description', 'What this scope can reach, and which plugins lean on it.')}
              </p>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {chrome === 'tab' && scopeBadge}
            {usePicker ? (
              <Select value={kind} onValueChange={(value) => setKind(value as BrainGraphSelection)}>
                <SelectTrigger aria-label={t('help.brain.graph', 'Graph')} className="min-w-32">
                  <SelectValue>{LAYER_LABEL.get(kind)}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {GRAPHS.map((graph) => (
                    <SelectItem key={graph.id} value={graph.id}>
                      {graph.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <TabsList aria-label={t('help.brain.graph', 'Graph')} className="h-auto flex-wrap">
                {GRAPHS.map((graph) => (
                  <TabsTrigger key={graph.id} value={graph.id} className={peers ? 'min-h-11 min-w-11' : undefined}>
                    {graph.label}
                  </TabsTrigger>
                ))}
              </TabsList>
            )}
            {kind === 'all' && (
              <Popover>
                <PopoverTrigger asChild>
                  <Button size="xs" variant="outline">
                    {layersOn === layerChoices.length
                      ? t('help.brain.layers', 'Layers')
                      : t('help.brain.layersOn', 'Layers ({count} of {total})', {
                          count: layersOn,
                          total: layerChoices.length,
                        })}
                  </Button>
                </PopoverTrigger>
                <PopoverContent aria-label={t('help.brain.layers', 'Layers')} className="w-56 gap-1 p-2">
                  {layerChoices.map((graph) => {
                    const on = layers.includes(graph.id);
                    return (
                      <label
                        key={graph.id}
                        className="flex cursor-pointer items-center gap-2 rounded px-1 py-1 text-sm hover:bg-po-deep has-[:disabled]:cursor-not-allowed"
                      >
                        <Checkbox
                          checked={on}
                          disabled={on && layersOn === 1}
                          onCheckedChange={(checked) =>
                            setLayers(
                              checked === true ? [...layers, graph.id] : layers.filter((entry) => entry !== graph.id),
                            )
                          }
                        />
                        {graph.label}
                      </label>
                    );
                  })}
                  {layersOn === 1 && (
                    <p className="px-1 pt-1 text-xs text-po-dim">
                      {t('help.brain.lastLayer', 'One layer always stays on.')}
                    </p>
                  )}
                </PopoverContent>
              </Popover>
            )}
            {kind === 'all' && peers && (
              <label htmlFor={includePeersId} className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                <Switch
                  id={includePeersId}
                  checked={layers.includes('peers')}
                  onCheckedChange={(checked) =>
                    setLayers((current) =>
                      checked ? [...current, 'peers'] : current.filter((layer) => layer !== 'peers'),
                    )
                  }
                />
                {t('help.brain.includePeers', 'Include peers')}
              </label>
            )}
            {scope === 'host' && (
              <div className="rounded-lg border border-po-border bg-po-bg px-3 py-2 text-xs text-po-dim">
                {t(
                  'help.brain.hostMcpScope',
                  'Host Brain shows installed structure. Live outbound MCP servers and Session MCP connections appear in Session Brain.',
                )}
              </div>
            )}
            {selectionNotice && (
              <div className="rounded-lg border border-po-border bg-po-bg px-3 py-2 text-xs text-po-dim" role="status">
                {selectionNotice}
              </div>
            )}
            {mcpDiagnostics.length > 0 && (
              <div className="rounded-lg border border-po-border bg-po-bg px-3 py-2 text-xs text-po-dim" role="status">
                {mcpDiagnostics.includes('CATALOG_UNAVAILABLE')
                  ? t('help.brain.mcpCatalogUnavailable', 'Outbound MCP catalog is unavailable in this session.')
                  : mcpDiagnostics.includes('REBUILDING')
                    ? t('help.brain.mcpRebuilding', 'Outbound MCP catalog is rebuilding for the current selection.')
                    : t('help.brain.mcpDiagnostic', 'Outbound MCP status: {codes}', {
                        codes: mcpDiagnostics.join(', '),
                      })}
              </div>
            )}
            {mcpUnavailable.length > 0 && (
              <div className="rounded-lg border border-po-border bg-po-bg px-3 py-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-po-dim">
                    {t('help.brain.mcpUnavailableCount', '{count} local capabilities have no Session MCP equivalent.', {
                      count: mcpUnavailable.length,
                    })}
                  </span>
                  <Button size="xs" variant="ghost" onClick={() => setShowUnavailableMcp((open) => !open)}>
                    {showUnavailableMcp
                      ? t('help.brain.hideUnavailable', 'Hide')
                      : t('help.brain.showUnavailable', 'Show details')}
                  </Button>
                </div>
                {showUnavailableMcp && (
                  <ul className="mt-2 flex flex-col gap-1 border-t border-po-border pt-2">
                    {mcpUnavailable.map((item) => (
                      <li key={`${item.kind}:${item.source}:${item.name}`} className="text-po-dim">
                        <span className="font-mono text-po-hi">{item.name}</span> ({item.kind}, {item.source}):{' '}
                        {item.reason}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            {hasGraph && (
              <Input
                type="search"
                aria-label={t('help.brain.search', 'Search the map')}
                placeholder={t('help.brain.searchHint', 'Search, such as browser.fill or lint')}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                className="min-w-48 flex-1 placeholder:text-po-dim"
              />
            )}
            {onRefresh && state !== 'error' && state !== 'unavailable' && (
              <Button
                size="xs"
                variant="outline"
                className="ml-auto aria-disabled:opacity-60"
                aria-disabled={refreshing || undefined}
                aria-busy={refreshing}
                onClick={() => {
                  if (!refreshing) onRefresh();
                }}
              >
                {t('help.brain.refresh', 'Refresh')}
              </Button>
            )}
          </div>
        </header>
        {peersInAll && peerState && peerState !== 'populated' && (
          <p role="status" className="mb-3 text-sm text-po-dim">
            {peerState === 'error'
              ? READ_FAILED.peers
              : peerState === 'loading'
                ? READING.peers
                : peerState === 'unavailable'
                  ? UNAVAILABLE.peers
                  : t('help.brain.noPeers', 'No other reachable peers')}
          </p>
        )}
        {(kind === 'peers' || peersInAll) && selfOnlyPeers && (
          <p role="status" className="mb-3 text-sm text-po-dim">
            {t('help.brain.selfOnlyPeers', 'No other reachable sessions yet.')}
          </p>
        )}
        {simulation?.error && (
          <p role="alert" className="mb-3 text-sm text-po-red">
            {simulation.error}
          </p>
        )}
        {notices.length > 0 && (
          <div className="mb-3 flex flex-wrap items-center gap-2 text-sm text-po-dim">
            <p role="status">{notices.join(' ')}</p>
            {overLimit && (
              <Button size="xs" variant="outline" onClick={() => setExpanded(!expanded)}>
                {model.collapsed
                  ? t('help.brain.showEveryNode', 'Show every node')
                  : t('help.brain.groupByPlugin', 'Group by plugin')}
              </Button>
            )}
          </div>
        )}
        {panel(
          <>
            {state === 'loading' ? (
              <LoadingState
                className="py-12"
                label={isSession(kind) ? READING[kind] : t('help.brain.reading', 'Reading the Brain snapshot…')}
              />
            ) : state === 'error' ? (
              <EmptyState
                tone="error"
                title={
                  isSession(kind)
                    ? READ_FAILED[kind]
                    : t('help.brain.readFailed', 'The Brain snapshot could not be read')
                }
                description={
                  scope === 'session' ? t('help.brain.sessionUnchanged', 'Your session is unchanged.') : undefined
                }
                {...(refreshAction ? { action: refreshAction } : {})}
                className="py-12"
              />
            ) : !hasGraph ? (
              <EmptyState
                icon={<ConnectorIcon />}
                title={
                  state === 'unavailable' && isSession(kind)
                    ? UNAVAILABLE[kind]
                    : kind === 'peers'
                      ? t('help.brain.noPeers', 'No other reachable peers')
                      : kind === 'lifecycle'
                        ? t('help.brain.noHooks', 'No lifecycle hooks')
                        : t('help.brain.nothingToMap', 'Nothing to map yet')
                }
                description={
                  state === 'unavailable' && kind === 'lifecycle'
                    ? t(
                        'help.brain.lifecycleUnavailableHint',
                        'The runtime cannot report hooks, or the session is applying changes. Refresh to check again.',
                      )
                    : state === 'unavailable' && kind === 'peers'
                      ? t(
                          'help.brain.peersUnavailableHint',
                          'This session’s runtime does not provide peer information. Other Brain views are still available.',
                        )
                      : state === 'unavailable'
                        ? t(
                            'help.brain.sessionReadUnavailableHint',
                            'This session cannot report it yet, or it is applying changes. Refresh to check again.',
                          )
                        : EMPTY_TEXT[kind]
                }
                {...(state === 'unavailable' && refreshAction ? { action: refreshAction } : {})}
                className="py-12"
              />
            ) : (
              <div
                className={
                  // The map takes the room; the panel wraps under it once both no longer fit side by side.
                  listMode ? 'flex flex-col gap-4' : 'flex flex-wrap gap-4'
                }
              >
                {listMode ? (
                  <div className="order-last rounded-lg border border-po-border bg-po-panel p-2">
                    <h2 ref={listHeading} tabIndex={-1} className="px-2 text-sm text-po-dim">
                      {allNodesLabel}
                    </h2>
                    {nodeList('mt-1')}
                  </div>
                ) : (
                  <div className="relative min-w-0 grow-[999] basis-[480px] overflow-hidden rounded-lg border border-po-border bg-po-panel">
                    {/* Pointer-only canvas. The panel beside it is the complete keyboard equivalent. */}
                    <svg
                      ref={attachSvg}
                      viewBox={`${box.x} ${box.y} ${box.w} ${box.h}`}
                      data-graph={kind}
                      className="block h-[min(70vh,640px)] data-[graph=peers]:h-56 w-full cursor-grab touch-none select-none active:cursor-grabbing max-sm:data-[graph=lifecycle]:h-80 max-sm:data-[graph=prompt]:h-80 max-sm:data-[graph=skills]:h-80"
                      aria-hidden="true"
                      onPointerDown={startPan}
                      onPointerMove={movePan}
                      onPointerUp={endPan}
                      onPointerCancel={endPan}
                    >
                      {reporting.length > 0 && (
                        <defs>
                          <marker
                            id={reportingArrowId}
                            viewBox="0 0 10 10"
                            refX="9"
                            refY="5"
                            markerWidth="8"
                            markerHeight="8"
                            orient="auto"
                            markerUnits="userSpaceOnUse"
                          >
                            <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--po-dim)" />
                          </marker>
                        </defs>
                      )}
                      {model.links.map((link) => {
                        const a = position.get(link.source);
                        const b = position.get(link.target);
                        if (!a || !b) return null;
                        const reports = link.kinds.includes('reports-to');
                        const distance = Math.hypot(b.x - a.x, b.y - a.y);
                        const inset =
                          reports && distance
                            ? Math.min(distance / 3, 5 + Math.sqrt(model.degree.get(b.id) ?? 0) * 1.6) / distance
                            : 0;
                        const lit = focus !== undefined && (link.source === focus || link.target === focus);
                        return (
                          <line
                            key={`${link.source}\0${link.target}`}
                            x1={a.x}
                            y1={a.y}
                            x2={b.x - (b.x - a.x) * inset}
                            y2={b.y - (b.y - a.y) * inset}
                            markerEnd={reports ? `url(#${reportingArrowId})` : undefined}
                            stroke={lit ? TONE[byId.get(focus)!.role] : 'var(--po-dim)'}
                            strokeDasharray={
                              link.kinds.includes('configured-for') ||
                              (link.kinds.length === 1 && link.kinds.includes('declares'))
                                ? '4 3'
                                : undefined
                            }
                            strokeOpacity={lit ? 0.9 : reports ? 0.8 : focus ? 0.06 : 0.22}
                            strokeWidth={lit ? 1.5 : 1}
                            vectorEffect="non-scaling-stroke"
                          />
                        );
                      })}
                      {model.nodes.map((node) => {
                        const p = position.get(node.id)!;
                        const radius = 3 + Math.sqrt(model.degree.get(node.id) ?? 0) * 1.6;
                        const near = neighbors?.has(node.id) ?? matches?.has(node.id) ?? true;
                        const label =
                          node.id === focus ||
                          (neighbors?.has(node.id) ?? false) ||
                          (matches?.has(node.id) ?? false) ||
                          model.hubs.has(node.id) ||
                          zoom >= 2;
                        return (
                          <g
                            key={node.id}
                            className="cursor-pointer"
                            opacity={near ? 1 : 0.15}
                            onPointerDown={(event) => event.stopPropagation()}
                            onPointerEnter={() => hover(node.id)}
                            onPointerLeave={() => hover(undefined)}
                            onClick={() => select(node.id)}
                          >
                            {node.id === selection && (
                              <circle
                                cx={p.x}
                                cy={p.y}
                                r={radius + 4}
                                fill="none"
                                stroke={TONE[node.role]}
                                strokeOpacity="0.5"
                                strokeWidth="2"
                                vectorEffect="non-scaling-stroke"
                              />
                            )}
                            <circle cx={p.x} cy={p.y} r={radius} fill={TONE[node.role]} />
                            {label && (
                              <text
                                x={p.x}
                                y={p.y + radius + fontSize * 1.1}
                                textAnchor="middle"
                                fontSize={fontSize}
                                className="fill-po-text"
                                paintOrder="stroke"
                                stroke="var(--po-panel)"
                                strokeWidth={fontSize * 0.25}
                              >
                                {node.label}
                              </text>
                            )}
                          </g>
                        );
                      })}
                    </svg>
                    {kind === 'peers' && (
                      <div className="space-y-2 p-3">
                        {reportingList}
                        {nodeList('flex flex-wrap gap-2')}
                      </div>
                    )}
                    <div
                      className={
                        kind === 'peers'
                          ? 'flex justify-end gap-1 p-2'
                          : 'absolute right-2 bottom-2 flex items-center gap-1'
                      }
                    >
                      {simulation && (
                        <label className="mr-1 flex cursor-pointer items-center gap-1.5 rounded-md border border-po-border bg-po-panel px-2 py-0.5 text-sm text-po-dim has-[:disabled]:cursor-not-allowed">
                          <Switch
                            checked={enabled}
                            aria-disabled={simulation.pending || undefined}
                            aria-busy={simulation.pending}
                            disabled={!enabled && model.tooLarge}
                            className="aria-disabled:opacity-60"
                            onCheckedChange={(next) => {
                              if (!simulation.pending) simulation.onChange(next);
                            }}
                          />
                          {t('help.brain.motion', 'Motion')}
                        </label>
                      )}
                      <Button
                        size="xs"
                        variant="outline"
                        aria-label={t('help.brain.zoomIn', 'Zoom in')}
                        onClick={() => zoomAt(1 / 1.4)}
                      >
                        +
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        aria-label={t('help.brain.zoomOut', 'Zoom out')}
                        onClick={() => zoomAt(1.4)}
                      >
                        −
                      </Button>
                      <Button size="xs" variant="outline" onClick={() => setView(undefined)}>
                        {t('help.brain.fit', 'Fit')}
                      </Button>
                    </div>
                    <p className="pointer-events-none absolute top-2 left-3 flex flex-wrap gap-x-3 text-xs text-po-dim">
                      {legend.map((role) => (
                        <span key={role} className="flex items-center gap-1">
                          <svg viewBox="0 0 8 8" className="size-2" aria-hidden="true">
                            <circle cx="4" cy="4" r="4" fill={TONE[role]} />
                          </svg>
                          {kind === 'skills' && role === 'namespace'
                            ? t('help.brain.codeModeNamespace', 'Code-mode namespace')
                            : ROLE_LABEL[role]}
                        </span>
                      ))}
                    </p>
                  </div>
                )}
                <aside
                  className={listMode ? 'flex min-w-0 flex-col gap-3' : 'flex min-w-0 grow basis-80 flex-col gap-3'}
                  aria-label={t('help.ui.selection', 'Selection')}
                >
                  {(kind !== 'peers' || listMode) && reportingList}
                  {current ? (
                    <div className="rounded-lg border border-po-border p-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-sm text-po-dim">{ROLE_LABEL[current.role]}</p>
                        {current.mcpDirection === 'outbound' && (
                          <Badge size="xs">{t('help.brain.mcpOutboundBadge', 'Servers Po uses (Outbound MCP)')}</Badge>
                        )}
                        {current.mcpDirection === 'inbound' && (
                          <Badge size="xs">
                            {t('help.brain.mcpInboundBadge', 'Capabilities Po shares (Inbound Session MCP)')}
                          </Badge>
                        )}
                        {/* po-assistant-terminology: ignore - stable i18n key ID */}
                        {current.role === 'peer' && isPeerTrustedAssistant(current) && (
                          <Badge size="xs">{t('help.brain.botBadge', 'Assistant')}</Badge>
                        )}
                      </div>
                      <h2
                        ref={selectionHeading}
                        tabIndex={-1}
                        className="break-all font-mono text-base font-semibold text-po-hi"
                      >
                        {current.label}
                      </h2>
                      <p className="mt-1 text-sm whitespace-pre-line">{current.detail}</p>
                      {(() => {
                        const currentPeerStatus = isOtherPeer(current)
                          ? memberStatusLine(current.status, effectiveNow, t)
                          : undefined;
                        return currentPeerStatus ? (
                          <p className="mt-1 text-sm text-po-dim [overflow-wrap:anywhere]">
                            {t('help.brain.memberStatus', 'Session status: {status}', { status: currentPeerStatus })}
                          </p>
                        ) : null;
                      })()}
                      {current.role === 'mcp-server' &&
                        (current.mcpDisabled ||
                          (current.mcpState !== undefined && current.mcpState !== 'connected')) && (
                          <div className="mt-2">
                            <Button
                              size="xs"
                              variant="outline"
                              onClick={() =>
                                setExpandedServers((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(current.label)) next.delete(current.label);
                                  else next.add(current.label);
                                  return next;
                                })
                              }
                            >
                              {expandedServers.has(current.label)
                                ? t('help.brain.collapseServerTools', 'Collapse tools')
                                : t('help.brain.expandServerTools', 'Show server tools')}
                            </Button>
                          </div>
                        )}
                      {activeMcpDetail && (
                        <div className="mt-3 rounded-md border border-po-border bg-po-bg p-2.5 text-xs">
                          {activeMcpDetail.status === 'loading' && (
                            <p className="text-po-dim">{t('help.brain.loadingNodeDetail', 'Loading node detail...')}</p>
                          )}
                          {activeMcpDetail.status === 'error' && (
                            <p className="text-po-dim">
                              {t(
                                'help.brain.nodeDetailUnavailable',
                                'Detail unavailable for this revision. Refresh the Brain graph.',
                              )}
                            </p>
                          )}
                          {activeMcpDetail.status === 'ready' && activeMcpDetail.detail && (
                            <div className="flex flex-col gap-2">
                              {activeMcpDetail.detail.kind === 'outbound-mcp-tool' && (
                                <>
                                  <div className="flex flex-wrap gap-1.5">
                                    <Badge size="xs">{activeMcpDetail.detail.source}</Badge>
                                    <Badge size="xs">{activeMcpDetail.detail.serverState}</Badge>
                                    <Badge size="xs">
                                      {activeMcpDetail.detail.inContext
                                        ? t('help.brain.inContext', 'In context')
                                        : t('help.brain.notInContext', 'Not in context')}
                                    </Badge>
                                  </div>
                                  <p className="font-mono text-po-hi">{activeMcpDetail.detail.piName}</p>
                                </>
                              )}
                              {activeMcpDetail.detail.kind === 'inbound-mcp-tool' && (
                                <>
                                  <div className="flex flex-wrap gap-1.5">
                                    <Badge size="xs">{activeMcpDetail.detail.source}</Badge>
                                    <Badge size="xs">
                                      {activeMcpDetail.detail.active
                                        ? t('help.brain.active', 'Active')
                                        : t('help.brain.inactive', 'Inactive')}
                                    </Badge>
                                  </div>
                                  <p className="text-po-dim">
                                    {t('help.brain.grantScopeNote', 'Client grants vary by connection.')}
                                  </p>
                                </>
                              )}
                              {activeMcpDetail.detail.kind === 'inbound-mcp-skill' && (
                                <>
                                  <div className="flex flex-wrap gap-1.5">
                                    <Badge size="xs">{activeMcpDetail.detail.source}</Badge>
                                    <Badge size="xs">
                                      {activeMcpDetail.detail.hasBody
                                        ? t('help.brain.hasBody', 'Body available to granted clients')
                                        : t('help.brain.noBody', 'Metadata only')}
                                    </Badge>
                                  </div>
                                  <p className="text-po-dim">
                                    {t('help.brain.grantScopeNote', 'Client grants vary by connection.')}
                                  </p>
                                  {activeMcpDetail.detail.guidedToolIds.length > 0 && (
                                    <div className="flex flex-col gap-1">
                                      <p className="text-po-dim">
                                        {t('help.brain.guidedTools', 'Guided tools (same owner)')}
                                      </p>
                                      <ul className="flex flex-col gap-0.5">
                                        {activeMcpDetail.detail.guidedToolIds.map((toolId) => (
                                          <li key={toolId}>
                                            <Button
                                              size="xs"
                                              variant="ghost"
                                              className="h-auto justify-start px-1 py-0.5 font-mono"
                                              onClick={() => select(toolId)}
                                            >
                                              {toolId}
                                            </Button>
                                          </li>
                                        ))}
                                      </ul>
                                    </div>
                                  )}
                                </>
                              )}
                              {'parameters' in activeMcpDetail.detail && (
                                <div className="flex flex-col gap-1">
                                  <p className="text-po-dim">
                                    {t('help.brain.parameters', 'Parameters ({count})', {
                                      count: activeMcpDetail.detail.parameters.length,
                                    })}
                                  </p>
                                  {activeMcpDetail.detail.parameters.length > 0 ? (
                                    <ul className="flex flex-col gap-0.5 font-mono">
                                      {activeMcpDetail.detail.parameters.map((param) => (
                                        <li key={param.name} className="flex items-center justify-between gap-2">
                                          <span className="truncate text-po-hi">
                                            {param.name}
                                            {param.required ? '*' : ''}
                                          </span>
                                          <span className="text-po-dim">{param.type}</span>
                                        </li>
                                      ))}
                                    </ul>
                                  ) : (
                                    <p className="text-po-dim">{t('help.brain.noParameters', 'No parameters.')}</p>
                                  )}
                                  {(activeMcpDetail.detail.omittedParameterCount > 0 ||
                                    activeMcpDetail.detail.parametersTruncated) && (
                                    <p className="text-po-dim">
                                      {t(
                                        'help.brain.parametersBounded',
                                        'Some parameters were omitted or truncated for safety.',
                                      )}
                                    </p>
                                  )}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                      {nodeActions && nodeActions.some((action) => action.matches(current)) && (
                        <div className="mt-2 flex flex-wrap gap-2">
                          {nodeActions
                            .filter((action) => action.matches(current))
                            .map((action) => (
                              <Button key={action.id} size="xs" variant="outline" onClick={() => action.run(current)}>
                                {action.label}
                              </Button>
                            ))}
                        </div>
                      )}
                      {current.role === 'peer' && current.sessionId && !isSelfPeer && (
                        <div className="mt-2 flex flex-col gap-2">
                          <div className="rounded-md border border-po-border bg-po-bg px-2.5 py-2 text-xs">
                            <p className="text-po-dim">{t('help.brain.contactId', 'Contact ID')}</p>
                            <p className="mt-0.5 break-all font-mono text-po-hi">{current.sessionId}</p>
                            <p className="mt-1 text-po-dim">
                              {t('help.brain.contactAuthorityNote', 'Discovery only. Messaging checks host authority.')}
                            </p>
                          </div>
                          <div>
                            {openPeer ? (
                              <Button className="min-h-11" onClick={openPeer}>
                                {t('help.brain.openPeer', 'Open session')}
                              </Button>
                            ) : (
                              <Badge>{t('help.brain.peerReadOnly', 'Read only')}</Badge>
                            )}
                          </div>
                        </div>
                      )}
                      {textScope && textSection && onReadPromptText && (
                        <div className="mt-3 flex flex-col gap-2">
                          {textControl(
                            { section: textSection },
                            t('help.brain.sectionText', 'Section text'),
                            current.label,
                          )}
                          {sectionContributions.length > 0 && (
                            <>
                              <h3 className="mt-1 text-sm text-po-dim">
                                {t('help.brain.contributions', 'Contributions ({count})', {
                                  count: sectionContributions.length,
                                })}
                              </h3>
                              <ul className="flex flex-col gap-2">
                                {sectionContributions.map((entry) => {
                                  const owner =
                                    entry.owner.name ?? (entry.owner.sources.join(', ') || entry.owner.kind);
                                  return (
                                    <li
                                      key={entry.id}
                                      className="flex flex-col gap-1 rounded-md border border-po-border p-2"
                                    >
                                      <p className="break-all text-sm">
                                        {t('help.brain.contributionLabel', '{owner}: ~{tokens} tokens, {operation}', {
                                          owner,
                                          tokens: entry.tokens,
                                          operation: entry.operation,
                                        })}
                                      </p>
                                      {entry.span ? (
                                        textControl(
                                          { contribution: entry.id },
                                          t('help.brain.contributionText', 'Contribution text'),
                                          owner,
                                        )
                                      ) : (
                                        <p className="text-xs text-po-dim">
                                          {t(
                                            'help.brain.contributionNoSpan',
                                            'A later rewrite replaced this text, so it cannot be shown on its own.',
                                          )}
                                        </p>
                                      )}
                                    </li>
                                  );
                                })}
                              </ul>
                            </>
                          )}
                          <p className="text-xs text-po-dim">
                            {t(
                              'help.brain.textPrivacy',
                              'Shows the exact text sent to the model, which may include private instructions. It is cleared when the selection changes.',
                            )}
                          </p>
                        </div>
                      )}
                      <h3 className="mt-3 text-sm text-po-dim">
                        {t('help.brain.connected', 'Connected ({count})', { count: connected.length })}
                      </h3>
                      <div className="mt-1 max-h-72 overflow-y-auto">
                        {[...connectedGroups].map(([group, entries]) => (
                          <div key={group}>
                            {group && (
                              <h4 className="mt-2 text-xs text-po-dim">
                                {t('help.brain.layerGroup', '{layers} ({count})', {
                                  layers: group,
                                  count: entries.length,
                                })}
                              </h4>
                            )}
                            <ul>
                              {entries.map(({ link, other }) => (
                                <li key={`${link.source}\0${link.target}`}>
                                  <Button
                                    size="xs"
                                    variant="ghost"
                                    className="h-auto w-full justify-start whitespace-normal break-all py-1 text-left"
                                    onClick={() => select(other.id)}
                                  >
                                    <span className="font-mono">{other.label}</span>
                                    {link.kinds.includes('applied-in') ? (
                                      <span className="flex flex-wrap items-center gap-1">
                                        <Badge>{brainLinkLabel(link)}</Badge>
                                        <span className="text-xs text-po-green">
                                          {t('help.brain.appliedLive', 'live')}
                                        </span>
                                      </span>
                                    ) : link.kinds.includes('configured-for') ? (
                                      <span className="flex flex-wrap items-center gap-1">
                                        <Badge>{brainLinkLabel(link)}</Badge>
                                        <span className="text-xs text-po-dim">
                                          {t('help.brain.configuredNotProven', 'not proven active')}
                                        </span>
                                      </span>
                                    ) : (
                                      <span className="text-po-dim">{brainLinkLabel(link)}</span>
                                    )}
                                  </Button>
                                </li>
                              ))}
                            </ul>
                          </div>
                        ))}
                      </div>
                      {relatedPlugins.length > 0 && (
                        <>
                          <h3 className="mt-3 text-sm text-po-dim">
                            {t('help.brain.relatedPlugins', 'Related plugins ({count})', {
                              count: relatedPlugins.length,
                            })}
                          </h3>
                          <ul className="mt-1">
                            {relatedPlugins.map((group) => (
                              <li key={group.plugin}>
                                <Button
                                  size="xs"
                                  variant="ghost"
                                  className="h-auto w-full justify-start whitespace-normal break-all py-1 text-left"
                                  onClick={() => select(group.plugin)}
                                >
                                  <span className="font-mono">{byId.get(group.plugin)!.label}</span>
                                  <span className="text-po-dim">
                                    {t('help.brain.viaNodes', 'via {count}', { count: group.nodes.length })}
                                  </span>
                                </Button>
                              </li>
                            ))}
                          </ul>
                        </>
                      )}
                      {walk && walk.clusters.length > 0 && (
                        <>
                          <h3 className="mt-3 text-sm text-po-dim">
                            {t('help.brain.clusters', 'Clusters ({count})', { count: walk.clusters.length })}
                          </h3>
                          <ul className="mt-1 flex flex-col gap-1 text-sm">
                            {walk.clusters.map((cluster) => (
                              <li key={cluster.id}>
                                <span className="text-po-dim">{CLUSTER_LABEL[cluster.basis]}: </span>
                                {cluster.plugins.map((plugin) => byId.get(plugin)?.label ?? plugin).join(', ')}
                              </li>
                            ))}
                          </ul>
                        </>
                      )}
                      {listMode && (
                        <Button size="xs" variant="ghost" className="mt-3" onClick={() => backToList(current.id)}>
                          {t('help.brain.backToList', 'Back to list')}
                        </Button>
                      )}
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2">
                      {selfPeer && (kind === 'all' || kind === 'peers') && (
                        <div className="rounded-lg border border-po-border p-3">
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="text-sm text-po-dim">{t('help.brain.thisSession', 'This session')}</p>
                            {/* po-assistant-terminology: ignore - stable i18n key ID */}
                            {isPeerTrustedAssistant(selfPeer) && (
                              <Badge size="xs">{t('help.brain.botBadge', 'Assistant')}</Badge>
                            )}
                          </div>
                          <p className="mt-0.5 break-all font-mono text-base font-semibold text-po-hi">
                            {selfPeer.label}
                          </p>
                          <p className="mt-1 text-sm text-po-dim">
                            {t('help.brain.sessionSummaryCounts', '{applied} applied · {peers} reachable peers', {
                              applied: model.links.filter(
                                (link) => link.target === selfPeer.id && link.kinds.includes('applied-in'),
                              ).length,
                              peers: model.nodes.filter((node) => node.role === 'peer' && node.id !== selfPeer.id)
                                .length,
                            })}
                          </p>
                          <Button
                            size="xs"
                            variant="outline"
                            className="mt-2 min-h-11"
                            onClick={() => select(selfPeer.id)}
                          >
                            {t('help.brain.inspectThisSession', 'Inspect this session')}
                          </Button>
                        </div>
                      )}
                      <p className="rounded-lg border border-dashed border-po-border p-3 text-sm text-po-dim">
                        {listMode
                          ? t('help.brain.pickNodeList', 'Pick a node to see what it connects to.')
                          : t(
                              'help.brain.pickNode',
                              'Pick a node to see what it connects to. Hold Ctrl or Cmd and scroll to zoom, drag to move around.',
                            )}
                      </p>
                    </div>
                  )}
                  {!listMode && kind !== 'peers' && (
                    <details className="rounded-lg border border-po-border p-3" open={needle ? true : undefined}>
                      <summary className="cursor-pointer text-sm text-po-dim">{allNodesLabel}</summary>
                      {nodeList('mt-2 max-h-72 overflow-y-auto')}
                    </details>
                  )}
                  {coverage}
                </aside>
              </div>
            )}
            {isSession(kind) && !hasGraph && coverage}
          </>,
        )}
      </Tabs>
    </section>
  );
}
