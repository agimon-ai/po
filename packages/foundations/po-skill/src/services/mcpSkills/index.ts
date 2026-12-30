import type { PoMcpPluginContext, PoMcpSkill } from '@agimon-ai/po-core/mcpFacet';
import { BACKGROUND_CONTEXT, getOrThrow, withAbortSignal, type FileSystem } from '@agimon-ai/po-core/platform';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { ServerSkillGroup } from '../serverInventory';

export const MCP_SKILLS_SERVICE = 'po/discovered-mcp-skills';

export interface McpSkillProvider {
  list(context: PoMcpPluginContext): readonly PoMcpSkill[];
}

/** The session's discovered skills for remote MCP clients, read by name from the MCP facet. */
export const MCP_SKILLS_CONTRACT = defineServiceContract<McpSkillProvider>()(MCP_SKILLS_SERVICE, {
  scope: 'session',
  description: 'Discovered repository and domain skills offered to remote MCP clients, filtered by selected domains.',
});

/** Explicit remote provider, never a projection of the local resource registry. */
export function createMcpSkillProvider(
  groups: readonly ServerSkillGroup[],
  fs: FileSystem,
  signal: AbortSignal,
): McpSkillProvider {
  return {
    list(remote) {
      signal.throwIfAborted();
      remote.signal.throwIfAborted();
      const domains = remote.selection.read().domains;
      const skills = new Map<string, PoMcpSkill>();
      for (const group of groups) {
        if (group.domains !== undefined && !group.domains.some((domain) => domains.includes(domain))) continue;
        for (const skill of group.skills) {
          // Retain name precedence defensively for remote providers.
          if (skills.has(skill.name)) continue;
          skills.set(skill.name, {
            name: skill.name,
            description: skill.description,
            async read() {
              const readSignal = AbortSignal.any([signal, remote.signal]);
              readSignal.throwIfAborted();
              const text = getOrThrow(
                await fs.readTextFile(skill.filePath, withAbortSignal(readSignal, BACKGROUND_CONTEXT)),
              );
              readSignal.throwIfAborted();
              return text;
            },
          });
        }
      }
      return [...skills.values()];
    },
  };
}

export function bindMcpSkills(context: PoMcpPluginContext): readonly PoMcpSkill[] {
  const provider = context.services.get<McpSkillProvider>(MCP_SKILLS_SERVICE);
  if (!provider) throw new Error('Discovered MCP skills are unavailable.');
  return provider.list(context);
}
