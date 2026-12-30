import type { LeaderContribution } from '@agimon-ai/po-ui/leader';

import { FILES_COMMAND, PACKAGE_SOURCE } from '../../constants/package';

export const FILE_EDIT_LEADER_CONTRIBUTION = {
  source: PACKAGE_SOURCE,
  bindings: [
    {
      id: 'editor.files',
      path: [
        { key: 'e', label: 'extension', detail: 'tools, skills and config', order: 50 },
        { key: 'f', label: 'files', detail: 'session edits' },
      ],
      command: { name: FILES_COMMAND },
    },
  ],
} as const satisfies LeaderContribution;
