// Copyright 2025 OpenAI
// SPDX-License-Identifier: Apache-2.0
// Modified for Po from codex-rs ext/web-search/src/history.rs and tools/src/response_history.rs:
// reads Pi messages, drops custom (injected) messages, and budgets characters instead of tokens.

/** About Codex's 1,000-token assistant budget. */
const ASSISTANT_CHARACTERS = 4000;
const USER_CHARACTERS = 8000;
/** The host accepts at most 16 conversation items: two user messages plus this many assistant messages. */
const ASSISTANT_MESSAGES = 14;

interface ConversationMessage {
  role: 'user' | 'assistant';
  text: string;
}

function textParts(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part: unknown) =>
    typeof part === 'object' &&
    part !== null &&
    (part as { type?: unknown }).type === 'text' &&
    typeof (part as { text?: unknown }).text === 'string'
      ? [(part as { text: string }).text]
      : [],
  );
}

function messageText(message: unknown, role: ConversationMessage['role']): string | undefined {
  if (
    typeof message !== 'object' ||
    message === null ||
    !('role' in message) ||
    message.role !== role ||
    !('content' in message)
  )
    return undefined;
  const text = textParts(message.content).join('\n');
  return text.trim() ? text : undefined;
}

/**
 * The previous user text message, the assistant text that followed it (shared budget, oldest first),
 * and the latest user text message. Tool traffic, thinking, images and custom messages are never included.
 */
export function recentConversation(messages: readonly unknown[]): ConversationMessage[] | undefined {
  let latest: ConversationMessage | undefined;
  let end = messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    const user = messageText(messages[i], 'user');
    if (!user) continue;
    const turn: ConversationMessage = { role: 'user', text: user.slice(0, USER_CHARACTERS) };
    if (!latest) {
      latest = turn;
      end = i;
      continue;
    }
    // Spend the assistant budget oldest first, only between the two eligible turns.
    const result = [turn];
    let budget = ASSISTANT_CHARACTERS;
    for (let j = i + 1; j < end && budget > 0 && result.length <= ASSISTANT_MESSAGES; j++) {
      const text = messageText(messages[j], 'assistant')?.slice(0, budget);
      if (!text) continue;
      result.push({ role: 'assistant', text });
      budget -= text.length;
    }
    result.push(latest);
    return result;
  }
  return latest ? [latest] : undefined;
}
