/** The Leader Space group both of this package's bindings hang from. */
import type { LeaderKeyContribution } from '@agimon-ai/po-core/web';

export const AGENTS_GROUP: LeaderKeyContribution = {
  key: 'a',
  label: 'agents',
  detail: 'subagent resources and runs',
  translateLabel: (t) => t('team.leader.agents', 'agents'),
  translateDetail: (t) => t('team.leader.agentsDetail', 'subagent resources and runs'),
};
