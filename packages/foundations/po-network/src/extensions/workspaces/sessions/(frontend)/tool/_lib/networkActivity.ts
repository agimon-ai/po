import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';

const ACTIVITY_CHARS = 72;

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function clip(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > ACTIVITY_CHARS ? `${flat.slice(0, ACTIVITY_CHARS - 1)}…` : flat;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function resultDetails(result: unknown): Record<string, unknown> | undefined {
  const outer = asRecord(result);
  return asRecord(outer?.details) ?? outer;
}

function sharedGroupsOf(result: unknown): string[] {
  const raw = resultDetails(result)?.sharedGroups;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.replace(/\p{Cc}+/gu, ' ').trim())
    .filter((item) => item !== '');
}

function peerLabel(args: Record<string, unknown>, result?: unknown): string {
  const details = resultDetails(result);
  return asString(details?.toName).trim() || asString(details?.to).trim() || asString(args.to).trim();
}

/** Compact shared-group badge for 390px phone and desktop tool headers. */
export function networkGroupBadge(result?: unknown): string | undefined {
  const groups = sharedGroupsOf(result);
  if (groups.length === 0) return undefined;
  return groups.length === 1 ? groups[0] : `${groups[0]} +${groups.length - 1}`;
}

/** Who a message is for, or what it answers. */
export function networkSummary(toolName: string, args: Record<string, unknown>, result?: unknown): string {
  const verb = toolName.split('.').at(-1) ?? toolName;
  const label = peerLabel(args, result);
  if (toolName === 'network.reply') return label ? `reply ${label}` : 'reply';
  return `${verb} ${label}`.trim();
}

/** One line per outgoing session message: who it went to and what it said. */
export function networkActivity({
  toolName,
  args,
  result,
  isError,
}: Pick<ToolMessageRenderProps, 'toolName' | 'args' | 'isError'> & { result?: unknown }): string[] {
  const text = clip(asString(args.text));
  if (isError || !text) return [];
  const label = peerLabel(args, result);
  const groupBadge = networkGroupBadge(result);
  const groupSuffix = groupBadge ? ` [${groupBadge}]` : '';
  if (toolName === 'network.reply') {
    return [label ? `Replied to ${label}${groupSuffix} "${text}"` : `Replied "${text}"`];
  }
  const to = label || 'session';
  return [`→ ${to}${groupSuffix}${toolName === 'network.ask' ? ' asks' : ''} "${text}"`];
}
