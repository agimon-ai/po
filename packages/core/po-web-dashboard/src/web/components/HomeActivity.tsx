import { useT, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  ActivityIcon,
  AgentAvatar,
  Badge,
  Button,
  ChevronRightIcon,
  Dot,
  EmptyState,
  Panel,
  PanelHeader,
  Skeleton,
  TabsContent,
} from '@agimon-ai/po-web-components';
import { type ReactNode, useState } from 'react';

import {
  pageOf,
  TODAY_PAGE_SIZE,
  WAITING_PAGE_SIZE,
  type HomeActivityItem,
  type HomeWaitingItem,
} from '../lib/homeActivity';

export interface HomeActivityRow extends Omit<HomeActivityItem, 'target'> {
  onOpen?: () => void;
}

export interface HomeWaitingRow extends Omit<HomeWaitingItem, 'target'> {
  onOpen?: () => void;
}

export interface HomeActivityProps {
  /** The tab strip, and the panels after Today. Needs a Tabs root above; absent, Home is Today alone. */
  tabs?: { strip: ReactNode; today: string; panels: ReactNode };
  operations?: boolean;
  blockers?: ReactNode;
  health?: ReactNode;
  summary: string;
  activity: readonly HomeActivityRow[];
  waiting: readonly HomeWaitingRow[];
  coverage: string;
  title?: string;
  loading?: boolean;
  /** Shown while older rows are hidden. */
  onShowEarlier?: () => void;
  /** Above the heading, such as the narrow-screen sessions button. */
  renderPageHeader?: WebPluginSlotProps['renderPageHeader'];
  toolbar?: ReactNode;
  /** Actions in the page header, such as the location filter. */
  controls?: ReactNode;
  /** Status strip between the header and the columns, such as an offline notice. */
  notice?: ReactNode;
  setup?: ReactNode;
  beforeToday?: ReactNode;
  /** Plugin cards for things waiting on the person; they lead the main column and hide when idle. */
  lead?: ReactNode;
  /** Plugin cards under the timeline. */
  main?: ReactNode;
  /** Narrow plugin cards under Waiting on you. */
  aside?: ReactNode;
  /** Drawn on a template's own background, such as a desktop: no page background and no heading. */
  bare?: boolean;
}

function Source({ row }: { row: HomeActivityRow }) {
  if (row.actor)
    return (
      <AgentAvatar
        name={row.actor.name}
        {...(row.actor.image === undefined ? {} : { image: row.actor.image })}
        size="sm"
      />
    );
  const Icon = row.icon ?? ActivityIcon;
  return (
    <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-po-deep text-po-dim">
      <Icon aria-hidden className="size-3.5" />
    </span>
  );
}

function RowBody({ row }: { row: HomeActivityRow }) {
  return (
    <>
      <Source row={row} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <span className="truncate text-base font-semibold text-po-hi">{row.name}</span>
          {row.host ? <Badge>{row.host}</Badge> : null}
          <span className={`text-base ${row.tone === 'red' ? 'text-po-red' : 'text-po-text'}`}>{row.outcome}</span>
        </span>
        {row.branch ? <span className="font-mono text-sm text-po-dim">{row.branch}</span> : null}
        {row.source ? <span className="text-sm text-po-dim">{row.source}</span> : null}
      </span>
    </>
  );
}

