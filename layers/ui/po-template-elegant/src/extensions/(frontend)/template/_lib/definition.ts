import type { WebTemplateFile } from '@agimon-ai/po-core/web';

import { ElegantDashboard } from '../_components/ElegantDashboard';
import { ElegantLayoutPreview } from '../_components/ElegantLayoutPreview';

const translateCopy: NonNullable<WebTemplateFile['translateCopy']> = (t) => ({
  label: t('templateElegant.layout.label', 'Elegant'),
  description: t(
    'templateElegant.layout.description',
    'A focused conversation with collapsible navigation, session controls, and activity.',
  ),
});

export const elegantTemplate = {
  ...translateCopy((_key, fallback) => fallback),
  translateCopy,
  contractVersion: 3,
  app: ElegantDashboard,
  preview: ElegantLayoutPreview,
} satisfies WebTemplateFile;
