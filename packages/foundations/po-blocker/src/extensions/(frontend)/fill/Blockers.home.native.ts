import { defineFill } from '@agimon-ai/po-core/native';
export default defineFill({
  data: {
    version: 1,
    label: 'Blockers',
    translateLabel: (t: (key: string, fallback: string) => string) => t('blocker.home.title', 'Blockers'),
    source: 'blockers',
  },
});
