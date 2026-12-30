type Translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;

import {
  type CanvasBoardCommentAnchor as CanvasCommentAnchor,
  type CanvasBoardCommentMessage as CanvasCommentMessage,
  type CanvasBoardCommentStatus as CanvasCommentStatus,
  type CanvasBoardDocument as CanvasDocument,
  type CanvasBoardEdge as CanvasEdge,
  type CanvasBoardEdgeKind as CanvasEdgeKind,
  type CanvasBoardHandleSide as CanvasHandleSide,
  type CanvasBoardNode as CanvasNode,
  canvasNodeTitle,
  detachComments,
  sequenceChains,
} from '../../../../../types/canvasBoard';

/**
 * The relationship model both board views read: who connects to whom, which nodes travel together, and the ordered
 * sequence chains, all as plain data. The web board draws it on a canvas; the phone lists it in one column.
 *
 * DESIGN PATTERNS:
 * - Pure and DOM-free. Every function takes a document and answers new data; nothing here holds state.
 * - Edits answer a new document and leave every position, size, and unknown key as it was, so a phone edit never
 *   moves a card on someone else's canvas.
 *
 * AVOID:
 * - Importing src/schemas or src/services. Browser code reads the board through src/types/canvasBoard.ts only.
 */

/** Joins titles in a readable chain, such as `Home → Checkout → Payment`. */
export const RELATION_ARROW = ' → ';
const OUTGOING_ARROW = '→';
const INCOMING_ARROW = '←';
/** A summary lists at most this many titles before `+N more`. */
const SUMMARY_TITLES = 4;
const DEFAULT_KIND: CanvasEdgeKind = 'link';

/** A node preview as `po/infinite-canvas` answers it; structurally the Author preview union. */
export type CanvasNodePreview =
  | {
      kind: 'image' | 'video' | 'pdf';
      src: { scope: 'workspace' | 'artifacts' | 'temporary'; path: string };
      mimeType: string;
      timeSeconds?: number;
    }
  | { kind: 'text'; text: string; language?: string; truncated: boolean }
  | { kind: 'table'; sheet?: string; rows: string[][]; truncated: boolean }
  | { kind: 'slides'; titles: string[]; truncated: boolean }
  | { kind: 'html'; html: string; truncated: boolean }
  | { kind: 'custom'; type: string; data: unknown }
  | { kind: 'unavailable'; reason: string };

/** One edge seen from one of its ends. */
export interface CanvasRelation {
  edgeId: string;
  kind: CanvasEdgeKind;
  label?: string;
  /** The node at the other end. */
  nodeId: string;
  title: string;
}

export interface CanvasViewNode {
  id: string;
  type: string;
  title: string;
  node: CanvasNode;
  outgoing: CanvasRelation[];
  incoming: CanvasRelation[];
}

/** One connected component, its nodes in reading order. Unconnected nodes share one trailing `isolated` group. */
export interface CanvasViewGroup {
  id: string;
  nodeIds: string[];
  edgeCount: number;
  isolated: boolean;
  summary: string;
}

export interface CanvasSequenceStep {
  nodeId: string;
  title: string;
  /** The edge to the next step, absent on the last step. */
  edgeId?: string;
  label?: string;
}

/** One numbered chain of `sequence` edges. */
export interface CanvasViewSequence {
  number: number;
  steps: CanvasSequenceStep[];
  summary: string;
}

export interface CanvasView {
  title: string;
  /** Every node, keyed by id. */
  nodes: Record<string, CanvasViewNode>;
  /** Node ids in board order. */
  order: string[];
  groups: CanvasViewGroup[];
  sequences: CanvasViewSequence[];
}

const kindOf = (edge: Pick<CanvasEdge, 'kind'>): CanvasEdgeKind => edge.kind ?? DEFAULT_KIND;

/** Titles joined with arrows; long chains end with `+N more`. */
export function relationSummary(titles: readonly string[], t?: Translate): string {
  if (titles.length <= SUMMARY_TITLES) return titles.join(RELATION_ARROW);
  return (
    t?.('infiniteCanvas.ui.moreTitles', '{titles} +{count} more', {
      titles: titles.slice(0, SUMMARY_TITLES).join(RELATION_ARROW),
      count: titles.length - SUMMARY_TITLES,
    }) ?? `${titles.slice(0, SUMMARY_TITLES).join(RELATION_ARROW)} +${titles.length - SUMMARY_TITLES} more`
  );
}

