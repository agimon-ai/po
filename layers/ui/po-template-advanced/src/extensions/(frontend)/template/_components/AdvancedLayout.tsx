import { PO_REGIONS, t } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';

import type { LayoutProps } from '../_types/layout';
import { AdvancedAddWorkspaceDialog } from './AdvancedAddWorkspaceDialog';
import { AdvancedRail } from './AdvancedRail';

/** This application's full cockpit frame, with each view mounted once. */
export function AdvancedLayout({
  view,
  slots,
  rail,
  navigationOpen,
  desktopActivityOpen,
  mobileActivityOpen,
  onNavigationOpenChange,
  onDesktopActivityOpenChange,
  onMobileActivityOpenChange,
}: LayoutProps) {
  // Hook-free so tests can call it directly: plain `t` reads the language at render, and the conversation
  // above subscribes with useT, so a language change renders this frame again.
  const { scrollRef } = rail;
  const conversation = view === 'conversation' || view === 'welcome';
  const activityDockClass = mobileActivityOpen
    ? desktopActivityOpen
      ? 'fixed inset-y-0 right-0 z-40 flex max-lg:[--po-backdrop-wash:100%] lg:static lg:z-auto'
      : 'fixed inset-y-0 right-0 z-40 flex [--po-backdrop-wash:100%] lg:hidden'
    : desktopActivityOpen
      ? 'hidden lg:flex'
      : 'hidden';

  return (
    // A backdrop shows through the regions below unblurred; the theme's wash alone keeps text readable.
    <div className="relative flex h-full min-w-0 overflow-hidden [--po-backdrop-blur:0px]">
      <aside
        ref={scrollRef}
        data-testid="session-rail-panel"
        data-po-region={PO_REGIONS.rail}
        className={`fixed inset-y-0 left-0 z-40 flex w-[min(320px,calc(100vw-48px))] shrink-0 flex-col overflow-y-auto border-r border-po-border-soft bg-po-rail transition-transform max-md:[--po-backdrop-wash:100%] md:visible md:static md:z-auto md:w-[320px] md:translate-x-0 ${navigationOpen ? 'visible translate-x-0' : 'invisible -translate-x-full'}`}
      >
        <AdvancedRail rail={rail} onClose={() => onNavigationOpenChange(false)} />
      </aside>
      {navigationOpen ? (
        <Button
          variant="ghost"
          data-testid="mobile-drawer-backdrop"
          aria-label={t('templateAdvanced.rail.hideSessions', 'Hide sessions')}
          className="fixed inset-0 z-30 h-auto w-auto rounded-none bg-black/55 p-0 hover:bg-black/55 md:hidden"
          onClick={() => onNavigationOpenChange(false)}
        />
      ) : null}
      <main
        data-po-region={PO_REGIONS.content}
        // From md the rail is always there, under the window buttons, so the top bar needs no room for them.
        className="flex min-w-0 flex-1 flex-col overflow-hidden md:[--po-window-inset-left:0px]"
      >
        {slots.header({ navigationToggle: 'mobile', activityToggle: 'mobile' })}
        {slots.notices}
        <div
          data-testid="template-content"
          className={
            conversation
              ? 'flex min-h-0 w-full flex-1 flex-col overflow-hidden'
              : 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden'
          }
        >
          {slots.content}
          {/* The composer and selection bar share the transcript's 960px column, so every edge lines up. */}
          {conversation && (slots.composer != null || slots.controls != null) ? (
            <div
              data-testid="template-column"
              className="shrink-0 px-[max(0.75rem,calc((100%-min(100%-1.5rem,960px))/2))]"
            >
              {slots.composer}
              {slots.controls}
            </div>
          ) : (
            <>
              {slots.composer}
              {slots.controls}
            </>
          )}
        </div>
      </main>
      {slots.activity == null ? null : desktopActivityOpen || mobileActivityOpen ? (
        <div data-po-region={PO_REGIONS.activity} className={activityDockClass}>
          {slots.activity}
        </div>
      ) : (
        <Button
          variant="ghost"
          data-testid="activity-show"
          title={t('templateAdvanced.layout.showActivity', 'Show activity')}
          onClick={() => onDesktopActivityOpenChange(true)}
          className="hidden h-auto shrink-0 rounded-none border-l border-po-border-soft bg-po-rail px-2 py-3 font-semibold text-po-dim hover:bg-po-panel hover:text-po-hi [writing-mode:vertical-rl] lg:flex"
        >
          {t('templateAdvanced.layout.activity', 'Activity')}
        </Button>
      )}
      {mobileActivityOpen ? (
        <Button
          variant="ghost"
          data-testid="mobile-activity-backdrop"
          aria-label={t('templateAdvanced.layout.hideActivity', 'Hide activity')}
          className="fixed inset-0 z-30 h-auto w-auto rounded-none bg-black/55 p-0 hover:bg-black/55 lg:hidden"
          onClick={() => onMobileActivityOpenChange(false)}
        />
      ) : null}
      {rail.addWorkspace ? (
        <AdvancedAddWorkspaceDialog suggestedPaths={rail.addWorkspace.suggestedPaths} actions={rail.actions} />
      ) : null}
    </div>
  );
}
