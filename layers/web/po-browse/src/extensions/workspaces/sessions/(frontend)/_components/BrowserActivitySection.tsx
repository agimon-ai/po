import { t } from '@agimon-ai/po-core/web';
import { useT } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  Button,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  Collapsible,
  CollapsibleContent,
  Dot,
  type DotTone,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  KebabIcon,
  LoadingState,
  PlayIcon,
} from '@agimon-ai/po-web-components';
import { useEffect, useRef, useState } from 'react';

import {
  browserSummary,
  tabCount,
  type BrowserIdentityState,
  type BrowserIdentityView,
  type BrowserTabView,
} from '../_lib/browseModel';
import { hostOf, identityClock } from '../_lib/browseView';

export interface BrowserActivitySectionProps {
  identities: BrowserIdentityView[];
  /** True until the hub first lists this session's browsers. */
  loading?: boolean;
  onOpenTab?: (identityId: string, tabId: string) => void;
  onCloseTab?: (identityId: string, tabId: string) => void;
  /** Closes a browser's tabs and drops it from the dock until Po uses it again. */
  onCloseBrowser?: (identityId: string) => void;
  onCloseAsleep?: (identityIds: string[]) => void;
  /** Reopens an asleep browser with its last tabs. */
  onWakeBrowser?: (identityId: string) => void;
  /** Hides a crashed browser until Po uses it again. */
  onDismissBrowser?: (identityId: string) => void;
  /** Identity id to the wake or close still running, in plain words. */
  busy?: Readonly<Record<string, string>>;
  /** True while the list is not updating; it shows the last one Po had. */
  stale?: boolean;
  /** A close that failed, in plain words. */
  error?: string;
}

const STATE_DOT: Readonly<Record<BrowserIdentityState, DotTone>> = {
  active: 'green',
  idle: 'neutral',
  asleep: 'muted',
  crashed: 'red',
};

/**
 * The browser group's body in the activity dock: one row per browser this session
 * uses, working ones open to their tabs. A tab opens the live view, so a person can
 * watch Po work without interrupting it, and every row can be closed.
 */
export function BrowserActivitySection({
  identities,
  loading = false,
  onOpenTab,
  onCloseTab,
  onCloseBrowser,
  onCloseAsleep,
  onWakeBrowser,
  onDismissBrowser,
  busy,
  stale = false,
  error,
}: BrowserActivitySectionProps) {
  const t = useT();
  if (identities.length === 0 && loading && !stale && !error) {
    return (
      <LoadingState
        data-testid="activity-loading-browser"
        size="inline"
        label={t('browse.ui.loadingBrowsers', 'Loading browsers')}
      />
    );
  }
  if (identities.length === 0 && !stale && !error) {
    return (
      <EmptyState
        data-testid="activity-summary-browser"
        size="inline"
        title={t('browse.ui.noBrowserYet', 'No browser yet')}
        description={t('browse.ui.poOpensOneWhenATaskNeedsTheWeb', 'Po opens one when a task needs the web.')}
      />
    );
  }

  const sleeping = identities.filter((identity) => identity.state === 'asleep');
  const summary = browserSummary(t, identities);

  return (
    <div data-testid="activity-browser-identities" className="flex flex-col gap-1">
      {identities.length > 0 ? (
        <p data-testid="activity-summary-browser" className="px-1 pb-1 text-sm text-po-dim">
          {summary}
        </p>
      ) : null}
      {stale ? (
        <p
          data-testid="activity-browser-stale"
          role="status"
          className="flex items-center gap-1.5 px-1 pb-1 text-sm text-po-dim"
        >
          <Dot tone="muted" />
          {t('browse.ui.notUpdating', 'Not updating. Po keeps trying.')}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="flex items-start gap-1.5 px-1 pb-1 text-sm text-po-text">
          <AlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-po-red" />
          {error}
        </p>
      ) : null}
      <ul className="flex flex-col">
        {identities.map((identity) => (
          <IdentityRow
            key={identity.id}
            identity={identity}
            onOpenTab={onOpenTab}
            onCloseTab={onCloseTab}
            onCloseBrowser={onCloseBrowser}
            onWakeBrowser={onWakeBrowser}
            onDismissBrowser={onDismissBrowser}
            busy={busy?.[identity.id]}
          />
        ))}
      </ul>
      {sleeping.length > 1 && onCloseAsleep ? (
        <Button
          variant="ghost"
          size="sm"
          className="mt-1 self-start"
          disabled={sleeping.some((identity) => busy?.[identity.id] !== undefined)}
          onClick={() => onCloseAsleep(sleeping.map((identity) => identity.id))}
        >
          {t('browse.ui.close', 'Close')} {sleeping.length} {t('browse.ui.asleepBrowsers', 'asleep browsers')}
        </Button>
      ) : null}
    </div>
  );
}

interface IdentityRowProps {
  identity: BrowserIdentityView;
  onOpenTab?: (identityId: string, tabId: string) => void;
  onCloseTab?: (identityId: string, tabId: string) => void;
  onCloseBrowser?: (identityId: string) => void;
  onWakeBrowser?: (identityId: string) => void;
  onDismissBrowser?: (identityId: string) => void;
  busy?: string;
}