/** Chip text: `→ label → Target` or `→ Target` going out, `← Source (label)` or `← Source` coming in. */
export function relationChip(relation: CanvasRelation, direction: 'outgoing' | 'incoming'): string {
  if (direction === 'outgoing')
    return relation.label
      ? `${OUTGOING_ARROW} ${relation.label} ${OUTGOING_ARROW} ${relation.title}`
      : `${OUTGOING_ARROW} ${relation.title}`;
  return relation.label
    ? `${INCOMING_ARROW} ${relation.title} (${relation.label})`
    : `${INCOMING_ARROW} ${relation.title}`;
}

/** One relationship in words for screen readers: `Leads to Payment, labelled Paid` or `Comes from Home`. */
export function relationSpoken(relation: CanvasRelation, direction: 'outgoing' | 'incoming', t?: Translate): string {
  const verb =
    direction === 'outgoing'
      ? (t?.('infiniteCanvas.ui.leadsTo', 'Leads to') ?? 'Leads to')
      : (t?.('infiniteCanvas.ui.comesFrom', 'Comes from') ?? 'Comes from');
  return relation.label
    ? (t?.('infiniteCanvas.ui.spokenLabelled', '{direction} {title}, labelled {label}', {
        direction: verb,
        title: relation.title,
        label: relation.label,
      }) ?? `${verb} ${relation.title}, labelled ${relation.label}`)
    : `${verb} ${relation.title}`;
}

const spoken = (relation: CanvasRelation, t?: Translate): string =>
  relation.label
    ? (t?.('infiniteCanvas.ui.relationLabelled', '{title}, labelled {label}', {
        title: relation.title,
        label: relation.label,
      }) ?? `${relation.title}, labelled ${relation.label}`)
    : relation.title;

/** A sentence screen readers announce for a node: its title, type, and every relationship in words. */
export function relationAnnouncement(node: CanvasViewNode, t?: Translate): string {
  const parts = [`${node.title}, ${node.type}`];
  if (node.outgoing.length)
    parts.push(
      t?.('infiniteCanvas.ui.outgoingRelations', 'leads to {relations}', {
        relations: node.outgoing.map((r) => spoken(r, t)).join('; '),
      }) ?? `leads to ${node.outgoing.map((r) => spoken(r)).join('; ')}`,
    );
  if (node.incoming.length)
    parts.push(
      t?.('infiniteCanvas.ui.incomingRelations', 'comes from {relations}', {
        relations: node.incoming.map((r) => spoken(r, t)).join('; '),
      }) ?? `comes from ${node.incoming.map((r) => spoken(r)).join('; ')}`,
    );
  if (!node.outgoing.length && !node.incoming.length)
    parts.push(t?.('infiniteCanvas.ui.notConnected', 'not connected') ?? 'not connected');
  return `${parts.join('. ')}.`;
}

/** Reading order inside one group: sources first, following edges, board order breaking ties and cycles. */
function readingOrder(ids: readonly string[], edges: readonly CanvasEdge[], rank: Map<string, number>): string[] {
  const members = new Set(ids);
  const inside = edges.filter((edge) => members.has(edge.source) && members.has(edge.target));
  const pending = new Map(ids.map((id) => [id, 0]));
  for (const edge of inside)
    if (edge.source !== edge.target) pending.set(edge.target, (pending.get(edge.target) ?? 0) + 1);
  const byRank = (a: string, b: string) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0);
  const placed = new Set<string>();
  const order: string[] = [];
  while (order.length < ids.length) {
    const ready = ids.filter((id) => !placed.has(id) && pending.get(id) === 0).sort(byRank);
    // A cycle leaves nothing ready; enter it at its earliest board node.
    const next = ready[0] ?? ids.filter((id) => !placed.has(id)).sort(byRank)[0];
    if (next === undefined) break;
    placed.add(next);
    order.push(next);
    for (const edge of inside)
      if (edge.source === next && edge.target !== next) pending.set(edge.target, (pending.get(edge.target) ?? 1) - 1);
  }
  return order;
}

