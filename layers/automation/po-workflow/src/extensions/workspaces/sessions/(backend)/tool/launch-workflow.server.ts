import { defineContribution } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { LAUNCH_WORKFLOW_TOOL_NAME } from '../../../../../constants/workflow';
import sessionRoot from '../root.server';

/** Optional: present only when this session's runtime offers it. */
export default defineContribution(
  Effect.map(sessionRoot.tag, (root) => root.tools?.find(({ name }) => name === LAUNCH_WORKFLOW_TOOL_NAME)),
);
