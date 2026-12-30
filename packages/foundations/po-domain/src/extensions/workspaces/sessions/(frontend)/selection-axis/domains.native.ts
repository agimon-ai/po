import { defineSelectionAxis } from '@agimon-ai/po-core/native';

export default defineSelectionAxis({
  name: 'domains',
  command: 'domains',
  statusKey: 'po-domain',
  emptyLabel: 'no domains',
  translateEmptyLabel: (t) => t('domain.ui.noDomains', 'no domains'),
  multi: true,
  order: 20,
});
