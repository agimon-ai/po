import type { PoHeadlessSession } from '@agimon-ai/po-core/headless';

/** A settle entry is a glance at the outcome, not the whole answer. */
const SETTLE_EXCERPT_MAX = 300;
// Control characters, including newlines and tabs, become spaces so an excerpt stays one line.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]+/gu;

/** `text` as one trimmed line of at most `max` characters. */
export function oneLine(text: string, max: number): string {
  return text.replace(CONTROL_CHARACTERS, ' ').replace(/\s+/gu, ' ').trim().slice(0, max).trim();
}

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part: { type?: unknown; text?: unknown } | null) =>
      part?.type === 'text' && typeof part.text === 'string' ? part.text : '',
    )
    .join(' ');
}

/** The newest assistant text as one short line, for the automatic settle entry. */
export async function lastAssistantText(
  session: Pick<PoHeadlessSession, 'entriesNewestFirst'>,
): Promise<string | undefined> {
  for await (const entry of session.entriesNewestFirst({ type: 'message' })) {
    const message = entry.message as { role?: unknown; content?: unknown } | undefined;
    if (message?.role !== 'assistant') continue;
    const text = oneLine(messageText(message.content), SETTLE_EXCERPT_MAX);
    if (text !== '') return text;
  }
  return undefined;
}
