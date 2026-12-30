import type { PoHeadlessCommand, PoHeadlessCondition } from '@agimon-ai/po-core/headless';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Skill } from '@earendil-works/pi-coding-agent';

import { expandDeferredSkillCommand, type DeferredSkillSnapshot } from '../../../../../services/deferredSkills';
import type { ServerSkillGroup } from '../../../../../services/serverInventory';
import { groupConditions } from '../../../../../services/serverInventory/grouping';
import { SKILL_COMMAND_PREFIX, SKILL_INVOCATION_PREFIX, SKILLS_COMMAND } from '../../../../../types/skills';

/**
 * One command per skill, gated by whatever activates that skill.
 *
 * Expansion always reads the full inventory, not the group: a command is only
 * dispatchable while its condition holds, so by the time one runs its skill is
 * active, and looking it up in the union keeps one lookup table instead of one
 * per domain.
 */
function skillCommand(
  skill: Skill,
  when: PoHeadlessCondition | undefined,
  inventory: DeferredSkillSnapshot,
  fs: FileSystem | undefined,
): PoHeadlessCommand {
  return {
    ...(when === undefined ? {} : { when }),
    name: `${SKILL_COMMAND_PREFIX}${skill.name}`,
    description: skill.description,
    execute: async (args, execution) => {
      const text = `${SKILL_INVOCATION_PREFIX}${skill.name}${args ? ` ${args}` : ''}`;
      const expanded = await expandDeferredSkillCommand(text, inventory.skills, fs);
      if (expanded === text) throw new Error(`Skill '${skill.name}' is no longer readable.`);
      await admit(execution.session, expanded);
    },
  };
}

/**
 * The dispatching prompt acks when this command returns, so awaiting the whole
 * turn (session.prompt) kept the composer draft until the run ended.
 */
function admit(session: Parameters<PoHeadlessCommand['execute']>[1]['session'], text: string): Promise<void> {
  return session.admitPrompt ? session.admitPrompt(text, 'prompt', 'operator') : session.prompt(text);
}
export function createSkillCommands(
  inventory: DeferredSkillSnapshot,
  catalog: string,
  groups: readonly ServerSkillGroup[],
  fs?: FileSystem,
  t: (key: string, fallback: string) => string = (_key, fallback) => fallback,
): readonly PoHeadlessCommand[] {
  return [
    {
      name: SKILLS_COMMAND,
      description: 'List discovered skills or invoke one by name.',
      async execute(args, execution) {
        const requested = args.trim();
        if (requested) {
          await admit(
            execution.session,
            await expandDeferredSkillCommand(`${SKILL_INVOCATION_PREFIX}${requested}`, inventory.skills, fs),
          );
          return;
        }
        await execution.client.notify({
          title: t('skill.notification.catalog', 'Po skills'),
          localization: { title: { key: 'skill.notification.catalog', fallback: 'Po skills' } },
          body: catalog,
          level: 'info',
        });
      },
    },
    ...groups.flatMap((group) =>
      groupConditions(group).flatMap((when) => group.skills.map((skill) => skillCommand(skill, when, inventory, fs))),
    ),
  ];
}
