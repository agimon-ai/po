import type { Conversation } from '@agimon-ai/po-agent';
import { humanInputProjection, projectDurableEntries } from '@agimon-ai/po-agent/sessionFormat';
import type { Message } from '@earendil-works/pi-ai';

import type { AgentMessage } from '../types/server/directHarnessRuntime';

export const CONTEXT_ENTRY_IDS_SECTION = 'context-entry-ids';
export const CONTEXT_ENTRY_ID_EXCERPT_LIMIT = 64;

export interface ContextEntryIndexRow {
  readonly id: string;
  readonly text: string;
}

export interface ContextEntryIndexSource {
  readonly id: string;
  readonly message: Message;
  readonly kind?: string;
}

export interface MessageEntryProvenance {
  readonly id: string;
  readonly kind?: string;
}

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

function shortHash(value: string): string {
  let hash = FNV_OFFSET;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, FNV_PRIME);
  }
  return (hash >>> 0).toString(16).slice(-4).padStart(4, '0');
}

function roleTag(message: Message, kind?: string): string {
  if (kind === 'pi.compaction') return 's';
  switch (message.role) {
    case 'user':
      return 'u';
    case 'assistant':
      return 'a';
    case 'toolResult':
      return 'r';
    default:
      return 'c';
  }
}

function plural(count: number, noun: string): string {
  return count === 1 ? `[${noun}]` : `[${count} ${noun}s]`;
}

function formatExcerpt(raw: string): string {
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  const escaped = normalized.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  if (escaped.length <= CONTEXT_ENTRY_ID_EXCERPT_LIMIT) return `"${escaped}"`;
  return `"${escaped.slice(0, CONTEXT_ENTRY_ID_EXCERPT_LIMIT - 3).trimEnd()}..."`;
}

function describeMessage(message: Message): { tools: string[]; visibleText: string; media: string[] } {
  const tools: string[] = [];
  const textParts: string[] = [];
  const mediaCounts = new Map<string, number>();

  if (message.role === 'toolResult') {
    const toolName = typeof message.toolName === 'string' ? message.toolName : '';
    const callId = typeof message.toolCallId === 'string' ? message.toolCallId : '';
    if (toolName || callId) tools.push(callId ? `${toolName}(${callId})` : toolName);
  }

  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') {
    textParts.push(content);
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      const block = part as Record<string, unknown>;
      const type = block.type;
      // Never expose hidden thinking, signatures, or raw provider metadata.
      if (type === 'text' && typeof block.text === 'string') {
        textParts.push(block.text);
      } else if (type === 'toolCall') {
        const name = typeof block.name === 'string' ? block.name : '';
        const id = typeof block.id === 'string' ? block.id : '';
        if (name || id) tools.push(id ? `${name}(${id})` : name);
      } else if (type === 'image' || type === 'document' || type === 'audio' || type === 'video' || type === 'file') {
        mediaCounts.set(type, (mediaCounts.get(type) ?? 0) + 1);
      }
    }
  }

  const media = [...mediaCounts.entries()].map(([kind, count]) => plural(count, kind));
  return { tools, visibleText: textParts.join(' '), media };
}

/**
 * Render compact, deterministic, chronological index rows for visible selectable context entries.
 * Never emits thinking text, signatures, or raw provider metadata.
 */
export function buildContextEntryIndexRows(sources: readonly ContextEntryIndexSource[]): ContextEntryIndexRow[] {
  const seen = new Set<string>();
  const drafts: { id: string; body: string; signatureSource: string }[] = [];

  for (const source of sources) {
    if (!source.id || seen.has(source.id)) continue;
    seen.add(source.id);
    const tag = roleTag(source.message, source.kind);
    const { tools, visibleText, media } = describeMessage(source.message);
    const normalizedText = visibleText.replace(/\s+/g, ' ').trim();
    const excerpt = normalizedText ? formatExcerpt(normalizedText) : media.length ? media.join(' ') : '';
    const parts = [tag, ...tools, ...(excerpt ? [excerpt] : [])];
    const body = parts.join(' ');
    const signatureSource = `${tag}\0${tools.join(' ')}\0${normalizedText}\0${media.join(' ')}`;
    drafts.push({ id: source.id, body, signatureSource });
  }

  const bodyCounts = new Map<string, number>();
  for (const draft of drafts) {
    bodyCounts.set(draft.body, (bodyCounts.get(draft.body) ?? 0) + 1);
  }

  return drafts.map((draft) => {
    const disambiguate = (bodyCounts.get(draft.body) ?? 0) > 1;
    const text = disambiguate
      ? `${draft.id} ${draft.body} ~${shortHash(draft.signatureSource)}`
      : `${draft.id} ${draft.body}`;
    return { id: draft.id, text };
  });
}

/** Collect index rows for surviving non-system messages using object-reference provenance queues. */
export function collectContextEntryIndexRows(
  messages: readonly Message[],
  provenance: ReadonlyMap<Message, readonly MessageEntryProvenance[]>,
): ContextEntryIndexRow[] {
  const cursors = new Map<Message, number>();
  const sources: ContextEntryIndexSource[] = [];
  for (const message of messages) {
    if (message.role === 'system') continue;
    const queue = provenance.get(message);
    if (!queue) continue;
    const index = cursors.get(message) ?? 0;
    if (index >= queue.length) continue;
    cursors.set(message, index + 1);
    const entry = queue[index]!;
    sources.push({ id: entry.id, kind: entry.kind, message });
  }
  return buildContextEntryIndexRows(sources);
}

