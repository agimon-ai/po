import { PO_REGIONS, t } from '@agimon-ai/po-core/web';
import { DockedSheet } from '@agimon-ai/po-web-dashboard/views';

import type { LayoutProps } from '../_types/layout';
import { ElegantAddWorkspaceDialog } from './ElegantAddWorkspaceDialog';
import { ElegantRail } from './ElegantRail';

/** A conversation-first frame, with the same host capabilities available on demand. */
export function ElegantLayout({
  view,
  slots,
  rail,
  navigationOpen,
  desktopActivityOpen,
  mobileActivityOpen,
  onNavigationOpenChange,
}: LayoutProps) {
  // Hook-free so tests can call it directly: plain `t` reads the language at render, and the conversation
  // above subscribes with useT, so a language change renders this frame again.
  const conversation = view === 'conversation' || view === 'welcome';
  // A wide screen follows the remembered dock choice; a phone opens it only on request.
  const activityOpen = desktopActivityOpen || mobileActivityOpen;
  // Everything waiting on the person across sessions, shown on the sessions button while the rail is collapsed.
  const waiting = rail.workspaces
    .flatMap((workspace) => workspace.sessions)
    .reduce((count, session) => count + (session.waitingCount ?? (session.awaitingInput ? 1 : 0)), 0);
  // Sessions the rail shows as running, background work included, so the button and the rows agree.
  const running = rail.workspaces
    .flatMap((workspace) => workspace.sessions)
    .filter((session) => session.running ?? session.status.startsWith('running')).length;
  return (
    // With a person's backdrop installed the frame clears, and each region below lets it show through, unblurred.
    <div className="relative flex h-full min-w-0 overflow-hidden bg-po-bg [--po-avatar-indent:3.5rem] [--po-col-width:clamp(896px,75%,1152px)] [--po-backdrop-blur:0px] [[data-po-backdrop]_&]:bg-transparent">
      <DockedSheet
        side="left"
        open={navigationOpen}
        label={t('templateElegant.layout.sessions', 'Sessions')}
        defaultWidth={320}
        minWidth={256}
        maxWidth={520}
        testId="session-rail-panel"
        region="rail"
      >
        <ElegantRail rail={rail} onClose={() => onNavigationOpenChange(false)} />
      </DockedSheet>
      {/* The column holds the header too, so a docked sheet takes the full height and shifts the top bar with it. */}
      <div
        data-po-region={PO_REGIONS.content}
        // With the rail open the window buttons sit over the rail, so the top bar needs no room for them.
        className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${navigationOpen ? '[--po-window-inset-left:0px]' : ''}`}
      >
        {slots.header({
          navigationToggle: 'always',
          // While Activity is docked open its own close sits right there, so the top bar's toggle steps aside.
          activityToggle: activityOpen ? 'mobile' : 'always',
          sessionsOpen: navigationOpen,
          sessionsBadge: navigationOpen ? 0 : waiting,
          // One badge on a 36px button: a session waiting on the person outranks the running count.
          sessionsRunning: !navigationOpen && waiting > 0 ? 0 : running,
        })}
        {slots.notices}
        <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <div data-testid="template-content" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {/* The transcript scrolls edge to edge so its scrollbar sits at the window edge; it centres its own column. */}
            {conversation ? (
              <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">{slots.content}</div>
            ) : (
              slots.content
            )}
            <div
              className={
                conversation ? 'w-full shrink-0 px-[max(1rem,calc((100%-var(--po-col-width))/2))]' : 'shrink-0'
              }
            >
              {slots.composer == null ? null : <div className="mb-2 sm:mb-4">{slots.composer}</div>}
              {slots.controls == null ? null : (
                <details className="px-3 pb-3 text-sm text-po-dim">
                  <summary
                    data-testid="template-controls-toggle"
                    className="cursor-pointer rounded-sm px-1 py-1 focus-visible:outline focus-visible:outline-po-blue"
                  >
                    {t('templateElegant.layout.sessionControls', 'Session controls')}
                  </summary>
                  {slots.controls}
                </details>
              )}
            </div>
          </div>
        </main>
      </div>
      {slots.sheet}
      {/* Activity slides out on the right and narrows the column, like the sessions rail does on the left. */}
      {slots.activity == null ? null : (
        <DockedSheet
          side="right"
          open={activityOpen}
          label={t('templateElegant.layout.activity', 'Activity')}
          defaultWidth={360}
          minWidth={360}
          maxWidth={360}
          fixed
          testId="activity-sheet"
          region="activity"
        >
          {/* A row that fills the sheet, so the host's dock stretches to its height and scrolls its own list. */}
          <div className="flex min-h-0 flex-1">{slots.activity}</div>
        </DockedSheet>
      )}
      {rail.addWorkspace ? (
        <ElegantAddWorkspaceDialog suggestedPaths={rail.addWorkspace.suggestedPaths} actions={rail.actions} />
      ) : null}
    </div>
  );
}
