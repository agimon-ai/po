import type { Skill } from '../../types/server/directHarnessRuntime';

const escape = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/**
 * One skill as Pi lists it, or '' for a skill the model may not invoke. With a skill loader the path is
 * left out: load_skill or skills.load reads by name, and a content-hashed snapshot path would rewrite the cached prefix.
 */
export function formatSkillForSystemPrompt(skill: Skill, withLocation = true): string {
  if (skill.disableModelInvocation) return '';
  const location = withLocation ? `<location>${escape(skill.filePath)}</location>` : '';
  return `<skill><name>${escape(skill.name)}</name><description>${escape(skill.description)}</description>${location}</skill>`;
}

/** Pi's `<available_skills>` block: '' for no visible skills, otherwise led by a blank line. */
export function formatSkillsForSystemPrompt(skills: readonly Skill[], withLocation = true): string {
  const visible = skills.map((skill) => formatSkillForSystemPrompt(skill, withLocation)).filter(Boolean);
  return visible.length ? `\n\n<available_skills>\n${visible.join('\n')}\n</available_skills>` : '';
}
