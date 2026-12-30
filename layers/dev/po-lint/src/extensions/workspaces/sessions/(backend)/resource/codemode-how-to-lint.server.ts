import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

const skillFile = 'src/prompts/codemode-how-to-lint/SKILL.md';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-lint',
  description:
    "Check code against the repository's architecture rules: read the patterns that apply to a file, run preflight or full reviews, and see which edits still await review. Use before editing governed files, after changing files through bash or exec, or when asked to lint or review architecture.",
  kind: 'skill' as const,
  pinned: true,
  path: resources.path(import.meta.url, skillFile),
  read: () => resources.read(import.meta.url, skillFile),
}));
