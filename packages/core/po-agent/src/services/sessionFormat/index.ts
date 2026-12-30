import type { Message } from '@earendil-works/pi-ai';

import type { EntryRecord } from '../session/types';
import type { PoAgentMessage, PoSessionEntry } from './type';

/** Render only host-admitted authors, always from raw display content, never from sender metadata or prior tags. */
export function humanInputProjection(data: unknown):
  | {
      display: Extract<Message, { role: 'user' }>['content'];
      model: Extract<Message, { role: 'user' }>['content'];
    }
  | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const { humanAuthor, message } = data as {
    humanAuthor?: { version?: unknown; profileId?: unknown; sessionId?: unknown };
    message?: { role?: unknown; customType?: unknown; content?: unknown };
  };
  if (
    humanAuthor?.version !== 1 ||
    typeof humanAuthor.profileId !== 'string' ||
    !/^u-[a-f0-9]{12,64}$/.test(humanAuthor.profileId) ||
    typeof humanAuthor.sessionId !== 'string' ||
    message?.role !== 'custom' ||
    message.customType !== 'po-input' ||
    !(typeof message.content === 'string' || Array.isArray(message.content))
  )
    return undefined;
  const content = message.content as Extract<Message, { role: 'user' }>['content'];
  const tag = `[author: ${humanAuthor.profileId}]\n`;
  return {
    display: content,
    model: typeof content === 'string' ? tag + content : [{ type: 'text', text: tag }, ...content],
  };
}

const COMPACTION_SUMMARY_PREFIX =
  'The conversation history before this point was compacted into the following summary:\n\n<summary>\n';
const COMPACTION_SUMMARY_SUFFIX = '\n</summary>';
const BRANCH_SUMMARY_PREFIX =
  'The following is a summary of a branch that this conversation came back from:\n\n<summary>\n';
const BRANCH_SUMMARY_SUFFIX = '</summary>';

type BashExecutionMessage = Extract<PoAgentMessage, { role: 'bashExecution' }>;

function bashExecutionToText(msg: BashExecutionMessage): string {
  let text = `Ran \`${msg.command}\`\n`;
  text += msg.output ? `\`\`\`\n${msg.output}\n\`\`\`` : '(no output)';
  if (msg.cancelled) text += '\n\n(command cancelled)';
  else if (msg.exitCode !== null && msg.exitCode !== undefined && msg.exitCode !== 0)
    text += `\n\nCommand exited with code ${msg.exitCode}`;
  if (msg.truncated && msg.fullOutputPath) text += `\n\n[Output truncated. Full output: ${msg.fullOutputPath}]`;
  return text;
}

/** Convert canonical messages to model history (adapted from pi-coding-agent 1.3.0). */
export function convertToLlm(messages: PoAgentMessage[]): Message[] {
  return messages
    .map((m): Message | undefined => {
      switch (m.role) {
        case 'bashExecution':
          if (m.excludeFromContext) return undefined;
          return { role: 'user', content: [{ type: 'text', text: bashExecutionToText(m) }], timestamp: m.timestamp };
        case 'custom':
          return {
            role: 'user',
            content: typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content,
            timestamp: m.timestamp,
          };
        case 'branchSummary':
          return {
            role: 'user',
            content: [{ type: 'text', text: BRANCH_SUMMARY_PREFIX + m.summary + BRANCH_SUMMARY_SUFFIX }],
            timestamp: m.timestamp,
          };
        case 'compactionSummary':
          return {
            role: 'user',
            content: [{ type: 'text', text: COMPACTION_SUMMARY_PREFIX + m.summary + COMPACTION_SUMMARY_SUFFIX }],
            timestamp: m.timestamp,
          };
        case 'system':
        case 'user':
        case 'assistant':
        case 'toolResult':
          return m;
        default:
          return undefined;
      }
    })
    .filter((m): m is Message => m !== undefined);
}

/** Protocol identities are strings; durable record IDs remain numeric internally. */
export function projectDurableEntries(
  records: readonly EntryRecord[],
  parentId: string | null = null,
): PoSessionEntry[] {
  return records.flatMap<PoSessionEntry>((raw, index) => {
    const data = raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data) ? raw.data : undefined;
    const message = raw.model?.[0];
    const timestamp =
      message && 'timestamp' in message && typeof message.timestamp === 'number'
        ? message.timestamp
        : typeof data?.timestamp === 'number'
          ? data.timestamp
          : 0;
    const base = {
      id: String(raw.id),
      parentId: index ? String(records[index - 1]!.id) : parentId,
      timestamp,
      seq: Number(raw.id),
      ...(raw.metadata === undefined ? {} : { metadata: raw.metadata }),
    };
    if (raw.kind === 'po.entry' && data) {
      const { operationActor: _operationActor, operationModelPrompt: _operationModelPrompt, ...display } = data;
      return [{ ...display, ...base } as PoSessionEntry];
    }
    if (raw.kind === 'pi.compaction') {
      const content = message?.content;
      const summary =
        typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content
                .filter((part) => part.type === 'text')
                .map((part) => part.text)
                .join('')
            : '';
      return [
        {
          ...base,
          type: 'compaction' as const,
          summary,
          tokensBefore: 0,
          retainedTail: [],
          fromHook: false,
          metadataUnknown: true,
          ...(raw.head === undefined ? {} : { firstKeptEntryId: String(raw.head) }),
        },
      ];
    }
    if (raw.model?.length)
      return raw.model.map((item, position) => ({
        ...base,
        id: position === 0 ? base.id : `${base.id}:${position}`,
        type: 'message' as const,
        message: item,
      }));
    return [
      { ...base, type: 'custom' as const, customType: raw.kind, ...(raw.data === undefined ? {} : { data: raw.data }) },
    ];
  });
}

/** A missing representation is skippable; malformed fields still fail the candidate. */
export function piEntryRepresentation(
  entry: PoSessionEntry,
  firstKeptEntryId?: string,
): { timestamp: string; boundary?: string } | undefined {
  const timestamp = new Date(entry.timestamp).toISOString();
  switch (entry.type) {
    case 'message':
      // A malformed projected entry must not become the durable first-entry pin.
      if (entry.message == null) throw new TypeError('Projected message is missing');
      return { timestamp };
    case 'custom':
      return { timestamp };
    case 'compaction': {
      const boundary = firstKeptEntryId ?? (entry.retainedTail.length === 0 ? entry.parentId : null);
      return boundary === null ? undefined : { timestamp, boundary };
    }
    case 'branch_summary': {
      const boundary = entry.fromId ?? entry.parentId;
      return boundary === null ? undefined : { timestamp, boundary };
    }
    default:
      return undefined;
  }
}
