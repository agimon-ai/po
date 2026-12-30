import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

import {
  SCAFFOLD_AUTHOR_SKILL_DESCRIPTION,
  SCAFFOLD_AUTHOR_SKILL_FILE,
  SCAFFOLD_AUTHOR_SKILL_NAME,
} from '../../../../../constants/scaffold';

/** The scaffoldAuthor namespace is offered only in Help mode, so its guide is too. */
export default definePackageResource((resources) => ({
  name: SCAFFOLD_AUTHOR_SKILL_NAME,
  description: SCAFFOLD_AUTHOR_SKILL_DESCRIPTION,
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  pinned: true,
  path: resources.path(import.meta.url, SCAFFOLD_AUTHOR_SKILL_FILE),
  read: () => resources.read(import.meta.url, SCAFFOLD_AUTHOR_SKILL_FILE),
}));
