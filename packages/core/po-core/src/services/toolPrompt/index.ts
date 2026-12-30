/**
 * The system-prompt block describing the tools a session currently exposes.
 *
 * Pi's CLI builds this from each tool's `promptSnippet` and `promptGuidelines`.
 * The headless host does not run that builder, so a tool's guidance reached the
 * cost estimate in `toolCost` but never the model. This renders the same two
 * sections, in Pi's shape, from whatever the host has just applied.
 */

import type { PoHeadlessTool } from '../../schemas/headlessSession';

export interface ToolPromptEntry {
  readonly name: string;
  /** One line describing the tool. Pi omits a tool without one, and so does this. */
  readonly promptSnippet?: string;
  readonly promptGuidelines?: readonly string[];
  readonly promptGuidelineContributions?: PoHeadlessTool['promptGuidelineContributions'];
}

export function formatToolPrompt(entries: readonly ToolPromptEntry[]): string {
  return formatToolPromptWithSpans(entries).text;
}

export function formatToolPromptWithSpans(entries: readonly ToolPromptEntry[]) {
  let text = '';
  type Owner = string | { tool: string; source: string; name: string };
  const spans: { start: number; end: number; owners: readonly Owner[] }[] = [];
  const append = (line: string, owners: readonly Owner[]) => {
    text += '\n';
    const start = text.length;
    text += `- ${line}`;
    spans.push({ start, end: text.length, owners });
  };
  const guidelines = new Map<string, Map<string, Owner>>();
  for (const { name, promptSnippet, promptGuidelines, promptGuidelineContributions } of entries) {
    if (promptSnippet?.trim()) {
      if (!text) text = 'Available tools:';
      append(`${name}: ${promptSnippet}`, [name]);
    }
    for (const line of promptGuidelines ?? []) {
      if (!line.trim()) continue;
      const owners = guidelines.get(line) ?? new Map<string, Owner>();
      const matches = promptGuidelineContributions?.filter(({ text }) => text === line);
      if (matches?.length) {
        for (const { source, name: member } of matches) {
          const owner = { tool: name, source, name: member };
          owners.set(JSON.stringify(owner), owner);
        }
      } else owners.set(name, name);
      guidelines.set(line, owners);
    }
  }
  if (guidelines.size) {
    text += text ? '\n\nGuidelines:' : 'Guidelines:';
    for (const [line, owners] of guidelines) append(line, [...owners.values()]);
  }
  return { text, spans };
}
