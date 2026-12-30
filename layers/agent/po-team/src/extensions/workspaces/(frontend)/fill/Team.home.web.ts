import { defineFill } from '@agimon-ai/po-core/web';
import { UsersIcon } from '@agimon-ai/po-web-components';

export default defineFill({
  data: {
    version: 1,
    label: 'Team',
    translateLabel: (t: (key: string, fallback: string) => string) => t('team.home.label', 'Team'),
    source: 'subagent_runs',
    destination: 'agents',
    icon: UsersIcon,
  },
});
