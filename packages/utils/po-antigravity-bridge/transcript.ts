// pi >= 0.87 folds Context.systemPrompt and Context.tools into `system`-role
// messages (pi-ai's normalizeContext): the leading one carries the prompt and
// `toolsAdded`, later ones patch `sections` and add or remove tools. The
// bridge reads the older top-level fields, so it would bridge zero tools and
// lose the prompt. normalizeBridgeContext restores that shape. The replay
// mirrors pi-ai's getCurrentTools / getCurrentSystemMessage, which the
// `pi-ai/compat` alias pi hands extensions does not export.

import type { Context, Tool } from '@earendil-works/pi-ai';

interface SystemMessageLike {
  role: 'system';
  content?: string | Array<{ type: string; text?: string }>;
  sections?: Record<string, string | null>;
  toolsAdded?: Tool[];
  toolsRemoved?: Array<{ name: string }>;
}

function isSystemMessage(message: { role: string }): message is SystemMessageLike {
  return message.role === 'system';
}

function contentText(content: SystemMessageLike['content']): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n');
}

/** Return a Context with top-level `systemPrompt` and `tools` resolved from
 *  system messages, and system messages removed from `messages`. A context
 *  without system messages (pi < 0.87) is returned unchanged. */
export function normalizeBridgeContext(context: Context): Context {
  const messages = context.messages as Array<{ role: string }>;
  if (!messages.some(isSystemMessage)) return context;

  const content: string[] = [];
  const sections = new Map<string, string>();
  const tools = new Map<string, Tool>();
  for (const message of messages) {
    if (!isSystemMessage(message)) continue;
    const text = contentText(message.content);
    if (text.length > 0) content.push(text);
    for (const [name, value] of Object.entries(message.sections ?? {})) {
      if (value === null) sections.delete(name);
      else sections.set(name, value);
    }
    for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
    for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
  }

  // Kept as separate elements so extractSubagentPrompt can still find the
  // subagent ROLE/COMPLETION element on its own.
  const promptParts = [...content, ...sections.values()].filter((part) => part.length > 0);
  const legacyPrompt = context.systemPrompt as string | string[] | undefined;
  const hasLegacyPrompt = legacyPrompt !== undefined && legacyPrompt.length > 0;
  return {
    ...context,
    messages: context.messages.filter((message) => !isSystemMessage(message as { role: string })),
    systemPrompt: (hasLegacyPrompt ? legacyPrompt : promptParts) as never,
    tools: context.tools?.length ? context.tools : [...tools.values()],
  };
}
