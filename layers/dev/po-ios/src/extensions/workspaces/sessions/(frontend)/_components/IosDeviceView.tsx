import { useT } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

export function IosDeviceView({
  name,
  status,
  note,
  frame,
  controls,
  onClose,
}: {
  name: string;
  status: string;
  note?: string;
  frame: ReactNode;
  controls?: ReactNode;
  onClose?: () => void;
}) {
  const t = useT();
  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-po-bg text-base text-po-text">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-po-border bg-po-panel px-4 py-3">
        <div>
          <h2 className="font-semibold text-po-hi">{name}</h2>
          <p className="text-sm text-po-dim">
            {t('ios.ui.viewOnlyText', 'View only ·')} {status}
          </p>
        </div>
        {onClose && (
          <Button size="sm" variant="outline" onClick={onClose}>
            {t('ios.ui.closeView', 'Close view')}
          </Button>
        )}
      </div>
      <div className="flex min-h-0 flex-1 flex-col items-center gap-3 overflow-auto bg-po-deep p-4">
        {note && (
          <p role="status" className="max-w-lg text-center text-sm text-po-dim">
            {note}
          </p>
        )}
        {frame}
        {controls}
      </div>
    </div>
  );
}
