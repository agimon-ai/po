import type { PoHeadlessSession } from '@agimon-ai/po-core/headless';

/** The host trims to this too; cutting here keeps the skip-if-unchanged check on the text the host keeps. */
export const SESSION_SUMMARY_MAX = 160;
// Control characters, including newlines and tabs, become spaces so the summary stays one line.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]+/gu;

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part: { type?: unknown; text?: unknown } | null) =>
      part?.type === 'text' && typeof part.text === 'string' ? part.text : '',
    )
    .join(' ');
}

/** The newest user message as one short line; undefined when it has none or it carries no text. */
export async function lastUserRequest(
  session: Pick<PoHeadlessSession, 'entriesNewestFirst'>,
): Promise<string | undefined> {
  for await (const entry of session.entriesNewestFirst({ type: 'message' })) {
    const message = entry.message as { role?: unknown; customType?: unknown; content?: unknown } | undefined;
    // Attributed prompts are stored as custom messages. Only the host-owned entry marker
    // distinguishes them from messages that merely carry human-looking sender details.
    const author = entry.humanAuthor as { version?: unknown } | undefined;
    const isAttributedInput = message?.role === 'custom' && message.customType === 'po-input' && author?.version === 1;
    if (message?.role !== 'user' && !isAttributedInput) continue;
    const text = messageText(message?.content).replace(CONTROL_CHARACTERS, ' ').replace(/\s+/gu, ' ').trim();
    return text === '' ? undefined : text.slice(0, SESSION_SUMMARY_MAX).trim();
  }
  return undefined;
}
