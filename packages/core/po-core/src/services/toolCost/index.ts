import type { ToolEntry } from '../toolInventory';

/**
 * What one tool costs before anything is asked of it.
 *
 * A tool is sent to the model twice over. Its schema travels in the tool list,
 * and its prose travels in the system prompt: Pi's `BuildSystemPromptOptions`
 * takes `toolSnippets` keyed by tool name and `promptGuidelines` appended to the
 * default guidelines, separately from the tools themselves. Pricing only the
 * schema would undercount every tool that carries either, so the two are counted
 * apart and reported together.
 *
 * The tokenizer is injected rather than imported, matching how MCP schema
 * pricing already takes a `countTokens`. This module stays free of any opinion
 * about which vocabulary the caller's model actually uses.
 */
export interface ToolCost {
  /** The tool-list payload: name, description, and parameter schema. */
  schemaTokens: number;
  /** The system-prompt payload: snippet and guideline bullets. */
  promptTokens: number;
  totalTokens: number;
}

export type CountTokens = (text: string) => number;

/** Mirrors the wire shape MCP advertises, so both estimates stay comparable. */
function schemaPayload(entry: ToolEntry): string {
  const description = entry.providerDescription ?? entry.description;
  return JSON.stringify({
    name: entry.name,
    ...(description === undefined ? {} : { description }),
    ...(entry.parameters === undefined ? {} : { parameters: entry.parameters }),
  });
}

function promptPayload(entry: ToolEntry): string {
  return [entry.promptSnippet ?? '', ...(entry.promptGuidelines ?? [])].filter(Boolean).join('\n');
}

export function tokensForTool(entry: ToolEntry, countTokens: CountTokens): ToolCost {
  const schemaTokens = countTokens(schemaPayload(entry));
  const prompt = promptPayload(entry);
  const promptTokens = prompt.length === 0 ? 0 : countTokens(prompt);
  return { schemaTokens, promptTokens, totalTokens: schemaTokens + promptTokens };
}
