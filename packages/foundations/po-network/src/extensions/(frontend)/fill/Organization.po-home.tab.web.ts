import { defineFill, t } from '@agimon-ai/po-core/web';

export default defineFill({
  slot: 'po-home.tab',
  id: 'organization',
  order: 10,
  data: {
    version: 1,
    get title() {
      return t('session.home.organization', 'Organization chart');
    },
  },
});
