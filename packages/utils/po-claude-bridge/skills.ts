// Skills block extraction + MCP naming constants.
// Ported from pi-claude-bridge verbatim.

export const MCP_SERVER_NAME = 'custom-tools';
export const MCP_TOOL_PREFIX = `mcp__${MCP_SERVER_NAME}__`;

// Extract skills block from pi's system prompt for forwarding to Claude Code.
export function extractSkillsBlock(systemPrompt?: string): string | undefined {
  const range = findSkillsBlock(systemPrompt);
  if (!range) return undefined;
  return rewriteSkillsBlock(systemPrompt!.slice(range.start, range.end).trim());
}

/** Locate the skills block as [start, end) offsets in the system prompt. */
export function findSkillsBlock(systemPrompt?: string): { start: number; end: number } | undefined {
  if (!systemPrompt) return undefined;
  const startMarker = 'The following skills provide specialized instructions for specific tasks.';
  const endMarker = '</available_skills>';
  const start = systemPrompt.indexOf(startMarker);
  if (start === -1) return undefined;
  const end = systemPrompt.indexOf(endMarker, start);
  if (end === -1) return undefined;
  return { start, end: end + endMarker.length };
}

export function rewriteSkillsBlock(skillsBlock: string): string {
  return skillsBlock.replace(
    "Use the read tool to load a skill's file",
    `Use the read tool (mcp__${MCP_SERVER_NAME}__read) to load a skill's file`,
  );
}
