import type { WebTemplateFile } from '@agimon-ai/po-core/web';

import { StudioDashboard } from '../_components/StudioDashboard';
import { StudioLayoutPreview } from '../_components/StudioLayoutPreview';

const translateCopy: NonNullable<WebTemplateFile['translateCopy']> = (t) => ({
  label: t('template3d.layout.label', 'Outback'),
  description: t(
    'template3d.layout.description',
    'Meet your assistants around a campfire in a full-screen 3D landscape.',
  ),
  platformNote: t(
    'template3d.layout.platformNote',
    'Outback requires WebGL2 in this browser. Your phone app keeps its current layout.',
  ),
});

export const studioTemplate = {
  ...translateCopy((_key, fallback) => fallback),
  translateCopy,
  contractVersion: 3,
  graphics: 'webgl2-v1',
  workspaceFallback: true,
  app: StudioDashboard,
  preview: StudioLayoutPreview,
} satisfies WebTemplateFile;
