import { PO_REGIONS, useT, type WebTemplateRail } from '@agimon-ai/po-core/web';
import { Button, Sheet, SheetContent, SheetHeader, SheetTitle } from '@agimon-ai/po-web-components';
import { setDockOpen, setDockTab } from '@agimon-ai/po-web-dashboard';
import { useBlocker } from '@tanstack/react-router';
import { useLayoutEffect, useRef, useState } from 'react';

import { PhoneApprovalSheet } from '../_activity/PhoneApprovalSheet';
import { StationMonitor } from '../_activity/StationMonitor';
import type { attentionTotals } from '../_domain/attention';
import type { RosterProps } from '../_views/StudioTwoDFloorView';
import { SessionsRoster } from './SessionsRoster';
import { StudioDock, type VoiceMode } from './StudioDock';

export interface VoiceRouting {
  voiceMode?: VoiceMode;
  onVoiceTarget?: (mode: VoiceMode, sessionId?: string) => void;
}
interface HudProps extends RosterProps, VoiceRouting {
  opening?: boolean;
  rail: WebTemplateRail;
  workspaceId: string | null;
  workspaceName: string;
  totals?: ReturnType<typeof attentionTotals>;
  recovery?: boolean;
  onHome: () => void;
  onMore: () => void;
  onCreate?: () => void;
  rosterOpen?: boolean;
  onRosterOpenChange?: (open: boolean) => void;
  onCoveredChange?: (covered: boolean) => void;
}

export function StudioHud({
  rail,
  workspaceId,
  workspaceName,
  onHome,
  onMore,
  onCreate,
  rosterOpen,
  onRosterOpenChange,
  onCoveredChange,
  voiceMode,
  onVoiceTarget,
  opening,
  ...roster
}: HudProps) {
  const t = useT();
  const [localOpen, setLocalOpen] = useState(false);
  const sessions = rosterOpen ?? localOpen;
  const [choice, setChoice] = useState<VoiceMode>();
  if (choice && (!sessions || roster.selectedId)) setChoice(undefined);
  const [monitor, setMonitor] = useState(false);
  const [queue, setQueue] = useState<{ sessionId: string; trigger: HTMLElement }>();
  const [pins, setPins] = useState(new Map<string | null, string[]>());
  const covered = sessions || monitor;
  const fallback = useRef('[data-studio-crew]');
  const travelling = useRef(false);
  const caller = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => onCoveredChange?.(covered), [covered, onCoveredChange]);
  function setSessions(open: boolean) {
    setLocalOpen(open);
    onRosterOpenChange?.(open);
  }
  function dismiss() {
    setChoice(undefined);
    setQueue(undefined);
    setMonitor(false);
    if (sessions) setSessions(false);
  }
  function select(id: string) {
    travelling.current = true;
    dismiss();
    roster.onSelect(id);
  }
  function review(sessionId: string, trigger: HTMLElement) {
    setQueue({ sessionId, trigger });
  }
  useBlocker({
    enableBeforeUnload: false,
    disabled: !covered,
    shouldBlockFn: ({ action }) => {
      if (action === 'BACK' && queue) setQueue(undefined);
      else dismiss();
      return action === 'BACK';
    },
  });
  const room = rail.workspaces.find((item) => item.id === workspaceId && item.kind !== 'session' && !item.legacy);
  const create =
    onCreate ??
    (room?.available
      ? () => rail.actions.createSession(room.id)
      : !workspaceId
        ? rail.actions.createGeneralSession
        : undefined);
  return (
    <>
      <StudioDock
        onHome={onHome}
        onMore={onMore}
        onCrew={() => setSessions(true)}
        onCreate={create}
        sessionId={roster.selectedId}
        opening={opening}
        voiceMode={voiceMode}
        onVoice={(mode) => {
          setChoice(mode);
          setSessions(true);
        }}
      />
      <Sheet
        open={covered}
        onOpenChange={(open) => {
          if (!open) dismiss();
        }}
      >
        <SheetContent
          data-po-region={PO_REGIONS.rail}
          aria-describedby={undefined}
          side="bottom"
          className="bottom-3 max-w-[calc(100vw-24px)] rounded-3xl border border-po-border/90 bg-po-panel/96 text-sm text-po-hi shadow-[inset_0_1px_0_rgba(255,255,255,0.09),0_20px_56px_rgba(6,8,14,0.46)] backdrop-blur-2xl md:inset-x-auto md:bottom-auto md:left-[4%] md:top-[9%] md:max-h-[81dvh] md:max-w-lg [&_[data-slot=sheet-handle]]:hidden"
          onOpenAutoFocus={(event) => {
            travelling.current = false;
            fallback.current = '[data-studio-crew]';
            caller.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            event.preventDefault();
            document.getElementById(sessions ? 'studio-roster-heading' : 'studio-monitor-heading')?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (travelling.current) return;
            const trigger = caller.current;
            (trigger?.isConnected && trigger !== document.body
              ? trigger
              : document.querySelector<HTMLElement>(fallback.current)
            )?.focus({ preventScroll: true });
          }}
        >
          <SheetHeader dismissible={false} className="h-auto gap-1 py-2">
            <div
              className="min-w-0 flex-1"
              id={sessions ? 'studio-roster-heading' : 'studio-monitor-heading'}
              tabIndex={-1}
            >
              {!sessions && <p className="truncate text-xs text-po-dim">{workspaceName}</p>}
              <SheetTitle>
                {choice
                  ? t('outback.voice.choose', 'Choose a session')
                  : sessions
                    ? t('outback.dock.sessions', 'Sessions')
                    : t('outback.dock.monitor', 'Workspace monitor')}
              </SheetTitle>
            </div>
            {sessions && !choice && (
              <Button
                variant="ghost"
                className="min-h-11"
                onClick={() => {
                  dismiss();
                  if (!roster.selectedId) return setMonitor(true);
                  setDockTab(roster.selectedId, 'activity');
                  setDockOpen(true);
                }}
              >
                {t('outback.dock.activity', 'Activity')}
              </Button>
            )}
            <Button variant="ghost" className="min-h-11" onClick={dismiss}>
              {t('outback.dock.back', 'Back')}
            </Button>
          </SheetHeader>
          {sessions ? (
            <SessionsRoster
              {...roster}
              rail={rail}
              workspaceId={workspaceId}
              dismiss={dismiss}
              onSelect={(id) => {
                if (choice) onVoiceTarget?.(choice, id);
                select(id);
              }}
              onReview={review}
              onCreate={
                create &&
                (() => {
                  dismiss();
                  create();
                  if (choice) onVoiceTarget?.(choice);
                })
              }
            />
          ) : (
            <StationMonitor
              workspaceId={workspaceId}
              selectedId={roster.selectedId}
              onSelect={select}
              onReview={review}
              pinned={pins.get(workspaceId) ?? []}
              setPins={(next) => setPins((current) => new Map(current).set(workspaceId, next))}
            />
          )}
        </SheetContent>
      </Sheet>
      {covered && queue && <PhoneApprovalSheet {...queue} onClose={() => setQueue(undefined)} onOpenSession={select} />}
    </>
  );
}
