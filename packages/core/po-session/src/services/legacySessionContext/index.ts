import type { PoAgentMessage } from '@agimon-ai/po-agent/sessionFormat';

type SessionEntry = { timestamp: string } & (
  | { type: 'message'; message: PoAgentMessage }
  | ({ type: 'custom_message' } & Pick<
      Extract<PoAgentMessage, { role: 'custom' }>,
      'customType' | 'content' | 'display' | 'details'
    >)
  | { type: 'branch_summary'; summary: string; fromId: string }
  | {
      type: 'compaction';
      summary: string;
      tokensBefore: number;
      systemMessage?: Extract<PoAgentMessage, { role: 'system' }>;
    }
  | { type: 'thinking_level_change' | 'model_change' | 'usage' | 'custom' | 'context_edit' | 'label' | 'session_info' }
);

// Adapted from pi-coding-agent 1.3.0; this legacy ISO reader does not load Pi.
/**
 * Project one selected session entry into LLM/runtime messages.
 * Plain custom entries are display/state entries and do not participate in context.
 */
export function sessionEntryToContextMessages(entry: SessionEntry): PoAgentMessage[] {
  if (entry.type === 'message') {
    const message = entry.message;
    // Session files are parsed without validation; old versions, forks, or
    // hand-edited files can contain messages with null/missing content.
    if (message.role === 'system' && message.content == null) return [{ ...message, content: '' }];
    if (
      (message.role === 'user' || message.role === 'assistant' || message.role === 'toolResult') &&
      message.content == null
    )
      return [{ ...message, content: [] }];
    return [message];
  }
  if (entry.type === 'custom_message')
    return [
      {
        role: 'custom',
        customType: entry.customType,
        content: entry.content ?? [],
        display: entry.display,
        details: entry.details,
        timestamp: new Date(entry.timestamp).getTime(),
      },
    ];
  if (entry.type === 'branch_summary' && entry.summary)
    return [
      {
        role: 'branchSummary',
        summary: entry.summary,
        fromId: entry.fromId,
        timestamp: new Date(entry.timestamp).getTime(),
      },
    ];
  if (entry.type === 'compaction') {
    const summary: PoAgentMessage = {
      role: 'compactionSummary',
      summary: entry.summary,
      tokensBefore: entry.tokensBefore,
      timestamp: new Date(entry.timestamp).getTime(),
    };
    return entry.systemMessage ? [entry.systemMessage, summary] : [summary];
  }
  return [];
}
