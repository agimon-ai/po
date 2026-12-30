import { useT } from '@agimon-ai/po-core/web';
import {
  AppWindowIcon,
  Button,
  CloseIcon,
  CopyIcon,
  Dot,
  type DotTone,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  GearIcon,
  GlobeIcon,
  ImageIcon,
  KebabIcon,
  LoadingState,
  Panel,
  RefreshIcon,
  StopIcon,
} from '@agimon-ai/po-web-components';
import type { KeyboardEvent, ReactNode } from 'react';

import {
  browserSummary,
  identityLine,
  type BrowserIdentityState,
  type BrowserIdentityView,
  type BrowserTabView,
} from '../_lib/browseModel';
import { hostOf } from '../_lib/browseView';

export interface BrowsersPanelViewProps {
  identities: BrowserIdentityView[];
  /** True until the hub first lists this session's browsers. */
  loading?: boolean;
  /** The tab's latest frame; undefined draws the placeholder. */
  renderFrame?: (identity: BrowserIdentityView, tab: BrowserTabView) => ReactNode;
  /** Identity id to the in-flight action, in plain words, e.g. "Waking up". */
  busy?: Readonly<Record<string, string>>;
  /** False where the host cannot show a window, such as a container workspace. */
  canShowWindow?: boolean;
  /** An action that failed, in plain words. */
  error?: string;
  /** Tab id to a short note under its title, such as "Saving snapshot" or "URL copied". */
  tabNotice?: Readonly<Record<string, string>>;
  /** Opens Browser settings; absent in hosts without settings. */
  onOpenSettings?: () => void;
  onWatch?: (identityId: string, tabId: string) => void;
  onSnapshot?: (identityId: string, tabId: string) => void;
  onCopyUrl?: (url: string, tabId: string) => void;
  onCloseTab?: (identityId: string, tabId: string) => void;
  onWake?: (identityId: string) => void;
  onSleep?: (identityId: string) => void;
  onToggleWindow?: (identityId: string, window: 'headed' | 'headless') => void;
  onCloseBrowser?: (identityId: string) => void;
  /** Stories only: the menu drawn open, `identity:<id>` or `tab:<id>`. */
  openMenu?: string;
}

const STATE_DOT: Readonly<Record<BrowserIdentityState, DotTone>> = {
  active: 'green',
  idle: 'neutral',
  asleep: 'muted',
  crashed: 'red',
};

/**
 * The Browser tab: every browser this session uses, one section each, with a card per
 * tab. A card opens the live view; each section and card keeps its actions in one menu.
 */
export function BrowsersPanelView(props: BrowsersPanelViewProps) {
  const t = useT();
  const { identities, error, loading = false, onOpenSettings } = props;
  const settings = onOpenSettings ? (
    <Button variant="ghost" size="sm" onClick={onOpenSettings}>
      <GearIcon aria-hidden className="size-3.5" />
      {t('browse.ui.browserSettings', 'Browser settings')}
    </Button>
  ) : null;
  if (identities.length === 0 && loading) {
    return (
      <LoadingState
        data-testid="browsers-loading"
        label={t('browse.ui.loadingBrowsers', 'Loading browsers')}
        className="py-12"
      />
    );
  }
  if (identities.length === 0) {
    return (
      <EmptyState
        data-testid="browsers-panel"
        title={t('browse.ui.noBrowserYet', 'No browser yet')}
        description={t('browse.ui.poOpensOneWhenATaskNeedsTheWeb', 'Po opens one when a task needs the web.')}
        {...(onOpenSettings
          ? {
              secondaryAction: {
                label: t('browse.ui.browserSettings', 'Browser settings'),
                onAction: onOpenSettings,
              },
            }
          : {})}
        className="py-12"
      />
    );
  }
  return (
    <div
      data-testid="browsers-panel"
      className="@container flex min-w-0 flex-1 flex-col gap-6 overflow-y-auto px-6 py-4"
    >
      <div className="flex min-w-0 items-center gap-2">
        <p className="min-w-0 flex-1 truncate text-sm text-po-dim">{browserSummary(t, identities)}</p>
        {settings}
      </div>
      {error ? (
        <p role="alert" className="text-sm text-po-red">
          {error}
        </p>
      ) : null}
      {identities.map((identity) => (
        <IdentitySection key={identity.id} {...props} identity={identity} />
      ))}
    </div>
  );
}

