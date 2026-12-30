import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  ChevronDownIcon,
  ActivityIcon,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  type FileItem,
  FileIcon,
  LoadingState,
  SearchIcon,
} from '@agimon-ai/po-web-components';
import { useState, type ComponentType, type ReactNode } from 'react';

import type {
  ArtifactSourceActionProps,
  ArtifactSourceIcon,
  ArtifactSourcePanelProps,
} from '../../../../../types/artifactSource';
import { countTrackedSessionItems, isRecentArtifact, isTrackedSessionArtifact } from '../_lib/artifactSources';
import {
  agoLabel,
  ArtifactSourceGroup,
  type ArtifactSourceHost,
  ArtifactSourceHostContext,
  ArtifactSourceRow,
  ArtifactSourceTile,
  dragProps,
  FOCUS_RING,
} from './ArtifactSourceParts';

/** One source in the menu: a plugin section, or a host catch-all when `panel` is absent. */
export interface ArtifactSourceSection {
  key: string;
  label: string;
  icon: ArtifactSourceIcon;
  items: readonly FileItem[];
  panel?: ComponentType<ArtifactSourcePanelProps>;
  /** One header control beside the count while this section is open. */
  action?: ComponentType<ArtifactSourceActionProps>;
  /** Temporary files carry no seen state, so they stay out of Recent and show no dot. */
  tracked?: false;
}

export interface ArtifactSourcesViewProps {
  sessionId: string;
  sections: readonly ArtifactSourceSection[];
  openKey: string | null;
  onOpenKeyChange(key: string | null): void;
  query: string;
  onQueryChange(query: string): void;
  /** Shown only while unseen files exist. */
  onMarkAllViewed?: () => void;
  loading?: boolean;
  /** Translated copy for a list that did not load. */
  error?: string;
  onRetry?: () => void;
  /** A status line above the sources, such as a linked list that did not load. */
  notice?: ReactNode;
  /** Renders the source menu already open, for stories. */
  defaultMenuOpen?: boolean;
  host: ArtifactSourceHost;
  /** The host's FileBrowser for a catch-all section. */
  renderCatchAll(section: ArtifactSourceSection): ReactNode;
}

const RECENT_LIMIT = 6;

/** Neutral total; unseen files read as jade text, since the menu's selected marker is already a dot. */
function Count({ items, fresh, tracked = true }: { items: readonly FileItem[]; fresh: number; tracked?: boolean }) {
  const t = useT();
  const total = tracked ? countTrackedSessionItems(items) : items.length;
  return (
    <span className="text-sm text-po-dim">
      {fresh > 0 ? (
        <span className="text-po-green">{t('artifact.ui.newOfTotal', '{fresh} new of {total}', { fresh, total })}</span>
      ) : (
        total
      )}
    </span>
  );
}

const RECENT_KEY = '__recent';

function freshCount(section: ArtifactSourceSection, host: ArtifactSourceHost): number {
  return section.tracked === false
    ? 0
    : section.items.filter((item) => isTrackedSessionArtifact(item) && host.isFresh(item)).length;
}

