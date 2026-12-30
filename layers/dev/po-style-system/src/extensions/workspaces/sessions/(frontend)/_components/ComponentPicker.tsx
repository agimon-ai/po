import { useT } from '@agimon-ai/po-core/web';
import {
  BoxIcon,
  ChevronRightIcon,
  CloseIcon,
  HelpIcon,
  Input,
  RefreshIcon,
  SearchIcon,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

interface PickerProps {
  scopes: readonly { id: string; label: string; count: number }[];
  scope: string;
  query: string;
  rows: readonly { id: string; name: string; group: string; platform: string; thumbnail: ReactNode }[];
  total: number;
  select: (id: string) => void;
  search: (value: string) => void;
  choose: (id: string) => void;
  rescan: () => void;
  refreshing?: boolean;
  diagnosticsOpen: boolean;
  toggleDiagnostics: () => void;
  issues?: boolean;
  details?: ReactNode;
  clear: () => void;
}
export function PickerImage({ src, loading, onError }: { src?: string; loading: boolean; onError?: () => void }) {
  return loading ? (
    <span className="h-full w-full bg-po-rail" />
  ) : src ? (
    <img className="h-full w-full object-contain" alt="" src={src} onError={onError} />
  ) : (
    <BoxIcon className="size-4 text-po-dim" />
  );
}

export function ComponentPicker({
  scopes,
  scope,
  query,
  rows,
  total,
  select,
  search,
  choose,
  rescan,
  refreshing,
  diagnosticsOpen,
  toggleDiagnostics,
  issues,
  details,
  clear,
}: PickerProps) {
  const t = useT();
  const count =
    total === 1
      ? t('styleSystem.ui.1Component', '1 component')
      : t('styleSystem.ui.componentCount', '{count} components', { count: total });
  return (
    <>
      <header className="flex flex-wrap items-center gap-2 border-b border-po-border bg-po-panel px-3 py-2">
        <Select
          value={scope ? 'id:' + scope : 'all'}
          onValueChange={(value) => select(value === 'all' ? '' : value.slice(3))}
        >
          <SelectTrigger
            aria-label={t('styleSystem.ui.subsystem', 'Subsystem')}
            className="min-h-11 w-44 max-w-full pointer-fine:min-h-8"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">
              {t('styleSystem.ui.allSubsystems', 'All subsystems')} ({total})
            </SelectItem>
            {scopes.map((s) => (
              <SelectItem key={s.id} value={'id:' + s.id}>
                {s.label} ({s.count})
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className="relative min-w-36 flex-1">
          <SearchIcon aria-hidden className="absolute left-2 top-1/2 size-4 -translate-y-1/2 text-po-dim" />
          <Input
            type="search"
            aria-label={t('styleSystem.ui.filterComponents', 'Filter components')}
            placeholder={t('styleSystem.ui.searchComponents', 'Search components')}
            className="min-h-11 max-w-full px-8 [&::-webkit-search-cancel-button]:hidden pointer-fine:min-h-8"
            value={query}
            onChange={(event) => search(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') search('');
            }}
          />
          {query && (
            <button
              type="button"
              aria-label={t('styleSystem.ui.clearSearch', 'Clear search')}
              className="absolute inset-y-0 right-0 grid w-8 place-items-center"
              onClick={() => search('')}
            >
              <CloseIcon className="size-4" />
            </button>
          )}
        </div>
        <span
          role="status"
          aria-label={rows.length === total ? count : undefined}
          className="whitespace-nowrap text-xs tabular-nums text-po-dim"
        >
          {rows.length === total
            ? count
            : t('styleSystem.ui.resultCount', '{shown} of {total}', { shown: rows.length, total })}
        </span>
        <div className="flex text-po-dim">
          <button
            type="button"
            aria-label={t('styleSystem.ui.diagnostics', 'Diagnostics')}
            aria-expanded={diagnosticsOpen}
            onClick={toggleDiagnostics}
            className="grid size-11 place-items-center pointer-fine:size-8"
          >
            <HelpIcon className={issues ? 'size-4 text-po-red' : 'size-4'} />
          </button>
          <button
            type="button"
            aria-label={t('styleSystem.ui.scanForComponentsAgain', 'Scan for components again')}
            onClick={rescan}
            disabled={refreshing}
            className="grid size-11 place-items-center pointer-fine:size-8"
          >
            <RefreshIcon className={refreshing ? 'size-4 motion-safe:animate-spin' : 'size-4'} />
          </button>
        </div>
      </header>
      {diagnosticsOpen &&
        (details ?? (
          <p className="px-3 py-2 text-po-dim">{t('styleSystem.ui.noDiscoveryIssues', 'No discovery issues')}</p>
        ))}
      <div className="min-h-0 flex-1 divide-y divide-po-border overflow-y-auto">
        {rows.map(({ id, name, platform, group, thumbnail }) => (
          <button
            key={id}
            title={id}
            type="button"
            onClick={() => choose(id)}
            className="flex w-full items-center gap-3 px-3 py-2 text-left hover:bg-po-rail"
          >
            <span
              aria-hidden
              className="grid h-[46px] w-[72px] shrink-0 place-items-center overflow-hidden rounded-md border border-po-border bg-po-surface-subtle"
            >
              {thumbnail}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium text-po-hi">{name}</span>
              <span className="block truncate text-xs text-po-dim">
                {[platform, scope ? '' : group].filter(Boolean).join(' · ')}
              </span>
            </span>
            <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-po-dim" />
          </button>
        ))}
        {!rows.length && (
          <div className="p-6 text-center text-po-dim">
            <p>{t('styleSystem.ui.noMatchingComponents', 'No matching components')}</p>
            <button type="button" className="min-h-11 underline" onClick={clear}>
              {t('styleSystem.ui.clearFilters', 'Clear filters')}
            </button>
          </div>
        )}
      </div>
    </>
  );
}