function components(order: readonly string[], edges: readonly CanvasEdge[]): string[][] {
  const parent = new Map(order.map((id) => [id, id]));
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root) ?? root;
    parent.set(id, root);
    return root;
  };
  for (const edge of edges) {
    if (!parent.has(edge.source) || !parent.has(edge.target)) continue;
    const [a, b] = [find(edge.source), find(edge.target)];
    if (a !== b) parent.set(b, a);
  }
  const groups = new Map<string, string[]>();
  for (const id of order) {
    const root = find(id);
    groups.set(root, [...(groups.get(root) ?? []), id]);
  }
  return [...groups.values()];
}

/** Build the relationship view of a board. */
export function buildCanvasView(document: CanvasDocument, t?: Translate): CanvasView {
  const order = document.nodes.map((node) => node.id);
  const rank = new Map(order.map((id, index) => [id, index]));
  const nodes: Record<string, CanvasViewNode> = {};
  for (const node of document.nodes)
    nodes[node.id] = { id: node.id, type: node.type, title: canvasNodeTitle(node), node, outgoing: [], incoming: [] };
  const edges = document.edges.filter((edge) => nodes[edge.source] && nodes[edge.target]);
  for (const edge of edges) {
    const source = nodes[edge.source];
    const target = nodes[edge.target];
    if (!source || !target) continue;
    const shared = { edgeId: edge.id, kind: kindOf(edge), ...(edge.label ? { label: edge.label } : {}) };
    source.outgoing.push({ ...shared, nodeId: target.id, title: target.title });
    target.incoming.push({ ...shared, nodeId: source.id, title: source.title });
  }
  const titleOf = (id: string) => nodes[id]?.title ?? id;

  const connected: CanvasViewGroup[] = [];
  const loose: string[] = [];
  for (const ids of components(order, edges)) {
    const edgeCount = edges.filter((edge) => ids.includes(edge.source)).length;
    if (ids.length === 1 && edgeCount === 0) {
      loose.push(...ids);
      continue;
    }
    const ordered = readingOrder(ids, edges, rank);
    connected.push({
      id: `group-${connected.length + 1}`,
      nodeIds: ordered,
      edgeCount,
      isolated: false,
      summary: relationSummary(ordered.map(titleOf), t),
    });
  }
  const groups = loose.length
    ? [
        ...connected,
        {
          id: 'group-isolated',
          nodeIds: loose,
          edgeCount: 0,
          isolated: true,
          summary: t?.('infiniteCanvas.ui.notConnectedYet', 'Not connected yet') ?? 'Not connected yet',
        },
      ]
    : connected;

  const sequences = sequenceChains(edges).map((chain, index) => {
    const steps = chain.map((nodeId, step): CanvasSequenceStep => {
      const next = chain[step + 1];
      const edge =
        next === undefined
          ? undefined
          : edges.find((entry) => kindOf(entry) === 'sequence' && entry.source === nodeId && entry.target === next);
      return {
        nodeId,
        title: titleOf(nodeId),
        ...(edge ? { edgeId: edge.id } : {}),
        ...(edge?.label ? { label: edge.label } : {}),
      };
    });
    return { number: index + 1, steps, summary: relationSummary(chain.map(titleOf), t) };
  });

  return {
    title: document.title?.trim() || (t?.('infiniteCanvas.ui.untitledBoard', 'Untitled board') ?? 'Untitled board'),
    nodes,
    order,
    groups,
    sequences,
  };
}

/** `2.5` reads as `0:02.5`, `65` as `1:05`. */
export function formatTimecode(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds - minutes * 60;
  const whole = Math.floor(rest);
  const tenths = Math.round((rest - whole) * 10);
  const base = `${minutes}:${String(whole).padStart(2, '0')}`;
  return tenths > 0 && tenths < 10 ? `${base}.${tenths}` : base;
}
/** What a row or card can show without the full renderer: an image source, a short excerpt, or a reason. */
export interface CanvasPreviewSummary {
  media?: {
    scope: 'workspace' | 'artifacts' | 'temporary';
    path: string;
    kind: 'image' | 'video' | 'pdf';
    timeSeconds?: number;
  };
  excerpt?: string;
  unavailable?: string;
}

