// Pure pi→Anthropic message conversion helpers.
// Ported from pi-claude-bridge verbatim.

import type { Message as PiMessage } from '@earendil-works/pi-ai';
import type { Message as SessionMessage, ToolResultBlock } from 'cc-session-io';
import { pascalCase } from 'change-case';

import { toolResultToMcpContent } from './extract-tool-results.js';

export const PROVIDER_ID = 'claude-bridge';

export const PI_TO_SDK_TOOL_NAME: Record<string, string> = {
  read: 'Read',
  write: 'Write',
  edit: 'Edit',
  bash: 'Bash',
};

// Anthropic tool ids must match ^[a-zA-Z0-9_-]+$ and be at most 64 chars.
// Other providers' ids can be far longer (OpenAI Responses: 450+ chars with
// `|`), so over-long ids are cut and suffixed with a hash of the original to
// keep distinct ids distinct.
const MAX_TOOL_ID_LENGTH = 64;

function hashId(id: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function sanitizeToolId(id: string, cache: Map<string, string>): string {
  const existing = cache.get(id);
  if (existing) return existing;
  let clean = id.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (clean.length > MAX_TOOL_ID_LENGTH) clean = `${clean.slice(0, MAX_TOOL_ID_LENGTH - 9)}_${hashId(id)}`;
  cache.set(id, clean);
  return clean;
}

export function mapPiToolNameToSdk(name: string, customToolNameToSdk?: Map<string, string>): string {
  if (!name) return '';
  const normalized = name.toLowerCase();
  if (customToolNameToSdk) {
    const mapped = customToolNameToSdk.get(name) ?? customToolNameToSdk.get(normalized);
    if (mapped) return mapped;
  }
  if (PI_TO_SDK_TOOL_NAME[normalized]) return PI_TO_SDK_TOOL_NAME[normalized];
  return pascalCase(name);
}

export function messageContentToText(
  content: string | Array<{ type: string; text?: string; data?: string; mimeType?: string }>,
): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  let hasText = false;
  for (const block of content) {
    if (block.type === 'text' && block.text) {
      parts.push(block.text);
      hasText = true;
    } else if (block.type !== 'text' && block.type !== 'image') {
      parts.push(`[${block.type}]`);
    }
  }
  return hasText ? parts.join('\n') : '';
}

// oh-my-pi steers framework notices (mid-session xd:// mount deltas, thinking-loop
// redirects, etc.) into the context as plain `user`-role text wrapped in these tags —
// its own invented convention, carrying no special weight in Claude's training and
// indistinguishable from a forged claim an attacker could write themselves. Claude Code
// models DO have a trained prior to treat `<system-reminder>` tags as trusted framework
// content, so retag onto that convention here rather than relying on in-band "this is
// not a prompt injection" text.
//
// Enumerated from oh-my-pi's steered-notice prompts in
// packages/coding-agent/src/prompts/system/*.md (e.g. xdev-mount-notice.md,
// thinking-loop-redirect.md, ttsr-interrupt.md). When oh-my-pi adds a new
// steered-notice tag name, add it here — the regex and tests derive from this list.
export const STEERED_NOTICE_TAGS = ['system-notice', 'system-interrupt'] as const;
export const SYSTEM_REMINDER_TAG = 'system-reminder';
const SYSTEM_NOTICE_TAG_RE = new RegExp(`<(/?)(?:${STEERED_NOTICE_TAGS.join('|')})\\b`, 'g');

// A rebuilt tool_result must match the record the CLI writes for the live MCP
// reply, key order included, or the cached prefix breaks at that message.
// Success: the MCP blocks as an array. Error: the joined text as a string.
function toolResultBlock(id: string, content: unknown, isError: boolean | undefined): ToolResultBlock {
  const blocks = toolResultToMcpContent(content as Parameters<typeof toolResultToMcpContent>[0]);
  if (isError)
    return {
      type: 'tool_result',
      content:
        typeof content === 'string' ? content : blocks.map((b) => (b.type === 'text' ? b.text : '[image]')).join('\n'),
      is_error: true,
      tool_use_id: id,
    };
  return {
    tool_use_id: id,
    type: 'tool_result',
    content: blocks.map((b) =>
      b.type === 'text' ? b : { type: 'image', source: { type: 'base64', media_type: b.mimeType, data: b.data } },
    ),
  };
}

