import { PO_REGIONS, useT } from '@agimon-ai/po-core/web';
import {
  ArrowUpRightIcon,
  CloseIcon,
  ShrinkIcon,
  SlidersIcon,
  Button,
  Sheet,
  SheetContent,
  SheetTitle,
  SheetTrigger,
} from '@agimon-ai/po-web-components';
import {
  HOST_SLOTS,
  findTransientTab,
  transientTabsStore,
  usePluginSlotProps,
  webTabs,
  uiStore,
  setDockOpen,
  setDockTab,
  dockTabFor,
  consumePendingDestination,
  useComposerState,
  paletteStore,
  useActiveSession,
} from '@agimon-ai/po-web-dashboard';
import {
  ActivityDock,
  Composer,
  ConversationAside,
  DockConversation,
  SelectionBar,
  SessionSettings,
  PluginSurface,
  ConversationStripBar,
} from '@agimon-ai/po-web-dashboard/views';
import { useBlocker } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { DeskTabs } from './DeskTabs';
import { CampTurn, HudLines } from './HudLines';

interface DeskProps {
  id: string;
  name: string;
  recipient?: string;
  subtitle?: string;
  tabId?: string;
  onBack: () => void;
}

export function FocusedDeskPanel({ id, name, recipient = name, subtitle, tabId, onBack }: DeskProps) {
  const t = useT();
  const panel = useRef<HTMLElement>(null);
  const dialog = useActiveSession((state) => state.dialog);
  const dockRequested = useStore(uiStore, (state) => state.dockChosen && state.dockOpen);
  const transient = useStore(transientTabsStore, (state) => findTransientTab(state, id, tabId));
  const tab = (tabId === undefined ? undefined : webTabs(id).find((entry) => entry.id === tabId)) ?? transient;
  const slotProps = usePluginSlotProps(id);
  const target = tab === transient ? transient : undefined;

  const [actions, setActions] = useState(false);
  const [settings, setSettings] = useState(false);
  const settingsLabel = t('template3d.desk.settings', 'Session settings');
  const [editing, setEditing] = useState(false);
  const draft = useComposerState(id);
  const play = Boolean(
    editing || actions || draft.draft || draft.attachments.length || draft.pendingAttachments || draft.quotes?.length,
  );
  // Remember an actual Tools launch only, never a direct URL to the same tab.
  const gitOrigin = useRef<number | null>(null);
  const previousTab = useRef(tabId);
  const openTools = useCallback(() => {
    consumePendingDestination(id);
    setDockTab(id, 'activity');
    setDockOpen(true);
  }, [id]);
  const [expanded, setExpanded] = useState(false);
  const expandButton = useRef<HTMLButtonElement>(null);
  const [bounds, setBounds] = useState(() => ({
    width: globalThis.innerWidth ?? 390,
    height: globalThis.innerHeight ?? 844,
    top: 0,
    bottom: 0,
    obscured: 0,
  }));
  useLayoutEffect(() => {
    const stage = panel.current?.parentElement;
    if (!stage) return;
    const viewport = window.visualViewport;
    function measure() {
      if (!stage) return;
      const rect = stage.getBoundingClientRect();
      const top = Math.max(0, (viewport?.offsetTop ?? 0) - rect.top);
      const bottom = (viewport?.offsetTop ?? 0) + (viewport?.height ?? window.innerHeight);
      setBounds({
        bottom: parseFloat(getComputedStyle(stage).paddingBottom) || 0,
        obscured: Math.max(0, rect.bottom - bottom),
        width: rect.width,
        height: Math.max(0, Math.min(rect.bottom, bottom) - rect.top - top),
        top,
      });
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    viewport?.addEventListener('resize', measure);
    viewport?.addEventListener('scroll', measure);
    return () => {
      observer.disconnect();
      viewport?.removeEventListener('resize', measure);
      viewport?.removeEventListener('scroll', measure);
    };
  }, []);
  const compact = !expanded && !tabId;
  const phone = bounds.width < 850;
  const [toolsHidden, setToolsHidden] = useState(false);
  const docked = !compact && !phone && (!toolsHidden || dockRequested);
  const dockTab = useStore(uiStore, (state) => dockTabFor(state, id));
  const child = target?.presentation === 'childConversation';
  const aside = target?.composerAside && target.retainComposer && !child;
  const conversation = aside ? (
    <DockConversation
      label={target.label}
      renderTurn={CampTurn}
      composer={<Composer quiet composerContext={target.composerContext} />}
    />
  ) : undefined;
  const activity = dockRequested && !docked;
  const dockHeight = 84 + bounds.bottom;
  const chatSize = Math.min(440, Math.round(bounds.width * 0.39));
  const box = {
    left: 8,
    bottom: bounds.obscured + dockHeight + 6,
    right: phone || !compact ? 8 : undefined,
    width: phone || !compact ? undefined : chatSize - 16,
    top: compact ? undefined : bounds.top + 8,
    // The compact chat grows upwards and has no header of its own, so it stops below the window buttons.
    maxHeight: `max(0px, calc(${bounds.height - dockHeight - 14}px - ${compact ? 'var(--po-window-inset-top,0px)' : '0px'}))`,
  };
  const tools = t('template3d.desk.tools', 'Tools');
  useBlocker({
    enableBeforeUnload: false,
    disabled: !activity && !actions && (!expanded || !!tabId),
    shouldBlockFn: ({ action }) => {
      if (action !== 'BACK') return false;
      if (actions) panel.current?.querySelector<HTMLButtonElement>('[data-play-actions-open]')?.click();
      else if (activity) setDockOpen(false);
      else {
        setExpanded(false);
        expandButton.current?.focus();
      }
      return true;
    },
  });
  useLayoutEffect(() => {
    const returning = previousTab.current === 'git-worktrees' && !tabId && gitOrigin.current !== null;
    previousTab.current = tabId;
    if (returning) openTools();
    else {
      if (tabId !== 'git-worktrees') gitOrigin.current = null;
      panel.current?.focus({ preventScroll: true });
    }
  }, [id, tabId, openTools]);
  useEffect(() => {
    function escape(event: KeyboardEvent) {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        panel.current?.closest('[inert]') ||
        dialog ||
        actions ||
        activity ||
        paletteStore.state.open
      )
        return;
      if (
        document.querySelector(
          '[role=dialog],[role=alertdialog],[role=menu],[role=listbox],[data-state=open][aria-haspopup]',
        )
      )
        return;
      event.preventDefault();
      if (expanded && !tabId) {
        setExpanded(false);
        expandButton.current?.focus();
      } else onBack();
    }
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [actions, activity, dialog, expanded, onBack, tabId]);

  return (
    <section
      ref={panel}
      aria-label={t('template3d.desk.conversation', 'Conversation with {name}', { name: recipient })}
      tabIndex={-1}
      data-mode={play ? 'Play' : 'Stream'}
      data-studio-covered={!compact || undefined}
      data-studio-play={compact || undefined}
      style={box}
      className={
        'group/play absolute z-30 flex min-h-0 min-w-0 rounded-3xl text-po-hi focus-visible:outline-po-yellow ' +
        (compact
          ? 'bg-linear-to-b from-transparent via-po-panel/50 via-20% to-po-panel/78'
          : 'border border-po-border/90 bg-po-panel/95 shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_20px_56px_rgba(6,8,14,0.42)] backdrop-blur-2xl [--po-avatar-indent:3.5rem] [--po-col-width:clamp(896px,75%,1152px)]')
      }
    >
      <div
        className="relative flex min-h-0 min-w-0 flex-1 flex-col gap-1 overflow-y-auto rounded-3xl p-2.5"
        style={
          !compact && !tabId
            ? {
                paddingInline: docked
                  ? 'max(1rem, calc((100% - 360px - 1152px) / 2))'
                  : 'max(1rem, calc((100% - var(--po-col-width)) / 2))',
              }
            : undefined
        }
      >
        {!compact && <DeskTabs id={id} tabId={tabId} />}
        <ConversationStripBar className="w-full px-3">
          <PluginSurface slot={HOST_SLOTS.conversationStrip} sessionId={id} />
        </ConversationStripBar>
        {tabId && !tab ? (
          <div className="p-4">
            <output>{t('template3d.desk.unavailable', 'This tab is unavailable.')}</output>
            <Button onClick={onBack}>{t('template3d.desk.backSession', 'Back to session')}</Button>
          </div>
        ) : tab ? (
          <div
            className="@container flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
            data-plugin-panel
            data-po-plugin
          >
            {aside ? (
              <ConversationAside
                key={tab.id}
                narrow={phone}
                conversationShown={docked && dockTab === 'conversation'}
                onOpenRail={() => {
                  setToolsHidden(false);
                  setDockTab(id, 'conversation');
                }}
                conversation={conversation}
              >
                <tab.panel {...slotProps} />
              </ConversationAside>
            ) : (
              <tab.panel {...slotProps} />
            )}
            {tab.retainComposer && !child && !aside && (
              <div data-po-region={PO_REGIONS.composer} data-composer className="shrink-0">
                <Composer quiet inset="none" composerContext={target?.composerContext} />
              </div>
            )}
          </div>
        ) : (
          <>
            <HudLines key={id} compact={compact} />
            <div
              data-po-region={PO_REGIONS.composer}
              data-composer
              onFocus={() => setEditing(true)}
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) setEditing(false);
              }}
              className={
                compact
                  ? 'shrink-0 [&_textarea]:max-h-24 [&_textarea]:overflow-y-auto focus-within:[&_.rounded-r-3xl]:border-po-green focus-within:[&_.rounded-l-3xl]:border-po-green'
                  : 'min-w-0 shrink-0'
              }
            >
              <Composer
                composerActionsExternal
                quiet={!compact}
                toolbar={
                  compact ? undefined : (
                    <Sheet open={settings} onOpenChange={setSettings}>
                      <SheetTrigger asChild>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-md"
                          aria-label={settingsLabel}
                          title={settingsLabel}
                        >
                          <SlidersIcon aria-hidden className="size-4" />
                        </Button>
                      </SheetTrigger>
                      <SheetContent side="right" aria-describedby={undefined} className="p-0">
                        <SheetTitle className="sr-only">{settingsLabel}</SheetTitle>
                        <SessionSettings inSheet onClose={() => setSettings(false)} />
                      </SheetContent>
                    </Sheet>
                  )
                }
                hudRecipient={recipient}
                onHudActionsChange={setActions}
                play={compact}
                playControls={compact ? <SelectionBar /> : undefined}
                inset="none"
              />
            </div>
          </>
        )}
        <footer className="flex min-w-0 shrink-0 items-center group-has-[[data-play-actions-open]]/play:invisible [&>button]:h-11 [&>button]:min-w-11 [&>button]:shrink-0 [&>button]:rounded-full [&>button]:bg-transparent [&>button]:p-0 [&>button]:text-po-hi [&>button:hover]:text-po-yellow">
          {!tabId && (
            <div className="flex min-w-0 flex-wrap items-center empty:hidden [&_[data-voice-phase]]:size-11 [&_[data-voice-phase]]:rounded-full [&_[data-voice-phase=idle]]:text-po-hi">
              <PluginSurface
                key={id}
                slot={HOST_SLOTS.composerActions}
                sessionId={id}
                insertDraftAtCaret
                externalVoiceControls
              />
            </div>
          )}
          <h1
            data-testid="hud-recipient"
            aria-live="polite"
            title={!compact && subtitle ? `${recipient} (${subtitle})` : recipient}
            className="min-w-0 flex-1 truncate px-1 font-semibold text-po-yellow"
          >
            {recipient}
            {!compact && subtitle && <span className="font-normal text-po-dim"> ({subtitle})</span>}
          </h1>
          <Sheet
            open={activity}
            onOpenChange={(open) => {
              if (!open) setDockOpen(false);
              else if (!compact && !phone) setToolsHidden(false);
              else openTools();
            }}
          >
            {!docked && (
              <SheetTrigger asChild>
                <Button variant="ghost">
                  <span className="inline-flex h-8 items-center rounded-full bg-po-panel/80 px-3 text-sm font-medium ring-1 ring-inset ring-po-border/75 transition-colors hover:bg-po-deep/80">
                    {tools}
                  </span>
                </Button>
              </SheetTrigger>
            )}
            <SheetContent
              side={phone ? 'bottom' : 'right'}
              width="lg"
              onOpenAutoFocus={(event) => {
                const list =
                  event.currentTarget instanceof HTMLElement
                    ? event.currentTarget.querySelector<HTMLElement>('[data-testid=activity-scroll]')
                    : null;
                if (!list) return;
                event.preventDefault();
                const scroll = gitOrigin.current;
                gitOrigin.current = null;
                if (scroll !== null) {
                  const git = list.querySelector<HTMLElement>('[data-testid=activity-open-git]');
                  if (!git) {
                    setDockOpen(false);
                    return;
                  }
                  list.scrollTop = scroll;
                  git.focus({ preventScroll: true });
                } else {
                  list.tabIndex = -1;
                  list.setAttribute('aria-label', tools);
                  list.focus();
                }
              }}
              aria-describedby={undefined}
              className="h-full gap-0 pb-[env(safe-area-inset-bottom)] motion-reduce:animate-none"
            >
              <SheetTitle className="sr-only">{tools}</SheetTitle>
              <div
                onClickCapture={(event) => {
                  const git =
                    event.target instanceof Element && event.target.closest('[data-testid=activity-open-git]');
                  gitOrigin.current = git ? (git.closest('[data-testid=activity-scroll]')?.scrollTop ?? 0) : null;
                }}
                data-po-region={PO_REGIONS.activity}
                className="flex min-h-0 flex-1 [&>aside]:w-full [&_button]:min-h-11"
              >
                <ActivityDock
                  scope={target?.activityScope}
                  onClose={() => setDockOpen(false)}
                  onOpenContent={() => setDockOpen(false)}
                />
              </div>
            </SheetContent>
          </Sheet>
          {!tabId && (
            <Button
              ref={expandButton}
              variant="ghost"
              aria-expanded={expanded}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                setToolsHidden(false);
                setExpanded(!expanded);
              }}
              aria-label={expanded ? t('template3d.desk.collapse', 'Collapse') : t('template3d.desk.expand', 'Expand')}
            >
              <span className="grid size-8 place-items-center rounded-full bg-po-panel/60 ring-1 ring-inset ring-po-hi/15">
                {expanded ? <ShrinkIcon size={17} /> : <ArrowUpRightIcon size={17} />}
              </span>
            </Button>
          )}
          <Button
            variant="ghost"
            onClick={onBack}
            aria-label={
              tabId ? t('template3d.desk.backSession', 'Back to session') : t('template3d.desk.close', 'Close')
            }
          >
            <span className="grid size-8 place-items-center rounded-full bg-po-panel/60 ring-1 ring-inset ring-po-hi/15">
              <CloseIcon size={17} />
            </span>
          </Button>
        </footer>
      </div>
      {docked && (
        <div data-po-region={PO_REGIONS.activity} className="flex min-h-0 shrink-0 overflow-hidden rounded-r-3xl">
          <ActivityDock
            scope={target?.activityScope}
            conversation={conversation}
            conversationBeside={aside ? target?.asideFace : undefined}
            conversationLabel={aside ? target?.label : undefined}
            onClose={() => {
              setToolsHidden(true);
              setDockOpen(false);
            }}
            onOpenContent={() => setDockOpen(false)}
          />
        </div>
      )}
    </section>
  );
}