/** Build object-reference provenance queues from restoreCustomContextWithOrigins output. */
export function buildMessageProvenance(
  nativeMessages: readonly Message[],
  provenance: {
    origins: readonly (readonly number[])[];
    entryIds: readonly (string | undefined)[];
    entryKinds: readonly (string | undefined)[];
  },
): Map<Message, MessageEntryProvenance[]> {
  const map = new Map<Message, MessageEntryProvenance[]>();
  for (const [index, entryId] of provenance.entryIds.entries()) {
    if (!entryId) continue;
    const firstOrigin = provenance.origins[index]?.[0];
    if (firstOrigin === undefined) continue;
    const native = nativeMessages[firstOrigin];
    if (!native || native.role === 'system') continue;
    const queue = map.get(native) ?? [];
    queue.push({ id: entryId, kind: provenance.entryKinds[index] });
    map.set(native, queue);
  }
  return map;
}

/** Resolve the canonical projected entry ID for a durable record's model message index. */
export function resolveProjectedEntryId(
  rawKind: string,
  firstId: string | undefined,
  projectedIds: readonly (string | undefined)[],
  modelIndex: number,
): string | undefined {
  if (!firstId || modelIndex < 0) return undefined;
  return rawKind === 'pi.compaction' || rawKind === 'po.entry'
    ? modelIndex === 0
      ? firstId
      : undefined
    : projectedIds[modelIndex];
}

export const checkpointHead = (message: AgentMessage, tokensBefore: unknown): AgentMessage =>
  typeof tokensBefore === 'number' && message.role === 'custom' && typeof message.content === 'string'
    ? { role: 'compactionSummary', summary: message.content.trim(), tokensBefore, timestamp: message.timestamp }
    : message;

/** Restore custom context entries alongside their native message origins and durable projected entry IDs. */
export const restoreCustomContextWithOrigins = (
  messages: readonly Message[],
  view: Awaited<ReturnType<Conversation['context']>>,
): {
  messages: AgentMessage[];
  origins: number[][];
  entryIds: (string | undefined)[];
  entryKinds: (string | undefined)[];
} => {
  // Queue positions for repeated references; equal bodies from different entries stay distinct.
  type Contribution = { message: AgentMessage; indexes: number[]; entryId?: string; entryKind?: string };
  const positions = new Map<Message, Contribution[]>();
  for (const [index, raw] of view.entries.entries()) {
    const contributions = view.contributions[index] ?? [];
    const projected = projectDurableEntries([raw]);
    const entry = projected[0];
    const custom =
      entry?.type === 'message' &&
      entry.message.role === 'custom' &&
      humanInputProjection(raw.data) === undefined &&
      raw.model?.length === contributions.length &&
      contributions.every((message, i) => raw.model?.[i] === message)
        ? checkpointHead(entry.message, 'compactionTokensBefore' in entry ? entry.compactionTokensBefore : undefined)
        : undefined;
    // Legacy custom markers stand for the entire reset. Canonical summaries expose the native tail separately.
    const marker =
      custom?.role === 'custom'
        ? { message: custom, indexes: [] as number[], entryId: entry?.id, entryKind: raw.kind }
        : undefined;
    const projectedIds = projected.map((item) => item.id);
    let modelCursor = 0;
    for (const [position, native] of contributions.entries()) {
      const modelIndex = raw.model ? raw.model.indexOf(native, modelCursor) : -1;
      if (modelIndex >= 0) modelCursor = modelIndex + 1;
      const entryId = marker ? marker.entryId : resolveProjectedEntryId(raw.kind, entry?.id, projectedIds, modelIndex);
      const queue = positions.get(native) ?? [];
      queue.push(
        marker ?? {
          message: position === 0 && custom ? custom : native,
          indexes: [],
          entryId,
          entryKind: entryId ? raw.kind : undefined,
        },
      );
      positions.set(native, queue);
    }
  }
  const restored: AgentMessage[] = [];
  const origins: number[][] = [];
  const entryIds: (string | undefined)[] = [];
  const entryKinds: (string | undefined)[] = [];
  for (const [index, message] of messages.entries()) {
    if (message.role === 'system') continue;
    const contribution = positions.get(message)?.shift() ?? { message, indexes: [] as number[] };
    if (!contribution.indexes.length) {
      restored.push(contribution.message);
      origins.push(contribution.indexes);
      entryIds.push(contribution.entryId);
      entryKinds.push(contribution.entryKind);
    }
    contribution.indexes.push(index);
  }
  return { messages: restored, origins, entryIds, entryKinds };
};

/** Attach the entry index section into the final request tail for non-bridge providers. */
export function buildTailSections(
  tail: Readonly<Record<string, string>>,
  bridgeApi: boolean,
  entryIndexRows: readonly ContextEntryIndexRow[] | undefined,
): Record<string, string> {
  const sections: Record<string, string> = { ...tail };
  if (!bridgeApi && entryIndexRows?.length)
    sections[CONTEXT_ENTRY_IDS_SECTION] = formatContextEntryIndex(entryIndexRows);
  return sections;
}

/** Wrap index rows in the request-tail block sent to direct providers and bridges. */
export function formatContextEntryIndex(rows: readonly ContextEntryIndexRow[]): string {
  if (!rows.length) return '';
  return `<context-entry-ids>\n${rows.map((row) => row.text).join('\n')}\n</context-entry-ids>`;
}
