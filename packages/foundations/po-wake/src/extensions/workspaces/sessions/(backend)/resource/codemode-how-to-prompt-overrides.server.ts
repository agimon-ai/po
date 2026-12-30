import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

const SKILL_PATH = 'src/prompts/codemode-how-to-prompt-overrides/SKILL.md';

/** prompts is read-only in every session; promptAdmin writes need Help mode and owner approval. */
export default definePackageResource((resources) => ({
  name: 'codemode-how-to-prompt-overrides',
  description:
    'Read background model prompts and their host or workspace overrides through prompts, validate strict Liquid templates, and in Help mode propose or reset overrides through promptAdmin with owner approval.',
  pinned: true,
  kind: 'skill' as const,
  relations: [{ kind: 'references' as const, skill: 'codemode-how-to-model-tiers' }],
  path: resources.path(import.meta.url, SKILL_PATH),
  read: () => resources.read(import.meta.url, SKILL_PATH),
}));
