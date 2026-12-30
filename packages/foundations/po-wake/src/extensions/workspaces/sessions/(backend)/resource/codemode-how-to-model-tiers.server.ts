import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

const SKILL_PATH = 'src/prompts/codemode-how-to-model-tiers/SKILL.md';

/** modelTiers is read-only in every session; modelTierAdmin writes need Help mode and host owner approval. */
export default definePackageResource((resources) => ({
  name: 'codemode-how-to-model-tiers',
  description:
    "Read the host's background model tiers (fast, standard, strong) and which models are cooling down after a failure through modelTiers, and replace the tiers in Help mode through modelTierAdmin with host owner approval.",
  pinned: true,
  kind: 'skill' as const,
  relations: [
    { kind: 'references' as const, skill: 'codemode-how-to-wake-admin' },
    { kind: 'references' as const, skill: 'codemode-how-to-goal' },
    { kind: 'references' as const, skill: 'codemode-how-to-prompt-overrides' },
  ],
  path: resources.path(import.meta.url, SKILL_PATH),
  read: () => resources.read(import.meta.url, SKILL_PATH),
}));
