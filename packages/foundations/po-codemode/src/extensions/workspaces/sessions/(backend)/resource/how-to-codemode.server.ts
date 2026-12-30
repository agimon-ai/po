// @scaffold-generated
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'how-to-codemode',
  description:
    'Use exec for loops, chained calls and long workflows across namespaces. Before rebuilding a repeated procedure, search saved scripts with discover and verify before import. Describe purpose, inputs and effects in a leading doc comment.',
  pinned: true,
  kind: 'skill' as const,
  relations: [
    { kind: 'references' as const, skill: 'help-how-to-tool', evidence: 'declared' as const, conditional: true },
  ],
  path: resources.path(import.meta.url, 'src/prompts/how-to-codemode/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/how-to-codemode/SKILL.md'),
}));
