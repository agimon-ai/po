import type { WebTemplateFile } from '@agimon-ai/po-core/web';

import { DesktopDashboard } from '../_components/DesktopDashboard';
import { DesktopLayoutPreview } from '../_components/DesktopLayoutPreview';

const translateCopy: NonNullable<WebTemplateFile['translateCopy']> = (t) => ({
  label: t('templateDesktop.layout.label', 'Desktop'),
  description: t(
    'templateDesktop.layout.description',
    'Po as a calm desktop: sessions in floating windows, a Po menu, and Activity widgets you choose.',
  ),
  platformNote: t('templateDesktop.layout.platformNote', 'Desktop is for computers. Your phone uses Elegant.'),
});

export const desktopTemplate = {
  ...translateCopy((_key, fallback) => fallback),
  translateCopy,
  contractVersion: 3,
  app: DesktopDashboard,
  preview: DesktopLayoutPreview,
} satisfies WebTemplateFile;