/** The header names the open source; it opens a menu of every source to switch to. */
function SourceMenu({
  sections,
  open,
  host,
  onOpenKeyChange,
  defaultOpen,
}: {
  sections: readonly ArtifactSourceSection[];
  open: ArtifactSourceSection | undefined;
  host: ArtifactSourceHost;
  onOpenKeyChange: (key: string | null) => void;
  defaultOpen?: boolean;
}) {
  const t = useT();
  const OpenIcon = open?.icon ?? ActivityIcon;
  // Recent already shows every source, so the dot only points away from an open section.
  const elsewhereFresh =
    open !== undefined && sections.some((section) => section !== open && freshCount(section, host) > 0);
  return (
    <DropdownMenu defaultOpen={defaultOpen} modal={false}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={t('artifact.ui.switchSource', '{source}, switch artifact source{notice}', {
            source: open?.label ?? t('artifact.ui.recent', 'Recent'),
            notice: elsewhereFresh ? t('artifact.ui.otherNew', ', new files in other sources') : '',
          })}
          className={`flex h-11 min-w-0 flex-1 items-center gap-3 rounded-md pr-2 pl-3 text-left hover:bg-po-rail ${FOCUS_RING}`}
        >
          <OpenIcon aria-hidden className="size-4 text-po-green" />
          <span className="truncate text-lg font-semibold text-po-hi">
            {open?.label ?? t('artifact.ui.recent', 'Recent')}
          </span>
          <ChevronDownIcon aria-hidden className="size-4 text-po-dim" />
          {elsewhereFresh ? <span aria-hidden className="size-2 rounded-full bg-po-green" /> : null}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        <DropdownMenuRadioGroup
          value={open?.key ?? RECENT_KEY}
          onValueChange={(key) => onOpenKeyChange(key === RECENT_KEY ? null : key)}
        >
          <DropdownMenuRadioItem value={RECENT_KEY}>
            <span className="flex flex-1 items-center gap-3">
              <ActivityIcon aria-hidden className="size-4 text-po-dim" />
              {t('artifact.ui.recent', 'Recent')}
            </span>
          </DropdownMenuRadioItem>
          <DropdownMenuSeparator />
          {sections.map((section) => {
            const SourceIcon = section.icon;
            return (
              <DropdownMenuRadioItem key={section.key} value={section.key}>
                <span className="flex flex-1 items-center gap-3">
                  <SourceIcon aria-hidden className="size-4 text-po-dim" />
                  <span className="flex-1">{section.label}</span>
                  <Count items={section.items} fresh={freshCount(section, host)} />
                </span>
              </DropdownMenuRadioItem>
            );
          })}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A search that hides every file offers to clear it; otherwise the source's own guidance shows. */
function SourceEmpty({
  query,
  onQueryChange,
  icon: Icon,
  title,
  description,
  className,
}: {
  query: string;
  onQueryChange: (query: string) => void;
  icon: ArtifactSourceIcon;
  title: string;
  description: string;
  className?: string;
}) {
  const t = useT();
  return query.trim() ? (
    <EmptyState
      size="compact"
      icon={<SearchIcon />}
      title={t('artifact.ui.searchEmpty', 'No files match your search')}
      description={t('artifact.ui.searchHelp', 'Try another word, or clear the search to see every file.')}
      secondaryAction={{ label: t('artifact.ui.clearSearch', 'Clear search'), onAction: () => onQueryChange('') }}
      className={className}
    />
  ) : (
    <EmptyState size="compact" icon={<Icon />} title={title} description={description} className={className} />
  );
}

function SourceSheet({
  section,
  sessionId,
  query,
  onQueryChange,
  host,
  renderCatchAll,
}: {
  section: ArtifactSourceSection;
  sessionId: string;
  query: string;
  onQueryChange: (query: string) => void;
  host: ArtifactSourceHost;
  renderCatchAll: (section: ArtifactSourceSection) => ReactNode;
}) {
  const t = useT();
  const Panel = section.panel;
  // A panel may show more than its files (workflow runs that wrote nothing yet), so it always mounts;
  // it renders nothing when it has nothing, and the empty text shows only then.
  return Panel ? (
    <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-2 pb-4">
      <div className="peer">
        <Panel
          sessionId={sessionId}
          items={section.items}
          now={host.now}
          query={query}
          openInAuthor={host.openInAuthor}
          Group={ArtifactSourceGroup}
          Tile={ArtifactSourceTile}
          Row={ArtifactSourceRow}
        />
      </div>
      {section.items.length === 0 ? (
        <SourceEmpty
          query={query}
          onQueryChange={onQueryChange}
          icon={section.icon}
          title={t('artifact.ui.sourceEmpty', 'Nothing in {source} yet', { source: section.label })}
          description={t('artifact.ui.sourceEmptyHelp', 'Po adds files here as this session writes them.')}
          className="hidden pt-2 peer-empty:flex"
        />
      ) : null}
    </div>
  ) : (
    <div className="flex min-h-0 flex-1 flex-col">{renderCatchAll(section)}</div>
  );
}

/** The newest tracked files across every source; the header already says t("artifact.ui.recent", "Recent"). */
function Recent({
  sections,
  query,
  onQueryChange,
  host,
}: {
  sections: readonly ArtifactSourceSection[];
  query: string;
  onQueryChange: (query: string) => void;
  host: ArtifactSourceHost;
}) {
  const t = useT();
  const [all, setAll] = useState(false);
  const tracked = sections
    .filter((section) => section.tracked !== false)
    .flatMap((section) => section.items.filter(isRecentArtifact).map((item) => ({ item, section })))
    .sort((a, b) => b.item.modifiedAt - a.item.modifiedAt);
  const newest = all ? tracked : tracked.slice(0, RECENT_LIMIT);
  if (newest.length === 0)
    return (
      <SourceEmpty
        query={query}
        onQueryChange={onQueryChange}
        icon={FileIcon}
        title={t('artifact.ui.noFiles', 'No files yet')}
        description={t('artifact.ui.emptyHelp', 'Files Po makes in this session show up here.')}
        className="px-5 pt-6"
      />
    );
  return (
    <div className="px-5 pt-2 pb-4">
      <div className="grid grid-cols-3 gap-2">
        {newest.map(({ item, section }) => {
          const SourceIcon = section.icon;
          const thumbnail = host.renderThumbnail(item);
          const age = agoLabel(item.modifiedAt, host.now);
          return (
            <button
              key={`${section.key}:${item.path}`}
              type="button"
              aria-label={t('artifact.ui.recentFile', '{name}, from {source}, {age}', {
                name: item.name,
                source: section.label,
                age,
              })}
              onClick={() => host.open(item)}
              {...dragProps(host, item)}
              className={`flex min-w-0 flex-col gap-1 rounded-md text-left ${FOCUS_RING}`}
            >
              {thumbnail ? (
                <>
                  <span className="relative block aspect-square w-full overflow-hidden rounded-md border border-po-border bg-po-bg">
                    {thumbnail}
                    <span className="absolute bottom-1 left-1 flex size-6 items-center justify-center rounded-md bg-po-bg">
                      <SourceIcon aria-hidden className="size-3.5 text-po-dim" />
                    </span>
                  </span>
                  <span className="truncate text-sm font-medium text-po-hi">{item.name}</span>
                </>
              ) : (
                <span className="relative flex aspect-square w-full flex-col justify-between rounded-md border border-po-border bg-po-bg p-2">
                  <span className="line-clamp-3 text-sm font-medium break-words text-po-hi">{item.name}</span>
                  <SourceIcon aria-hidden className="size-3.5 text-po-dim" />
                </span>
              )}
              <span className="truncate text-sm text-po-dim">{age}</span>
            </button>
          );
        })}
      </div>
      {tracked.length > RECENT_LIMIT && !all ? (
        <Button variant="ghost" size="sm" className="mt-2" onClick={() => setAll(true)}>
          {t('artifact.ui.showAll', 'Show all {count}', { count: tracked.length })}
        </Button>
      ) : null}
    </div>
  );
}

function LoadFailed({ error, onRetry }: { error: string; onRetry?: () => void }) {
  const t = useT();
  return (
    <EmptyState
      tone="error"
      icon={<FileIcon />}
      title={t('artifact.ui.loadFailed', "Couldn't load this session's files")}
      description={error}
      action={onRetry ? { label: t('artifact.state.retry', 'Try again'), onAction: onRetry } : undefined}
    />
  );
}

/**
 * Search on top, then a header naming the open source. The header opens a menu
 * of every source (and Recent) with counts, so the body keeps the full height.
 */
export function ArtifactSourcesView(props: ArtifactSourcesViewProps) {
  const t = useT();
  const { sections, openKey, host } = props;
  const open = sections.find((section) => section.key === openKey);
  const failed = props.error !== undefined;
  return (
    <ArtifactSourceHostContext.Provider value={host}>
      <div className="flex h-full min-h-0 flex-col overflow-hidden bg-po-bg">
        <div className="flex h-12 shrink-0 items-center gap-2 border-b border-po-border bg-po-rail px-3">
          <label className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-md border border-po-border bg-po-bg px-2 focus-within:ring-2 focus-within:ring-po-green">
            <SearchIcon aria-hidden className="size-4 text-po-dim" />
            <span className="sr-only">{t('artifact.ui.search', 'Search all artifacts')}</span>
            <input
              value={props.query}
              onChange={(event) => props.onQueryChange(event.target.value)}
              placeholder={t('artifact.ui.search', 'Search all artifacts')}
              className="min-w-0 flex-1 bg-transparent text-base text-po-hi outline-none placeholder:text-po-dim"
            />
          </label>
          {props.onMarkAllViewed ? (
            <Button variant="ghost" size="sm" onClick={props.onMarkAllViewed}>
              {t('artifact.ui.markViewed', 'Mark all viewed')}
            </Button>
          ) : null}
        </div>
        {failed ? (
          <LoadFailed error={props.error!} onRetry={props.onRetry} />
        ) : props.loading ? (
          <LoadingState size="panel" rows={3} label={t('artifact.ui.loading', 'Loading files...')} />
        ) : (
          <>
            {props.notice}
            <div className="flex shrink-0 items-center gap-2 px-2 pt-1">
              <SourceMenu
                sections={sections}
                open={open}
                host={host}
                onOpenKeyChange={(key) => props.onOpenKeyChange(key)}
                defaultOpen={props.defaultMenuOpen}
              />
              {open?.action ? <open.action sessionId={props.sessionId} openInAuthor={host.openInAuthor} /> : null}
              {open ? (
                <span className="pr-3">
                  <Count items={open.items} fresh={0} />
                </span>
              ) : null}
            </div>
            {open ? (
              <SourceSheet
                key={open.key}
                section={open}
                sessionId={props.sessionId}
                query={props.query}
                onQueryChange={(next) => props.onQueryChange(next)}
                host={host}
                renderCatchAll={(section) => props.renderCatchAll(section)}
              />
            ) : (
              <div className="min-h-0 flex-1 overflow-y-auto">
                <Recent
                  sections={sections}
                  query={props.query}
                  onQueryChange={(next) => props.onQueryChange(next)}
                  host={host}
                />
              </div>
            )}
          </>
        )}
      </div>
    </ArtifactSourceHostContext.Provider>
  );
}
