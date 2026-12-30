import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

import {
  SCAFFOLD_SKILL_DESCRIPTION,
  SCAFFOLD_SKILL_FILE,
  SCAFFOLD_SKILL_NAME,
} from '../../../../../constants/scaffold';

export default definePackageResource((resources) => ({
  name: SCAFFOLD_SKILL_NAME,
  description: SCAFFOLD_SKILL_DESCRIPTION,
  kind: 'skill' as const,
  pinned: true,
  path: resources.path(import.meta.url, SCAFFOLD_SKILL_FILE),
  read: () => resources.read(import.meta.url, SCAFFOLD_SKILL_FILE),
}));