function IdentityRow({
  identity,
  onOpenTab,
  onCloseTab,
  onCloseBrowser,
  onWakeBrowser,
  onDismissBrowser,
  busy,
}: IdentityRowProps) {
  const t = useT();
  const { state, tabs } = identity;
  const [open, setOpen] = useState(state === 'active');
  const asleep = state === 'asleep';
  // ponytail: the time rides on the status line so a long profile name keeps the row's width.

  return (
    <li data-testid={`activity-browser-${identity.id}`} data-state={state} className="group/row">
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className="flex items-start gap-1 rounded-md hover:bg-po-deep/60">
          <Button
            variant="ghost"
            size="card"
            disabled={tabs.length === 0}
            aria-expanded={tabs.length > 0 ? open : undefined}
            title={identity.name}
            onClick={() => setOpen(!open)}
            className="min-w-0 flex-1 gap-0.5 px-1.5 py-1.5 hover:bg-transparent"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <Dot tone={STATE_DOT[state]} pulse={state === 'active'} />
              <span className="min-w-0 flex-1 truncate text-base font-semibold text-po-hi">{identity.name}</span>
              {tabs.length > 0 && !open ? (
                <span className="shrink-0 text-sm text-po-dim">{tabCount(t, tabs.length)}</span>
              ) : null}
              {tabs.length > 0 ? (
                open ? (
                  <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-po-dim" />
                ) : (
                  <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-po-faint" />
                )
              ) : null}
            </span>
            <span className="truncate pl-3.5 text-sm text-po-dim">
              {busy ?? <IdentityStatus identity={identity} />}
            </span>
          </Button>

          {asleep && onWakeBrowser ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy !== undefined}
              onClick={() => onWakeBrowser(identity.id)}
              className="mt-1"
            >
              <PlayIcon aria-hidden className="size-3.5" />
              {t('browse.ui.wake', 'Wake')}
            </Button>
          ) : null}
          {/* A crashed browser has nothing left to close; Po reopens it on its own, so it can only be dismissed. */}
          {state === 'crashed' && onDismissBrowser ? (
            <Button variant="ghost" size="sm" onClick={() => onDismissBrowser(identity.id)} className="mt-1 mr-1">
              {t('browse.ui.dismiss', 'Dismiss')}
            </Button>
          ) : null}
          {state !== 'crashed' && onCloseBrowser ? (
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t('browse.actions.manage', 'Manage {name}', { name: identity.name })}
                  className="mt-1.5 mr-1"
                >
                  <KebabIcon className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem disabled={busy !== undefined} onSelect={() => onCloseBrowser(identity.id)}>
                  <CloseIcon className="size-3.5" />
                  {t('browse.ui.closeBrowser', 'Close browser')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>

        <CollapsibleContent>
          <ul
            aria-label={t('browse.tabs.inIdentity', 'Tabs in {name}', { name: identity.name })}
            className="flex flex-col gap-0.5 pt-0.5 pb-1.5 pl-4"
          >
            {tabs.map((tab) =>
              asleep ? (
                <li key={tab.id} className="flex items-center gap-2 px-1.5 py-1.5">
                  <TabLabel tab={tab} here={false} />
                  {onWakeBrowser ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy !== undefined}
                      aria-label={t('browse.tabs.wakeTabTitle', 'Wake tab {title}', { title: tab.title })}
                      onClick={() => onWakeBrowser(identity.id)}
                    >
                      {t('browse.ui.wake', 'Wake')}
                    </Button>
                  ) : null}
                </li>
              ) : (
                <li key={tab.id} className="group/tab flex items-center gap-1 rounded-md hover:bg-po-deep">
                  <Button
                    variant="ghost"
                    size="card"
                    data-testid={`activity-browser-tab-${tab.id}`}
                    data-current={tab.current}
                    aria-current={tab.current ? 'true' : undefined}
                    title={t('browse.ui.watchThisTabLive', 'Watch this tab live')}
                    onClick={() => onOpenTab?.(identity.id, tab.id)}
                    className="min-w-0 flex-1 flex-row items-center gap-2 px-1.5 py-1.5 hover:bg-transparent"
                  >
                    <TabLabel tab={tab} here={tab.current && state === 'active'} />
                  </Button>
                  {onCloseTab ? (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={t('browse.tabs.closeTabTitle', 'Close tab {title}', { title: tab.title })}
                      onClick={() => onCloseTab(identity.id, tab.id)}
                      className="mr-1"
                      disabled={busy !== undefined}
                    >
                      <CloseIcon className="size-3.5" />
                    </Button>
                  ) : null}
                </li>
              ),
            )}
          </ul>
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}

function TabLabel({ tab, here }: { tab: BrowserTabView; here: boolean }) {
  return (
    <>
      <span
        aria-hidden
        className={`flex size-4 shrink-0 items-center justify-center rounded-xs text-2xs font-semibold uppercase ${
          here ? 'bg-po-tint-green text-po-green' : 'bg-po-deep text-po-dim'
        }`}
      >
        {tab.title.charAt(0)}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className={`truncate text-base ${tab.current ? 'font-semibold text-po-hi' : 'text-po-text'}`}>
          {tab.title}
        </span>
        <span className="truncate text-sm text-po-dim">
          {here ? t('browse.tabs.poHere', 'Po is here · {host}', { host: hostOf(tab.url) }) : hostOf(tab.url)}
        </span>
      </span>
    </>
  );
}

function IdentityStatus({ identity }: { identity: BrowserIdentityView }) {
  const t = useT();
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const { text, nextMs } = identityClock(t, identity, Date.now());
      if (ref.current?.firstChild) ref.current.firstChild.nodeValue = text;
      if (nextMs !== undefined) timer = setTimeout(tick, nextMs);
    };
    tick();
    return () => clearTimeout(timer);
  }, [identity, t]);
  return <span ref={ref}>{identityClock(t, identity, Date.now()).text}</span>;
}
