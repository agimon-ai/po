import { defineExtension } from '@agimon-ai/po-agent';

import { SubagentAnchorTask } from './tasks';

/** Installed in every Harness so a live anchor's definition resolves after a restart. */
export const SubagentsExtension = defineExtension({ name: 'po.subagents', tasks: [SubagentAnchorTask] });