function IdentitySection(props: BrowsersPanelViewProps & { identity: BrowserIdentityView }) {
  const t = useT();
  const { identity, busy, canShowWindow = true, openMenu } = props;
  const { state, tabs } = identity;
  const pending = busy?.[identity.id];
  const live = state === 'active' || state === 'idle';
  const hasMenu = state !== 'crashed' && pending === undefined;
  // A temporary browser has no profile to keep, so it can only be closed.
  const manageable = identity.profile !== false;

  return (
    <section
      aria-label={identity.name}
      data-testid={`browsers-identity-${identity.id}`}
      data-state={state}
      className="flex flex-col gap-3"
    >
      <header className="flex min-w-0 items-center gap-2">
        <Dot tone={STATE_DOT[state]} pulse={state === 'active' || pending !== undefined} />
        <h2 className="min-w-0 truncate text-lg font-semibold text-po-hi">{identity.name}</h2>
        <span className={`min-w-0 flex-1 truncate text-sm ${state === 'crashed' ? 'text-po-red' : 'text-po-dim'}`}>
          {pending ?? identityLine(t, identity)}
          {live
            ? ` · ${identity.window === 'headed' ? t('browse.ui.windowShown', 'Window shown') : t('browse.ui.noWindow', 'No window')}`
            : ''}
        </span>
        {hasMenu ? (
          <DropdownMenu modal={false} defaultOpen={openMenu === `identity:${identity.id}`}>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t('browse.actions.manage', 'Manage {name}', { name: identity.name })}
              >
                <KebabIcon className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {!manageable ? null : state === 'asleep' ? (
                <DropdownMenuItem onSelect={() => props.onWake?.(identity.id)}>
                  <RefreshIcon className="size-3.5" />
                  {t('browse.ui.wakeUp', 'Wake up')}
                </DropdownMenuItem>
              ) : (
                <>
                  {canShowWindow ? (
                    <DropdownMenuItem
                      onSelect={() =>
                        props.onToggleWindow?.(identity.id, identity.window === 'headed' ? 'headless' : 'headed')
                      }
                    >
                      <AppWindowIcon className="size-3.5" />
                      {identity.window === 'headed'
                        ? t('browse.ui.hideWindow', 'Hide window')
                        : t('browse.ui.showWindow', 'Show window')}
                    </DropdownMenuItem>
                  ) : null}
                  <DropdownMenuItem onSelect={() => props.onSleep?.(identity.id)}>
                    <StopIcon className="size-3.5" />
                    {t('browse.ui.putToSleep', 'Put to sleep')}
                  </DropdownMenuItem>
                </>
              )}
              {manageable ? <DropdownMenuSeparator /> : null}
              <DropdownMenuItem onSelect={() => props.onCloseBrowser?.(identity.id)}>
                <CloseIcon className="size-3.5" />
                {t('browse.ui.closeBrowser', 'Close browser')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </header>
      {tabs.length > 0 ? (
        <ul
          aria-label={t('browse.tabs.inIdentity', 'Tabs in {name}', { name: identity.name })}
          className="grid grid-cols-1 gap-3 @lg:grid-cols-2 @4xl:grid-cols-3"
        >
          {tabs.map((tab) => (
            <TabCard key={tab.id} {...props} tab={tab} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/** The card's frame area before the first frame arrives, or while the browser stops answering. */
export function FramePlaceholder({ unavailable = false }: { unavailable?: boolean }) {
  const t = useT();
  return (
    <span className="absolute inset-0 flex flex-col items-center justify-center gap-1 text-sm text-po-dim">
      <GlobeIcon aria-hidden className="size-5 text-po-faint" />
      {unavailable
        ? t('browse.ui.previewUnavailable', 'Preview unavailable')
        : t('browse.ui.waitingForTheFirstFrame', 'Waiting for the first frame')}
    </span>
  );
}

function TabCard(props: BrowsersPanelViewProps & { identity: BrowserIdentityView; tab: BrowserTabView }) {
  const t = useT();
  const { identity, tab, renderFrame, openMenu } = props;
  const notice = props.tabNotice?.[tab.id];
  const asleep = identity.state === 'asleep';
  const here = identity.state === 'active' && tab.current;
  const watch = () => props.onWatch?.(identity.id, tab.id);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    watch();
  };
  const frame = renderFrame?.(identity, tab);

  return (
    <Panel asChild className="flex min-w-0 flex-col focus-within:border-po-green">
      <li data-testid={`browsers-tab-${tab.id}`} data-current={tab.current}>
        {/* An asleep browser has no frames; its card is the title row alone. */}
        {asleep ? null : (
          // A div rather than a button: the card carries its own menu, and a button cannot contain another.
          <div
            role="button"
            tabIndex={0}
            title={t('browse.ui.watchThisTabLive', 'Watch this tab live')}
            onClick={watch}
            onKeyDown={onKeyDown}
            className="relative aspect-video cursor-pointer overflow-hidden bg-po-deep outline-none"
          >
            {frame ?? <FramePlaceholder />}
            {here ? (
              <span className="absolute top-2 left-2 rounded-xs bg-po-tint-green px-1.5 py-0.5 text-sm font-semibold text-po-green">
                {t('browse.ui.poIsHere', 'Po is here')}
              </span>
            ) : null}
          </div>
        )}
        <div
          className={`flex min-w-0 items-center gap-2 py-1.5 pr-1 pl-3 ${asleep ? '' : 'border-t border-po-border-soft'}`}
        >
          <span className="flex min-w-0 flex-1 flex-col">
            <span className={`truncate text-base ${tab.current ? 'font-semibold text-po-hi' : 'text-po-text'}`}>
              {tab.title}
            </span>
            {notice ? (
              <span role="status" className="truncate text-sm text-po-green">
                {notice}
              </span>
            ) : (
              <span className="truncate text-sm text-po-dim">{hostOf(tab.url)}</span>
            )}
          </span>
          <DropdownMenu modal={false} defaultOpen={openMenu === `tab:${tab.id}`}>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t('browse.actions.manage', 'Manage {name}', { name: tab.title })}
              >
                <KebabIcon className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {/* The card itself opens the live view, so the menu does not repeat it. */}
              {!asleep && props.onSnapshot ? (
                <DropdownMenuItem onSelect={() => props.onSnapshot?.(identity.id, tab.id)}>
                  <ImageIcon className="size-3.5" />
                  {t('browse.ui.snapshotToAuthor', 'Snapshot to Author')}
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem onSelect={() => props.onCopyUrl?.(tab.url, tab.id)}>
                <CopyIcon className="size-3.5" />
                {t('browse.ui.copyURL', 'Copy URL')}
              </DropdownMenuItem>
              {asleep ? null : (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => props.onCloseTab?.(identity.id, tab.id)}>
                    <CloseIcon className="size-3.5" />
                    {t('browse.ui.closeTab', 'Close tab')}
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </li>
    </Panel>
  );
}
