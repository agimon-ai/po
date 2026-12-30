import type { WebTemplateFile } from '@agimon-ai/po-core/web';

import { AdvancedDashboard } from '../_components/AdvancedDashboard';
import { AdvancedLayoutPreview } from '../_components/AdvancedLayoutPreview';

const translateCopy: NonNullable<WebTemplateFile['translateCopy']> = (t) => ({
  label: t('templateAdvanced.layout.label', 'Advanced'),
  description: t(
    'templateAdvanced.layout.description',
    'The full cockpit with persistent session navigation and an activity dock.',
  ),
});

export const advancedTemplate = {
  ...translateCopy((_key, fallback) => fallback),
  translateCopy,
  contractVersion: 3,
  app: AdvancedDashboard,
  preview: AdvancedLayoutPreview,
} satisfies WebTemplateFile;