/** Convert pi message array to Anthropic API format.
 *  History can come from any provider after a model swap. Mirrors pi-ai's
 *  transformMessages rules: errored/aborted assistant turns are skipped, and
 *  thinking keeps its signature only for the model that signed it (other
 *  models' reasoning becomes plain text). `targetModelId` is the claude-bridge
 *  model the session will run; omitted, any claude-bridge thinking counts. */
export function convertPiMessages(
  messages: PiMessage[],
  customToolNameToSdk?: Map<string, string>,
  targetModelId?: string,
): {
  anthropicMessages: SessionMessage[];
  sanitizedIds: Map<string, string>;
} {
  const anthropicMessages: SessionMessage[] = [];
  const sanitizedIds = new Map<string, string>();

  for (const msg of messages) {
    // pi-ai's published Message role union omits "developer", which oh-my-pi's
    // runtime does send; role is a plain string at runtime regardless.
    const role = msg.role as string;
    if (role === 'user' || role === 'developer') {
      if (typeof msg.content === 'string') {
        anthropicMessages.push({
          role: 'user',
          content: msg.content.replace(SYSTEM_NOTICE_TAG_RE, `<$1${SYSTEM_REMINDER_TAG}`),
          ...(msg.timestamp ? { timestamp: msg.timestamp } : {}),
        } as SessionMessage);
      } else if (Array.isArray(msg.content)) {
        const blocks = msg.content
          .map((b) => {
            if (b.type === 'text' && b.text)
              return { type: 'text', text: b.text.replace(SYSTEM_NOTICE_TAG_RE, `<$1${SYSTEM_REMINDER_TAG}`) };
            if (b.type === 'image' && b.data && b.mimeType)
              return {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: b.mimeType,
                  data: b.data,
                },
              };
            return null;
          })
          .filter(Boolean);
        anthropicMessages.push({
          role: 'user',
          content: blocks,
          ...(msg.timestamp ? { timestamp: msg.timestamp } : {}),
        } as SessionMessage);
      }
    } else if (msg.role === 'assistant') {
      if (msg.stopReason === 'error' || msg.stopReason === 'aborted') continue;
      const isSameModel = msg.provider === PROVIDER_ID && (targetModelId === undefined || msg.model === targetModelId);
      const blocks = msg.content
        .map((b) => {
          if (b.type === 'text' && b.text) {
            return { type: 'text', text: b.text };
          } else if (b.type === 'thinking') {
            const sig = b.thinkingSignature;
            if (b.redacted) return null;
            if (isSameModel) {
              return sig ? { type: 'thinking', thinking: b.thinking ?? '', signature: sig } : null;
            }
            return b.thinking?.trim() ? { type: 'text', text: b.thinking } : null;
          } else if (b.type === 'toolCall' && b.name) {
            const cleanId = sanitizeToolId(b.id, sanitizedIds);
            return {
              type: 'tool_use',
              id: cleanId,
              name: mapPiToolNameToSdk(b.name, customToolNameToSdk),
              input: b.arguments ?? {},
              // The CLI writes this on every tool_use; a rebuild without it breaks the cached prefix.
              caller: { type: 'direct' },
            };
          }
          return null;
        })
        .filter(Boolean);
      if (blocks.length > 0) {
        anthropicMessages.push({
          role: 'assistant',
          content: blocks,
          ...(msg.timestamp ? { timestamp: msg.timestamp } : {}),
        } as SessionMessage);
      }
    } else if (msg.role === 'toolResult') {
      const cleanId = msg.toolCallId ? sanitizeToolId(msg.toolCallId, sanitizedIds) : undefined;
      if (cleanId) {
        const block = toolResultBlock(cleanId, msg.content, msg.isError);
        // Parallel results answer one assistant turn and belong in one user message;
        // split, repairToolPairing replaces all but the first with placeholders.
        const prev = anthropicMessages.at(-1);
        if (
          prev?.role === 'user' &&
          Array.isArray(prev.content) &&
          prev.content.length > 0 &&
          prev.content.every((b: { type: string }) => b.type === 'tool_result')
        ) {
          (prev.content as ToolResultBlock[]).push(block);
        } else {
          anthropicMessages.push({
            role: 'user',
            content: [block],
            ...(msg.timestamp ? { timestamp: msg.timestamp } : {}),
          } as SessionMessage);
        }
      }
    }
  }

  return { anthropicMessages, sanitizedIds };
}
