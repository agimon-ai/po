import { defineFill } from '@agimon-ai/po-core/native';
import { UsersIcon } from '@agimon-ai/po-native-components';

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
