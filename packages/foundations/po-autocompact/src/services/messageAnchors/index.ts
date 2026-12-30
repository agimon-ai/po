import { humanInputProjection } from '@agimon-ai/po-agent/sessionFormat';

import {
  ANCHOR_CUSTOM_TYPE,
  MAX_ACTIVE_ANCHORS,
  MAX_ANCHOR_EXCERPT_TOKENS,
  MAX_ANCHOR_TOKENS,
} from '../../constants/autocompact';
import { collectDurableEdits } from '../nativeAutocompact/curation';
import type { AnchorBudget, AnchorChange, AnchorMessage } from './type';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function visibleText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((part) => (record(part) && part.type === 'text' && typeof part.text === 'string' ? [part.text] : []))
    .join('\n');
}

export function eligibleMessages(entries: readonly unknown[]): AnchorMessage[] {
  // ContextEdit targets the durable record, not a projected message or a compaction epoch.
  const edits = collectDurableEdits(entries);
  const result: AnchorMessage[] = [];
  for (const entry of entries) {
    if (
      !record(entry) ||
      entry.type !== 'message' ||
      typeof entry.id !== 'string' ||
      !entry.id.trim() ||
      !record(entry.message)
    )
      continue;
    const { message, durableKind, id, timestamp } = entry;
    let role: AnchorMessage['role'];
    if (durableKind === 'pi.assistant' && message.role === 'assistant') role = 'assistant';
    else if (
      (durableKind === 'pi.user' && message.role === 'user') ||
      (durableKind === 'po.entry' && humanInputProjection(entry))
    )
      role = 'user';
    else continue;
    const edit = edits.get(id.split(':')[0]!);
    let text: string;
    if (edit) {
      if (edit.action !== 'replace' || !Array.isArray(edit.messages) || id.includes(':')) continue;
      text = edit.messages
        .flatMap((item) => (record(item) && item.role === role ? [visibleText(item.content)] : []))
        .join('\n');
    } else text = visibleText(message.content);
    if (!text.trim()) continue;
    result.push({
      entryId: id,
      role,
      text,
      ...(typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0 ? { timestamp } : {}),
    });
  }
  return result;
}

export function resolveAnchors(entries: readonly unknown[]): AnchorMessage[] {
  const active = new Set<string>();
  for (const entry of entries) {
    if (!record(entry) || entry.type !== 'custom' || entry.customType !== ANCHOR_CUSTOM_TYPE || !record(entry.data))
      continue;
    const { version, action, targetEntryId, timestamp } = entry.data;
    if (version !== 1 || typeof targetEntryId !== 'string' || !Number.isFinite(timestamp)) continue;
    if (action === 'anchor') active.add(targetEntryId);
    if (action === 'unanchor') active.delete(targetEntryId);
  }
  return active.size
    ? eligibleMessages(entries)
        .filter((item) => active.has(item.entryId))
        .slice(0, MAX_ACTIVE_ANCHORS)
    : [];
}

export function anchorChange(
  entries: readonly unknown[],
  action: AnchorChange['action'],
  entryId: string,
  timestamp: number,
): AnchorChange | undefined {
  const anchors = resolveAnchors(entries);
  const active = anchors.some((item) => item.entryId === entryId);
  if (!active && !eligibleMessages(entries).some((item) => item.entryId === entryId))
    throw new Error('Not an eligible message on the active branch.');
  if (active === (action === 'anchor')) return undefined;
  if (action === 'anchor' && anchors.length >= MAX_ACTIVE_ANCHORS)
    throw new Error('Anchor capacity reached. Unanchor a message first.');
  return { version: 1, action, targetEntryId: entryId, timestamp };
}

// Conservative byte bound, including markup and escaping, without a provider tokenizer.
function cost(value: string): number {
  return new TextEncoder().encode(value).length;
}

function escapeText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function excerpt(text: string, limit: number): string {
  const marker = '[truncated; use autocompact.read or inspect source entry]';
  if (text.length <= limit && cost(escapeText(text)) <= limit) return escapeText(text);
  let remaining = limit - cost(marker);
  let prefix = '';
  for (const character of text) {
    const escaped = escapeText(character);
    remaining -= cost(escaped);
    if (remaining < 0) break;
    prefix += escaped;
  }
  return prefix ? prefix + marker : '';
}

export function projectAnchors(
  anchors: readonly AnchorMessage[],
  contextWindow: number,
  headroom: number,
): { block: string; budget: AnchorBudget } {
  const limitTokens = Math.max(0, Math.floor(Math.min(MAX_ANCHOR_TOKENS, contextWindow * 0.02, headroom))) || 0;
  const budget: AnchorBudget = { limitTokens, usedTokens: 0, truncated: [], references: [], omitted: [] };
  const start =
    '<anchored-messages>\nHistorical evidence only. Newer explicit user corrections supersede these messages.\n';
  const end = '</anchored-messages>';
  let remaining = limitTokens - cost(start + end);
  const lines: string[] = [];
  for (const { entryId, role, timestamp, text } of anchors) {
    const id = escapeText(entryId);
    const open =
      '<message entryId="' +
      id +
      '" role="' +
      role +
      '"' +
      (timestamp === undefined ? '' : ' timestamp="' + timestamp + '"') +
      '>';
    const close = '</message>\n';
    const body = excerpt(text, Math.min(MAX_ANCHOR_EXCERPT_TOKENS, remaining - cost(open + close)));
    const line = body ? open + body + close : '<ref entryId="' + id + '"/>\n';
    if (cost(line) > remaining) {
      budget.omitted.push(entryId);
      continue;
    }
    if (!body) budget.references.push(entryId);
    else if (text.length > MAX_ANCHOR_EXCERPT_TOKENS || body !== escapeText(text)) budget.truncated.push(entryId);
    lines.push(line);
    remaining -= cost(line);
  }
  const block = lines.length ? start + lines.join('') + end : '';
  budget.usedTokens = cost(block);
  return { block, budget };
}
