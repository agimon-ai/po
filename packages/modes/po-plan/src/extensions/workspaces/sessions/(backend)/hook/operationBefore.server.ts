import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook<'operation_before', never, typeof root.tag.Identifier>(
  Effect.map(root.tag, (value) => ({
    ...value.hooks[3],
    name: 'guard-plan-codemode-operations',
    stage: 'guard',
    description:
      'While Plan is selected, block mutations outside the session temporary folder (and block all writes when unavailable) across write/edit tools and code-mode operations; also block when reading selection throws.',
  })),
);
