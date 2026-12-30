import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
// @scaffold-generated
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'help-how-to-remote',
  description:
    'Use @agimon-ai/po-remote: Remote access gateway for a Po host: the tunnel, pairing, device trust, passkey step-up, the dev proxy and host federation.',
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-remote/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-remote/SKILL.md'),
}));
