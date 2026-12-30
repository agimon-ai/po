// Last-user-prompt extraction and system-prompt-append assembly.
// Ported from pi-claude-bridge verbatim (extractUserPrompt/Blocks/wrapPromptStream).

import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Base64ImageSource, ContentBlockParam, MessageParam } from '@anthropic-ai/sdk/resources';
import type { Context } from '@earendil-works/pi-ai';

import { extractAgentsAppend, sanitizeAgentsContent } from './agents-md.js';
import { messageContentToText } from './convert.js';
import { NOOP_BRIDGE_LOGGER, type BridgeLogger } from './debug.js';
import type { AgentsMdHost } from './host.js';
import { findSkillsBlock, rewriteSkillsBlock } from './skills.js';

// Claude Code otherwise gets confused about whether mcp__custom-tools__read etc.
// are "real" tools distinct from its built-ins. We deliberately do NOT enumerate
// the tool list here — the model already sees its tools in the system prompt, so
// re-listing them is redundant double-prompting. And the mapping example uses a
// `<name>` placeholder rather than a concrete tool (e.g. `edit`): naming a
// specific tool would assert it exists, the exact phantom claim that confuses a
// restricted agent (a read-only scout has no edit tool). Two truthful statements
// cover every agent type: the prefix-mapping rule, and absence-is-policy (so a
// missing tool reads as intentional restriction, not harness breakage).
export const TOOL_NAMING_CLARIFICATION =
  'Your tools are exposed as MCP functions under an `mcp__custom-tools__` prefix — a function named `mcp__custom-tools__<name>` IS your `<name>` tool, with no separate built-in tool alongside it, so always call tools by their `mcp__custom-tools__*` names from your tool list. Any tool not in that list is intentionally unavailable for your role — its absence is policy, not breakage, so do not try to route around it.';

/** Normalize a system-prompt value to string[]. oh-my-pi's runtime returns
 *  `string[]` from getSystemPrompt()/Context.systemPrompt even though the
 *  published pi-ai type says `string`; accept both so an upstream type change
 *  in either direction doesn't break the bridge. */
export function toPromptArray(value: string | string[] | null | undefined): string[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

// pi-ai user content blocks, structurally (published types are a union that
// varies by message role; the fields we read are stable at runtime).
interface ContentBlockLike {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

export function extractUserPrompt(messages: Context['messages']): string | null {
  const last = messages[messages.length - 1];
  // pi-ai's published Message role union omits "developer", which oh-my-pi's
  // runtime does send; role is a plain string at runtime regardless.
  const lastRole = last?.role as string | undefined;
  if (!last || (lastRole !== 'user' && lastRole !== 'developer')) return null;
  if (typeof last.content === 'string') return last.content;
  return messageContentToText(last.content) || '';
}

export function extractUserPromptBlocks(
  messages: Context['messages'],
  logger: Pick<BridgeLogger, 'debug'> = NOOP_BRIDGE_LOGGER,
): ContentBlockParam[] | null {
  const last = messages[messages.length - 1];
  const lastRole = last?.role as string | undefined;
  if (!last || (lastRole !== 'user' && lastRole !== 'developer')) return null;
  if (typeof last.content === 'string') {
    logger.debug(`extractUserPromptBlocks: content is string (length=${last.content.length})`);
    return null;
  }
  if (!Array.isArray(last.content)) {
    logger.debug(`extractUserPromptBlocks: content is ${typeof last.content}`);
    return null;
  }
  const content = last.content as ContentBlockLike[];
  logger.debug(`extractUserPromptBlocks: ${content.length} blocks, types=${content.map((b) => b.type).join(',')}`);
  let hasImage = false;
  const blocks: ContentBlockParam[] = [];
  for (const block of content) {
    if (block.type === 'text' && block.text) {
      blocks.push({ type: 'text', text: block.text });
    } else if (block.type === 'image') {
      logger.debug(
        `image block: mimeType=${block.mimeType}, data length=${(block.data ?? '').length}, keys=${Object.keys(block).join(',')}`,
      );
      if (!block.data || !block.mimeType) {
        logger.debug(`image block missing data or mimeType, skipping`);
        continue;
      }
      hasImage = true;
      blocks.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: block.mimeType as Base64ImageSource['media_type'],
          data: block.data,
        },
      });
    }
  }
  return hasImage ? blocks : null;
}

export async function* wrapPromptStream(blocks: ContentBlockParam[]): AsyncIterable<SDKUserMessage> {
  yield {
    type: 'user',
    message: { role: 'user', content: blocks } as MessageParam,
    parent_tool_use_id: null,
  };
}

/** User messages sent while a query runs, queued for its next turn: the CLI
 *  delivers them as a user turn alongside the pending tool results. */
