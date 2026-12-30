import { templatePreviews } from '@agimon-ai/po-web-dashboard/views';

export function DesktopLayoutPreview() {
  return (
    <img className="size-full object-cover" alt="" loading="lazy" decoding="async" src={templatePreviews.desktop} />
  );
}
