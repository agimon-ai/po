import { defineFill } from '@agimon-ai/po-core/native';
export default defineFill({
  data: {
    version: 1,
    label: 'Team health',
    translateLabel: (t: (key: string, fallback: string) => string) => t('intelligence.health.title', 'Team health'),
    source: 'operational-health',
  },
});
