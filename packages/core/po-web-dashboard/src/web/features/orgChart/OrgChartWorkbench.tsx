import { useT } from '@agimon-ai/po-core/web';
import { Panel, Sheet, SheetContent, SheetTitle } from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

import { useMediaQuery } from '../../lib/useMediaQuery';

export interface OrgChartWorkbenchProps {
  canvas: ReactNode;
  /** The Decision Control Inspector for the selected seat; absent when nothing is selected. */
  inspector?: ReactNode;
  /** The selected seat's name, titling the bottom sheet. */
  inspectorTitle?: string;
  onCloseInspector: () => void;
}

/**
 * Canvas beside a docked inspector from 1024px up, so the person keeps the hierarchy in view while clicking
 * across assistants; below that the inspector opens as a bottom sheet over the canvas.
 */
export function OrgChartWorkbench({ canvas, inspector, inspectorTitle, onCloseInspector }: OrgChartWorkbenchProps) {
  const t = useT();
  const docked = useMediaQuery('(min-width: 1024px)');
  if (docked && !inspector) return <div className="min-w-0">{canvas}</div>;
  if (docked)
    return (
      <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="min-w-0">{canvas}</div>

        <Panel
          aria-label={t('webDashboard.orgChart.inspector.label', 'Decision controls')}
          className="max-h-[calc(100vh-8rem)] min-w-0 overflow-y-auto border-l border-po-border-soft"
        >
          {inspector}
        </Panel>
      </div>
    );
  return (
    <>
      {canvas}
      <Sheet open={inspector !== undefined} onOpenChange={(open) => (open ? undefined : onCloseInspector())}>
        <SheetContent side="bottom" className="max-h-[85vh]">
          {/* The inspector carries its own name and close control; the title only names the dialog. */}
          <SheetTitle className="sr-only">
            {inspectorTitle ?? t('webDashboard.orgChart.inspector.label', 'Decision controls')}
          </SheetTitle>
          <div className="min-h-0 overflow-y-auto">{inspector}</div>
        </SheetContent>
      </Sheet>
    </>
  );
}
