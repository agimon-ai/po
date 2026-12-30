import type { ToolResultView } from '@agimon-ai/po-core/web';

export interface SkillMatch {
  readonly name: string;
  readonly description: string;
}

/** The result's text blocks joined, falling back to the streamed output before a result exists. */
export function resultText(result: ToolResultView | null, output: string): string {
  if (result === null) return output;
  return result.content
    .flatMap((block) => {
      const record = typeof block === 'object' && block !== null ? (block as { type?: unknown; text?: unknown }) : {};
      return record.type === 'text' && typeof record.text === 'string' ? [record.text] : [];
    })
    .join('\n');
}

/** The skill name a load_skill call asked for. */
export function loadSkillName(args: Readonly<Record<string, unknown>>): string {
  return typeof args.name === 'string' ? args.name : '';
}

/**
 * The loaded SKILL.md without its YAML frontmatter, which the header already
 * names; the rest is what the agent read.
 */
export function skillBody(text: string): string {
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
}

/** How much of a loaded skill the card shows before Show more. */
export const SKILL_PREVIEW_LINES = 12;

/**
 * The opening of a long skill, for the card to show before Show more. The cut
 * never lands inside a code fence: a preview that opened one without closing
 * it would render the rest of the card as code, so it backs up to the line
 * before the fence instead.
 */
export function skillPreview(body: string, maxLines = SKILL_PREVIEW_LINES): { text: string; hidden: number } {
  const lines = body.split('\n');
  if (lines.length <= maxLines) return { text: body, hidden: 0 };
  const isFence = lines.slice(0, maxLines).map((line) => line.trimStart().startsWith('```'));
  const fences = isFence.filter(Boolean).length;
  const cut = fences % 2 === 1 ? isFence.lastIndexOf(true) : maxLines;
  // A skill that opens with a fence has no safe cut short of the whole block; show it all.
  if (cut <= 0) return { text: body, hidden: 0 };
  const text = lines.slice(0, cut).join('\n').trimEnd();
  return { text, hidden: lines.length - cut };
}

/** The search_skills query, or undefined when the call listed every skill. */
export function searchQuery(args: Readonly<Record<string, unknown>>): string | undefined {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  return query.length > 0 ? query : undefined;
}

/**
 * The matches a search_skills result carries. The tool returns them as JSON
 * text; anything else (a truncated or foreign result) reads as no matches
 * rather than breaking the card.
 */
export function skillMatches(result: ToolResultView | null, output: string): readonly SkillMatch[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(resultText(result, output));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((entry: unknown) => {
    const record = typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>) : {};
    return typeof record.name === 'string'
      ? [{ name: record.name, description: typeof record.description === 'string' ? record.description : '' }]
      : [];
  });
}
