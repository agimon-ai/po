import { DEFAULT_COMPACTION_POLICY } from '@agimon-ai/po-agent';
import { convertToLlm } from '@agimon-ai/po-agent/sessionFormat';
import { contentText } from '@earendil-works/pi-ai';

import { createSummarizer } from './summary';

const TOOL_RESULT_LIMIT = 2000;

export const summarize = createSummarizer((messages) => {
  const parts: string[] = [];
  for (const message of convertToLlm(messages)) {
    if (message.role === 'assistant') {
      const calls: string[] = [];
      for (const block of message.content) {
        if (block.type !== 'toolCall') continue;
        const args = Object.entries(block.arguments).map(([key, value]) => key + '=' + JSON.stringify(value));
        calls.push(block.name + '(' + args.join(', ') + ')');
      }
      if (message.content.some((block) => block.type === 'text'))
        parts.push('[Assistant]: ' + contentText(message.content));
      if (calls.length) parts.push('[Assistant tool calls]: ' + calls.join('; '));
    } else if (message.role === 'user' || message.role === 'toolResult') {
      const text = contentText(message.content, '');
      if (!text) continue;
      if (message.role === 'user') parts.push('[User]: ' + text);
      else if (text.length <= TOOL_RESULT_LIMIT) parts.push('[Tool result]: ' + text);
      else {
        const last = text.charCodeAt(TOOL_RESULT_LIMIT - 1);
        const next = text.charCodeAt(TOOL_RESULT_LIMIT);
        const splitSurrogate = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
        const head = text.slice(0, splitSurrogate ? TOOL_RESULT_LIMIT - 1 : TOOL_RESULT_LIMIT);
        parts.push(
          '[Tool result]: ' + head + '\n\n[... ' + (text.length - TOOL_RESULT_LIMIT) + ' more characters truncated]',
        );
      }
    }
  }
  return parts.join('\n\n');
}, DEFAULT_COMPACTION_POLICY.reserveTokens);
