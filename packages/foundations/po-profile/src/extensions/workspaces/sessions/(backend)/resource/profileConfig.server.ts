import { defineContribution } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { previewSelectedPersona, readSelectedPersona } from '../_lib/profileServer';
import sessionRoot from '../root.server';

export default defineContribution(
  Effect.map(sessionRoot.tag, (root) => ({
    name: 'po/profile-config',
    kind: 'context' as const,
    required: true as const,
    read: (execution: Parameters<typeof readSelectedPersona>[0]) => readSelectedPersona(execution, root),
    preview: (execution: Parameters<typeof previewSelectedPersona>[0]) =>
      previewSelectedPersona(
        execution,
        { path: root.path, fs: root.fs, homeDirectory: root.hostHomeDirectory },
        root.sources,
      ),
  })),
);
