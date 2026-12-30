import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

const PATH = 'src/prompts/help-how-to-video-editor/SKILL.md';

export default definePackageResource((resources) => ({
  name: 'help-how-to-video-editor',
  description: 'Maintain the HyperFrames video-editor scope service, Studio lifecycle and Author integration.',
  kind: 'skill' as const,
  when: PO_HELP_WHEN,
  path: resources.path(import.meta.url, PATH),
  read: () => resources.read(import.meta.url, PATH),
}));