export async function* wrapSteeringStream(prompts: (string | ContentBlockParam[])[]): AsyncIterable<SDKUserMessage> {
  for (const content of prompts) {
    yield {
      type: 'user',
      message: { role: 'user', content } as MessageParam,
      parent_tool_use_id: null,
      priority: 'next',
    };
  }
}

// The subagent system prompt (oh-my-pi's subagent-system-prompt.md) is composed
// by the harness as a distinct system-prompt array element that opens with a
// `ROLE\n===` header and always carries a `COMPLETION\n===` section. Match both
// so a generic main-session preset element is never mistaken for it.
const SUBAGENT_ROLE_HEADER = /^ROLE\n=+/;
const SUBAGENT_COMPLETION_HEADER = /\nCOMPLETION\n=+/;

/** Find the harness's subagent system-prompt element (ROLE / COOP / COMPLETION,
 *  including the pinned yield schema) so it survives the bridge translation
 *  instead of being dropped in favor of the generic Claude Code preset. */
export function extractSubagentPrompt(promptArray: string[]): string | undefined {
  for (const element of promptArray) {
    const trimmed = element.trimStart();
    if (SUBAGENT_ROLE_HEADER.test(trimmed) && SUBAGENT_COMPLETION_HEADER.test(trimmed)) {
      return element.trim() || undefined;
    }
  }
  return undefined;
}

/** Sanitize the host prompt like AGENTS.md, except the skills block: its
 *  skill file paths must stay readable through the bridged read tool. */
function sanitizeHostPrompt(prompt: string): string {
  const skills = findSkillsBlock(prompt);
  if (!skills) return sanitizeAgentsContent(prompt);
  return [
    sanitizeAgentsContent(prompt.slice(0, skills.start)),
    rewriteSkillsBlock(prompt.slice(skills.start, skills.end)),
    sanitizeAgentsContent(prompt.slice(skills.end)),
  ].join('');
}

/** Assemble the system-prompt append: tool-naming clarification + the host's
 *  full system prompt (which already carries its subagent element, context
 *  files, and skills). With appending disabled, only the subagent element is
 *  forwarded. Without a host prompt, AGENTS.md is read from disk instead. */
export function buildSystemPromptAppend(
  appendSystemPrompt: boolean,
  systemPrompt: string | string[] | undefined,
  tools: ReadonlyArray<{ name: string; description: string }> = [],
  host?: AgentsMdHost,
): string | undefined {
  const promptArray = toPromptArray(systemPrompt);
  const hostPrompt = promptArray.join('\n\n').trim();
  const forwarded = !appendSystemPrompt
    ? extractSubagentPrompt(promptArray)
    : hostPrompt
      ? sanitizeHostPrompt(hostPrompt)
      : host
        ? extractAgentsAppend(host)
        : undefined;
  // prompt. Keep it visible even when Claude Code defers MCP tool discovery.
  const loader = tools.find((tool) => tool.name === 'load_skill');
  const skills =
    appendSystemPrompt && loader?.description.includes('<available_skills>')
      ? `Use mcp__custom-tools__load_skill to load these skills by exact name.\n\n${loader.description}`
      : undefined;
  const appendParts = [TOOL_NAMING_CLARIFICATION, forwarded, skills].filter((part): part is string => Boolean(part));
  return appendParts.join('\n\n');
}

/** Hosts supply ordered policy separately from replaceable informational context. */
export type HarnessPrompt = (
  context: Context,
  metadata: Record<string, unknown> | undefined,
) => {
  policy: readonly string[];
  information?: readonly { id: string; text: string }[];
  entryIndex?: readonly { id: string; text: string }[];
};

export function buildHarnessAppend(policy: readonly string[]): string {
  return [TOOL_NAMING_CLARIFICATION, ...policy].filter(Boolean).join('\n\n');
}

// Po has already rendered policy, skills and workspace instructions. Keep paths and
// names verbatim. Do not rediscover Pi files or synthesize a second skill catalog.
export const poClaudePrompt: HarnessPrompt = (context, metadata) => {
  const information = metadata?.poUnstablePrompt;
  if (
    information !== undefined &&
    (!Array.isArray(information) ||
      information.some((entry) => typeof entry?.id !== 'string' || typeof entry?.text !== 'string'))
  )
    throw new Error('Invalid Po prompt contributions');
  const entryIndex = metadata?.poEntryIndex;
  if (
    entryIndex !== undefined &&
    (!Array.isArray(entryIndex) ||
      entryIndex.some((entry) => typeof entry?.id !== 'string' || typeof entry?.text !== 'string'))
  )
    throw new Error('Invalid Po context entry index');
  return { policy: toPromptArray(context.systemPrompt), information, entryIndex };
};
