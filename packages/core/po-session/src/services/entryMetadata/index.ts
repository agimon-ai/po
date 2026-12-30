import {
  activeModeTags,
  ENTRY_METADATA_LIMITS,
  type EntryMetadata,
  type EntryMetadataScalar,
  HISTORY_TAGS,
  normalizeEntryMetadata,
  toEntryTag,
} from '@agimon-ai/po-agent';

import type { SubagentEntryMetadataInput } from './type';

const MAX_ATTR = ENTRY_METADATA_LIMITS.maxAttrStringLength;
const SOURCE_PATTERN = /^[a-z0-9][a-z0-9._:/-]{0,63}$/;

/** Drop NUL and lone surrogates so the value passes metadata validation. */
function wellFormed(value: string): string {
  return value.replace(/\0|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu, '');
}

function clip(value: string): string {
  const cleaned = wellFormed(value);
  return cleaned.length <= MAX_ATTR ? cleaned : wellFormed(cleaned.slice(0, MAX_ATTR - 3)) + '...';
}

/**
 * Bounded metadata for a subagent delivery. The primary copy of a run carries `subagent:result`; other copies carry
 * `subagent:journal` or `subagent:wake`; intercom messages carry `subagent:intercom` and `intercom:<kind>`. Mode and
 * Plan tags record where the work was launched. Never throws on odd values: they are sanitized or dropped.
 */
export function buildSubagentEntryMetadata(input: SubagentEntryMetadataInput): EntryMetadata {
  const tags: string[] = [HISTORY_TAGS.subagent];
  const add = (tag: string | undefined) => {
    if (tag !== undefined && !tags.includes(tag)) tags.push(tag);
  };
  /** `prefix:value` only when a value exists, never a bare prefix. */
  const addValue = (prefix: string, value: string | number | undefined) => {
    if (value !== undefined && String(value).length > 0) add(toEntryTag(prefix, value));
  };
  if (input.deliveryKind === 'intercom') {
    add(HISTORY_TAGS.subagentIntercom);
    addValue('intercom', input.intercomKind);
  } else {
    add(input.primaryResult ? HISTORY_TAGS.subagentResult : 'subagent:' + (input.secondary ?? 'journal'));
    addValue('subagent', input.deliveryKind);
  }
  addValue('agent', input.agent ?? input.from);
  addValue('status', input.status);
  const planActive = input.modes?.includes('plan') === true || input.planFlavor !== undefined;
  for (const tag of activeModeTags(input.modes, planActive ? { active: true, flavor: input.planFlavor } : undefined))
    add(tag);
  for (const runId of input.runIds ?? []) {
    if (tags.length >= ENTRY_METADATA_LIMITS.maxTags) break;
    addValue('run', runId);
  }
  const attrs: Record<string, EntryMetadataScalar> = { deliveryKind: input.deliveryKind };
  const put = (key: string, value: string | number | undefined) => {
    if (value === undefined) return;
    if (typeof value === 'number') {
      if (Number.isFinite(value)) attrs[key] = value;
    } else if (value.length > 0) attrs[key] = clip(value);
  };
  put('agent', input.agent);
  put('status', input.status);
  put('runId', input.runId);
  put('leg', input.leg);
  put('taskId', input.taskId);
  put('requestId', input.requestId);
  put('subject', input.subject);
  put('intercomKind', input.intercomKind);
  put('from', input.from);
  put('planFlavor', input.planFlavor);
  if (input.runIds?.length) attrs['runCount'] = input.runIds.length;
  const source = SOURCE_PATTERN.test(input.source) ? input.source : 'subagent';
  const metadata = { tags: tags.slice(0, ENTRY_METADATA_LIMITS.maxTags), source, attrs };
  try {
    return normalizeEntryMetadata(metadata)!;
  } catch {
    // Attributes past the byte budget are dropped before tags, which carry the queryable facts.
    return normalizeEntryMetadata({ tags: metadata.tags, source, attrs: { deliveryKind: input.deliveryKind } })!;
  }
}