function Timeline({
  rows,
  onShowEarlier,
  compact,
}: {
  compact?: boolean;
  rows: readonly HomeActivityRow[];
  onShowEarlier?: () => void;
}) {
  const t = useT();
  const [requestedPage, setPage] = useState(0);
  const { page, pages, first, shown } = pageOf(rows, requestedPage, TODAY_PAGE_SIZE);
  if (compact && pages === 1 && !onShowEarlier && shown.length)
    return (
      <>
        <h2 className="font-semibold">{t('webDashboard.home.today', 'Today')}</h2>
        {shown.map((row) => {
          const text = [row.at, row.host, row.actor?.name, row.name, row.outcome].filter(Boolean).join(' · ');
          return row.onOpen ? (
            <button
              key={row.id}
              type="button"
              onClick={row.onOpen}
              className="min-h-11 text-left text-po-dim hover:underline"
            >
              {text}
            </button>
          ) : (
            <p key={row.id} className="text-po-dim">
              {text}
            </p>
          );
        })}
      </>
    );
  return (
    <Panel className="bg-po-panel/80">
      <PanelHeader className="min-h-11 px-4">
        <h2 className="text-lg font-semibold text-po-hi">{t('webDashboard.home.today', 'Today')}</h2>
      </PanelHeader>
      {rows.length === 0 ? (
        <EmptyState
          title={t('webDashboard.home.todayEmptyTitle', 'Nothing yet today')}
          description={t('webDashboard.home.todayEmptyDescription', 'What Po works on shows up here as it happens.')}
        />
      ) : (
        <ol className="px-4 pb-2">
          {shown.map((row, index) => (
            <li key={row.id} className="flex gap-3">
              <time className="w-12 shrink-0 pt-2.5 text-sm text-po-dim tabular-nums">{row.at}</time>
              {/* One unbroken line: a segment above and below each dot, trimmed at both ends. */}
              <div aria-hidden className="flex w-2 shrink-0 flex-col items-center">
                <span className={`h-3.5 w-px ${index === 0 ? '' : 'bg-po-border-soft'}`} />
                <Dot tone={row.tone} size="md" />
                <span className={`w-px flex-1 ${index === shown.length - 1 ? '' : 'bg-po-border-soft'}`} />
              </div>
              <div className="min-w-0 flex-1 pb-1.5">
                {row.onOpen ? (
                  <Button
                    variant="ghost"
                    size="card"
                    onClick={row.onOpen}
                    className="-mx-2 flex-row items-start gap-2.5 px-2 py-1.5 font-normal"
                  >
                    <RowBody row={row} />
                  </Button>
                ) : (
                  <div className="flex items-start gap-2.5 py-1.5">
                    <RowBody row={row} />
                  </div>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}
      {pages > 1 || onShowEarlier ? (
        <nav
          aria-label={t('webDashboard.home.todayPages', 'Today pages')}
          className="flex items-center gap-2 border-t border-po-border-soft px-4 py-2"
        >
          {onShowEarlier ? (
            <Button variant="ghost" size="sm" onClick={onShowEarlier}>
              {t('webDashboard.home.showEarlier', 'Show earlier')}
            </Button>
          ) : null}
          {pages > 1 ? (
            <>
              <span className="ml-auto text-sm text-po-dim tabular-nums" aria-live="polite">
                {t('webDashboard.home.pageRange', '{first}–{last} of {total}', {
                  first: first + 1,
                  last: first + shown.length,
                  total: rows.length,
                })}
              </span>
              <Button variant="ghost" size="sm" disabled={page === 0} onClick={() => setPage(page - 1)}>
                {t('webDashboard.home.newer', 'Newer')}
              </Button>
              <Button variant="ghost" size="sm" disabled={page === pages - 1} onClick={() => setPage(page + 1)}>
                {t('webDashboard.home.older', 'Older')}
              </Button>
            </>
          ) : null}
        </nav>
      ) : null}
    </Panel>
  );
}

/** What the person can answer, a page at a time; Home leaves it out while nothing waits. */
function Waiting({ rows }: { rows: readonly HomeWaitingRow[] }) {
  const t = useT();
  const [requestedPage, setPage] = useState(0);
  const { page, pages, first, shown } = pageOf(rows, requestedPage, WAITING_PAGE_SIZE);
  return (
    <Panel className="bg-po-panel/80">
      <PanelHeader className="min-h-11 px-4">
        <h2 className="text-lg font-semibold text-po-hi">{t('webDashboard.home.waitingOnYou', 'Waiting on you')}</h2>
        <Badge>{rows.length}</Badge>
      </PanelHeader>
      <ul className="px-1.5 pb-1.5">
        {shown.map((row) => (
          <li key={row.id}>
            <Button
              variant="ghost"
              size="card"
              onClick={row.onOpen}
              disabled={row.onOpen === undefined}
              className="flex-row items-center gap-2.5 font-normal"
            >
              {row.actor ? (
                <AgentAvatar
                  name={row.actor.name}
                  {...(row.actor.image === undefined ? {} : { image: row.actor.image })}
                  size="sm"
                />
              ) : (
                <span className="flex size-6 shrink-0 items-center justify-center">
                  <Dot tone={row.failed ? 'red' : 'magenta'} size="md" />
                </span>
              )}
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-base font-semibold text-po-hi">{row.name}</span>
                  {row.host ? <Badge>{row.host}</Badge> : null}
                </span>
                <span className={`text-sm ${row.failed ? 'text-po-red' : 'text-po-dim'}`}>{row.detail}</span>
              </span>
              {row.waited ? <span className="shrink-0 text-sm text-po-dim tabular-nums">{row.waited}</span> : null}
              <ChevronRightIcon aria-hidden className="size-4 text-po-dim" />
            </Button>
          </li>
        ))}
      </ul>
      {pages > 1 ? (
        <nav
          aria-label={t('webDashboard.home.waitingPages', 'Waiting on you pages')}
          className="flex items-center gap-2 border-t border-po-border-soft px-4 py-2"
        >
          <Button variant="ghost" size="sm" disabled={page === 0} onClick={() => setPage(page - 1)}>
            {t('webDashboard.common.previous', 'Previous')}
          </Button>
          <Button variant="ghost" size="sm" disabled={page === pages - 1} onClick={() => setPage(page + 1)}>
            {t('webDashboard.common.next', 'Next')}
          </Button>
          <span className="ml-auto text-sm text-po-dim tabular-nums" aria-live="polite">
            {t('webDashboard.home.pageRange', '{first}–{last} of {total}', {
              first: first + 1,
              last: first + shown.length,
              total: rows.length,
            })}
          </span>
        </nav>
      ) : null}
    </Panel>
  );
}

function TimelineLoading() {
  const t = useT();
  return (
    <Panel
      className="space-y-3 bg-po-panel/80 p-4"
      aria-busy="true"
      aria-label={t('webDashboard.home.loadingToday', 'Loading today')}
    >
      <Skeleton className="h-5 w-24" />
      {[0, 1, 2, 3].map((row) => (
        <Skeleton key={row} className="h-8 w-full" />
      ))}
    </Panel>
  );
}

/** Today's column: a tab panel once Home has tabs, a plain column before that. */
function Today({ value, className, children }: { value?: string; className: string; children: ReactNode }) {
  return value === undefined ? (
    <div className={className}>{children}</div>
  ) : (
    <TabsContent value={value} className={className}>
      {children}
    </TabsContent>
  );
}

/** Home: what Po is doing, newest first, beside what waits on the person. */
export function HomeActivity({
  tabs,
  summary,
  activity,
  waiting,
  coverage,
  title: suppliedTitle,
  loading = false,
  onShowEarlier,
  renderPageHeader,
  toolbar,
  controls,
  notice,
  setup,
  beforeToday,
  lead,
  operations,
  blockers,
  health,
  main,
  aside,
  bare = false,
}: HomeActivityProps) {
  const t = useT();
  const title = suppliedTitle ?? t('webDashboard.home.title', 'Home');
  // No side column while nothing waits and no plugin fills it: Today then takes the full width.
  const side = waiting.length > 0 || (aside !== undefined && aside !== null);
  const gap = renderPageHeader ? 'gap-4' : 'gap-6';
  return (
    <section
      aria-label={title}
      data-testid="home-page"
      data-scroll-restoration-id="home-page"
      className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto font-sans text-base text-po-text ${bare ? '' : 'bg-po-bg'}`}
    >
      {renderPageHeader
        ? renderPageHeader({
            title,
            navigation: !operations && (
              <p className="truncate text-sm text-po-dim" title={summary}>
                {summary}
              </p>
            ),
            actions: controls,
          })
        : toolbar}
      <div
        className={
          renderPageHeader
            ? 'flex w-full min-w-0 flex-col gap-4 px-4 py-3'
            : 'mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-6 md:px-8 md:py-8'
        }
      >
        {!renderPageHeader && (
          <div className="flex flex-wrap items-start justify-between gap-4">
            <header className="flex flex-col gap-1">
              {bare ? null : <h1 className="text-2xl font-semibold text-po-hi">{title}</h1>}
              {!operations && <p className="text-base text-po-dim">{summary}</p>}
            </header>
            {controls}
          </div>
        )}
        {tabs?.strip}
        <Today {...(tabs ? { value: tabs.today } : {})} className={`flex min-w-0 flex-col ${gap}`}>
          {setup}
          {operations && (
            <header className="flex flex-col gap-1">
              <h2 className="font-semibold">{summary}</h2>
              <p className="text-po-dim">{coverage}</p>
            </header>
          )}
          {notice}
          <div className="grid items-start gap-4 md:grid-cols-3">
            <div className={`flex min-w-0 flex-col gap-4 ${side ? 'md:col-span-2' : 'md:col-span-3'}`}>
              {lead}
              {operations && blockers}
              {operations && health}
              {beforeToday}
              {loading ? (
                <TimelineLoading />
              ) : (
                <Timeline
                  rows={activity}
                  compact={operations === true}
                  {...(onShowEarlier === undefined ? {} : { onShowEarlier })}
                />
              )}
              {main}
            </div>
            {/* What waits on the person leads on a phone, where the columns stack. */}
            {side ? (
              <aside className="order-first flex min-w-0 flex-col gap-4 md:order-none">
                {waiting.length > 0 ? <Waiting rows={waiting} /> : null}
                {aside}
              </aside>
            ) : null}
          </div>
          {!operations && <p className="text-sm text-po-dim">{coverage}</p>}
        </Today>
        {tabs?.panels}
      </div>
    </section>
  );
}
