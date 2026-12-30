import { activityGroupSlot } from '@agimon-ai/po-core/web';
import { Button, Sheet, SheetContent, SheetDescription, SheetTitle } from '@agimon-ai/po-web-components';
import { sessionDisplayName, sessionsStore } from '@agimon-ai/po-web-dashboard';
import { PluginSurface } from '@agimon-ai/po-web-dashboard/views';
import { useStore } from '@tanstack/react-store';
import { useState } from 'react';

import { restoreDrawer } from '../_domain/floor';

export function PhoneApprovalSheet({
  sessionId,
  onClose,
  onOpenSession,
  trigger,
}: {
  sessionId: string;
  onClose: () => void;
  onOpenSession: (id: string) => void;
  trigger?: HTMLElement;
}) {
  const name = useStore(sessionsStore, (state) => {
    const summary = state.byId[sessionId]?.summary;
    return summary && sessionDisplayName(summary);
  });
  const [checkpoint] = useState(() => {
    const origin = trigger ?? document.activeElement;
    const monitor = origin?.closest('[data-studio-monitor]');
    const selector = monitor ? '[data-studio-monitor]' : '[data-studio-roster]';
    return {
      origin: origin instanceof HTMLElement ? origin : undefined,
      route: window.location.href,
      scrollTop: document.querySelector(selector)?.scrollTop ?? 0,
      triggerId: origin?.id ?? '',
      selector,
      heading: monitor ? 'studio-monitor-heading' : 'studio-roster-heading',
    };
  });
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent
        side="bottom"
        className="gap-3 overflow-y-auto bg-po-panel px-4 pb-4 text-po-hi md:bottom-10 md:max-w-lg [&_button]:min-h-11"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (window.location.href !== checkpoint.route) return;
          const { triggerId } = checkpoint;
          const saved = restoreDrawer(
            checkpoint,
            new Set(document.getElementById(triggerId) ? [triggerId] : []),
            checkpoint.heading,
          );
          const list = document.querySelector(checkpoint.selector);
          if (list) list.scrollTop = saved.scrollTop;
          const target = checkpoint.origin?.isConnected
            ? checkpoint.origin
            : (document.getElementById(saved.focusId) ??
              document.querySelector<HTMLElement>('[data-studio-crew]') ??
              document.querySelector<HTMLElement>('[data-studio-home]'));
          target?.focus({ preventScroll: true });
        }}
      >
        <SheetTitle>Session queue</SheetTitle>
        <SheetDescription>{name ?? 'Session unavailable'}</SheetDescription>
        <div className="peer grid gap-3 empty:hidden">
          <PluginSurface slot={activityGroupSlot('approval')} sessionId={sessionId} />
        </div>
        <div className="hidden gap-3 peer-empty:grid">
          <p>Approval details unavailable here</p>
        </div>
        {name !== undefined && (
          <Button
            variant="link"
            onClick={() => {
              onClose();
              onOpenSession(sessionId);
            }}
          >
            Open session
          </Button>
        )}
        <Button variant="ghost" onClick={onClose}>
          Close (decide later)
        </Button>
      </SheetContent>
    </Sheet>
  );
}
