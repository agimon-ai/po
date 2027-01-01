import { defineFill, t } from '@agimon-ai/po-core/web';

import { OrganizationTile } from './_components/OrganizationTile';

/** Web only: the phone opens its organization chart as a page of its own. */
export default defineFill({
  slot: 'po-home.grid',
  id: 'organization',
  order: 10,
  data: {
    version: 1,
    get title() {
      return t('session.home.organization', 'Organization chart');
    },
    size: 'large',
    tab: 'sessions.organization',
  },
  component: OrganizationTile,
});
