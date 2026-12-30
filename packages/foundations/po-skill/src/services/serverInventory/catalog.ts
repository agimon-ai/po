import type { Skill } from '@earendil-works/pi-coding-agent';

/**
 * Pi's skill list for the system prompt, copied so the edge build matches the Node catalog without
 * importing Pi's Node-only runtime. Source: @earendil-works/pi-coding-agent 1.5.0,
 * dist/core/skills.js `formatSkillsForPrompt` and `escapeXml`. Keep it byte-identical to Pi's
 * output; serverInventory tests compare the two.
 */
export function formatSkillsForPrompt(
  skills: readonly Skill[],
  fileReadTool: 'read' | 'bash' | 'indirect' = 'read',
): string {
  const visibleSkills = skills.filter((skill) => !skill.disableModelInvocation);
  if (visibleSkills.length === 0) return '';
  const lines = [
    '\n\nThe following skills provide specialized instructions for specific tasks.',
    fileReadTool === 'read'
      ? "Use the read tool to load a skill's file when the task matches its description."
      : fileReadTool === 'bash'
        ? "Use bash to load a skill's file when the task matches its description."
        : "Load a skill's file when the task matches its description.",
    "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
    '',
    '<available_skills>',
  ];
  for (const skill of visibleSkills) {
    lines.push('  <skill>');
    lines.push(`    <name>${escapeXml(skill.name)}</name>`);
    lines.push(`    <description>${escapeXml(skill.description)}</description>`);
    lines.push(`    <location>${escapeXml(skill.filePath)}</location>`);
    lines.push('  </skill>');
  }
  lines.push('</available_skills>');
  return lines.join('\n');
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
