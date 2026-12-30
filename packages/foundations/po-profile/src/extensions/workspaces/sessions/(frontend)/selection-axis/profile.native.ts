import { defineSelectionAxis } from '@agimon-ai/po-core/native';

export default defineSelectionAxis({
  name: 'profile',
  command: 'profile',
  statusKey: 'po-profile',
  emptyLabel: 'None',
  translateEmptyLabel: (t) => t('profile.ui.none', 'None'),
  order: 10,
});