const EXCERPT_LENGTH = 160;
const clip = (text: string): string => {
  const flat = text.replace(/\s+/gu, ' ').trim();
  return flat.length > EXCERPT_LENGTH ? `${flat.slice(0, EXCERPT_LENGTH - 1)}…` : flat;
};

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

/** An excerpt without the card title repeated at its start; empty when nothing else is left. */
function withoutTitle(excerpt: string, title: string): string {
  const lead = new RegExp(`^${escapeRegExp(title.trim())}(?:[\\s.:,;!?-]+|$)`, 'iu');
  return title.trim() ? excerpt.replace(lead, '').trim() : excerpt;
}

const excerptOf = (text: string, title: string): CanvasPreviewSummary => {
  const excerpt = withoutTitle(clip(text), title);
  return excerpt ? { excerpt } : {};
};

/** Reduce a preview, or the node itself when no preview arrived, to a thumbnail and excerpt. */
export function previewSummary(node: CanvasNode, preview?: CanvasNodePreview): CanvasPreviewSummary {
  const title = canvasNodeTitle(node);
  if (preview === undefined) return node.text ? excerptOf(node.text, title) : {};
  switch (preview.kind) {
    case 'image':
    case 'video':
    case 'pdf':
      return {
        media: {
          ...preview.src,
          kind: preview.kind,
          ...(preview.timeSeconds === undefined ? {} : { timeSeconds: preview.timeSeconds }),
        },
      };
    case 'text':
      return excerptOf(preview.text.replace(/^\s{0,3}#{1,6}\s+/gmu, ''), title);
    case 'table':
      return excerptOf(
        preview.rows
          .slice(0, 3)
          .map((row) => row.join(', '))
          .join('; '),
        title,
      );
    case 'slides':
      return excerptOf(preview.titles.join(', '), title);
    case 'html':
      return excerptOf(preview.html.replace(/<[^>]*>/gu, ' '), title);
    case 'custom':
      return { excerpt: preview.type };
    case 'unavailable':
      return { unavailable: preview.reason };
  }
}

/** Set or clear a node's label. Position, size, and every other key stay as they were. */
export function relabelNode(document: CanvasDocument, nodeId: string, label: string): CanvasDocument {
  const trimmed = label.trim();
  return {
    ...document,
    nodes: document.nodes.map((node) => {
      if (node.id !== nodeId) return node;
      const { label: _previous, ...rest } = node;
      return trimmed ? { ...rest, label: trimmed } : rest;
    }),
  };
}

/** Add one directed edge with a fresh `edge-N` id, the spelling the server namespace uses. */
export function connectNodes(
  document: CanvasDocument,
  edge: {
    source: string;
    target: string;
    label?: string;
    kind?: CanvasEdgeKind;
    sourceHandle?: CanvasHandleSide;
    targetHandle?: CanvasHandleSide;
  },
): CanvasDocument {
  const taken = new Set(document.edges.map((entry) => entry.id));
  let index = 1;
  while (taken.has(`edge-${index}`)) index += 1;
  const label = edge.label?.trim();
  return {
    ...document,
    edges: [
      ...document.edges,
      {
        id: `edge-${index}`,
        source: edge.source,
        target: edge.target,
        ...(label ? { label } : {}),
        ...(edge.kind && edge.kind !== DEFAULT_KIND ? { kind: edge.kind } : {}),
        ...(edge.sourceHandle ? { sourceHandle: edge.sourceHandle } : {}),
        ...(edge.targetHandle ? { targetHandle: edge.targetHandle } : {}),
      },
    ],
  };
}

/**
 * Change a connector's label and kind in place. Its id, sides, and comment threads stay.
 * A missing field keeps its value; an empty label clears it.
 */
export function updateEdge(
  document: CanvasDocument,
  edgeId: string,
  change: { label?: string; kind?: CanvasEdgeKind },
): CanvasDocument {
  return {
    ...document,
    edges: document.edges.map((edge) => {
      if (edge.id !== edgeId) return edge;
      const { label: previous, kind: _kind, ...rest } = edge;
      const label = change.label === undefined ? previous : change.label.trim();
      const kind = change.kind ?? edge.kind;
      return { ...rest, ...(label ? { label } : {}), ...(kind && kind !== DEFAULT_KIND ? { kind } : {}) };
    }),
  };
}

const nodeTitleById = (document: CanvasDocument, id: string): string => {
  const node = document.nodes.find((candidate) => candidate.id === id);
  return node ? canvasNodeTitle(node) : id;
};

/** What a connector is called: its label, else `Home to Checkout`. */
function edgeTitle(document: CanvasDocument, edgeId: string, t?: Translate): string {
  const edge = document.edges.find((candidate) => candidate.id === edgeId);
  if (!edge) return edgeId;
  return (
    edge.label?.trim() ||
    t?.('infiniteCanvas.ui.edgeFromTo', '{source} to {target}', {
      source: nodeTitleById(document, edge.source),
      target: nodeTitleById(document, edge.target),
    }) ||
    `${nodeTitleById(document, edge.source)} to ${nodeTitleById(document, edge.target)}`
  );
}

export type ThreadFilter = 'active' | 'waiting' | 'resolved' | 'all';

/** The thread lists' filters, in the order both boards show them. */
export const THREAD_FILTERS: readonly {
  id: ThreadFilter;
  label: (t: Translate) => string;
  keep: (status: CanvasCommentStatus) => boolean;
}[] = [
  {
    id: 'active',
    label: (t) => t('infiniteCanvas.ui.filter.active', 'Active'),
    keep: (status) => status !== 'resolved',
  },
  {
    id: 'waiting',
    label: (t) => t('infiniteCanvas.ui.filter.waiting', 'Waiting'),
    keep: (status) => status === 'asked',
  },
  {
    id: 'resolved',
    label: (t) => t('infiniteCanvas.ui.resolved', 'Resolved'),
    keep: (status) => status === 'resolved',
  },
  { id: 'all', label: (t) => t('infiniteCanvas.ui.filter.all', 'All'), keep: () => true },
];

/** A message the person adds to a thread, stamped now. */
export const personSays = (body: string): CanvasCommentMessage => ({
  author: 'person',
  body,
  createdAt: new Date().toISOString(),
});

/**
 * What a card says about its live threads, most pressing first: Po answered, then the person's open ones, then Po at
 * work. Nothing once every thread is resolved.
 */
export function threadChip(
  statuses: readonly CanvasCommentStatus[],
  t?: Translate,
): { label: string; tone: 'green' | 'magenta' } | undefined {
  if (statuses.includes('replied'))
    return { label: t?.('infiniteCanvas.ui.poReplied', 'Po replied') ?? 'Po replied', tone: 'green' };
  const open = statuses.filter((status) => status === 'open').length;
  if (open > 0)
    return {
      label:
        t?.(
          open === 1 ? 'infiniteCanvas.ui.oneComment' : 'infiniteCanvas.ui.manyComments',
          open === 1 ? '{count} comment' : '{count} comments',
          { count: open },
        ) ?? `${open} ${open === 1 ? 'comment' : 'comments'}`,
      tone: 'magenta',
    };
  if (statuses.includes('asked'))
    return { label: t?.('infiniteCanvas.ui.waitingOnPo', 'Waiting on Po') ?? 'Waiting on Po', tone: 'green' };
  return undefined;
}

/** A thread's heading: `On Plan` for a card or connector, `Was on Plan` once that card is gone, else `Board note`. */
export function commentTitle(document: CanvasDocument, anchor: CanvasCommentAnchor, t?: Translate): string {
  if (anchor.kind === 'node')
    return (
      t?.('infiniteCanvas.ui.onTarget', 'On {target}', { target: nodeTitleById(document, anchor.nodeId) }) ??
      `On ${nodeTitleById(document, anchor.nodeId)}`
    );
  if (anchor.kind === 'edge')
    return (
      t?.('infiniteCanvas.ui.onTarget', 'On {target}', { target: edgeTitle(document, anchor.edgeId, t) }) ??
      `On ${edgeTitle(document, anchor.edgeId, t)}`
    );
  return anchor.detachedFrom
    ? (t?.('infiniteCanvas.ui.wasOnTarget', 'Was on {target}', { target: anchor.detachedFrom }) ??
        `Was on ${anchor.detachedFrom}`)
    : (t?.('infiniteCanvas.ui.boardNote', 'Board note') ?? 'Board note');
}

/** The prompt Ask Po sends: which board and thread, where it hangs, what it says, and how to answer. */
export function threadPrompt(document: CanvasDocument, threadId: string, path: string): string | undefined {
  const thread = document.comments?.find((comment) => comment.id === threadId);
  if (!thread) return undefined;
  const anchor = thread.anchor;
  const where =
    anchor.kind === 'node'
      ? `the card "${nodeTitleById(document, anchor.nodeId)}" (node ${anchor.nodeId})`
      : anchor.kind === 'edge'
        ? `the connector "${edgeTitle(document, anchor.edgeId)}" (edge ${anchor.edgeId})`
        : `the board point (${Math.round(anchor.x)}, ${Math.round(anchor.y)})${
            anchor.detachedFrom ? `, where "${anchor.detachedFrom}" was before it was removed` : ''
          }`;
  return [
    `Comment thread ${thread.id} on the board ${path}, on ${where}:`,
    '',
    ...thread.messages.map((message) => `${message.author === 'po' ? 'Po' : 'Person'}: ${message.body}`),
    '',
    `Do what the thread asks on the board, then answer in the thread with canvas.reply({ path: ${JSON.stringify(
      path,
    )}, threadId: ${JSON.stringify(thread.id)}, body }).`,
  ].join('\n');
}

/** Remove one edge by id; its comment threads move to a board point. */
export function removeEdge(document: CanvasDocument, edgeId: string): CanvasDocument {
  const detached = detachComments(document, [], [edgeId]);
  return { ...detached, edges: detached.edges.filter((edge) => edge.id !== edgeId) };
}

/** Nodes a node could connect to next: every other node, in board order. */
export function connectTargets(view: CanvasView, nodeId: string): CanvasViewNode[] {
  return view.order.filter((id) => id !== nodeId).flatMap((id) => (view.nodes[id] ? [view.nodes[id]] : []));
}

/** Distinct messages for temporary file failures so missing host capability, denied reads, and offline never read as trimmed. */
export function canvasTemporaryFailureReason(status: number | undefined, t?: Translate): string {
  if (status === 404)
    return (
      t?.('infiniteCanvas.ui.tempMissing', 'Temporary file is no longer available.') ??
      'Temporary file is no longer available.'
    );
  if (status === 403)
    return t?.('infiniteCanvas.ui.tempForbidden', 'Temporary file cannot be read.') ?? 'Temporary file cannot be read.';
  if (status === 503)
    return (
      t?.('infiniteCanvas.ui.tempUnavailable', 'Temporary files are not available on this host.') ??
      'Temporary files are not available on this host.'
    );
  if (status === undefined || status === 0 || status === 408 || status === 429)
    return (
      t?.('infiniteCanvas.ui.hostOffline', 'Host is offline. Retry when reconnected.') ??
      'Host is offline. Retry when reconnected.'
    );
  return t?.('infiniteCanvas.ui.failureOther', 'Something went wrong.') ?? 'Something went wrong.';
}

/**
 * Calm words for a failed board call, chosen by HTTP status, so raw server or
 * network text never reaches a banner. No status, 0, 408 and 429 read as a
 * session that could not be reached right now.
 */
export function canvasFailureReason(status: number | undefined, t: Translate): string {
  if (status === 403) return t('infiniteCanvas.ui.failureForbidden', 'This board is read-only here.');
  if (status === 404) return t('infiniteCanvas.ui.failureMissing', 'The file is no longer there.');
  if (status === 413) return t('infiniteCanvas.ui.failureTooLarge', 'The board is too large to save.');
  if (status === 400 || status === 422)
    return t('infiniteCanvas.ui.failureInvalid', 'Something on the board could not be saved as it is.');
  if (status !== undefined && status >= 500)
    return t('infiniteCanvas.ui.failureServer', 'The session had a problem. Try again in a moment.');
  if (status === undefined || status === 0 || status === 408 || status === 429)
    return t('infiniteCanvas.ui.failureNetwork', 'Po could not reach the session. Try again in a moment.');
  return t('infiniteCanvas.ui.failureOther', 'Something went wrong.');
}
