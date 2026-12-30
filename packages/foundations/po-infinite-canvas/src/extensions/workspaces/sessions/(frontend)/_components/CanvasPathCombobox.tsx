import { useT } from '@agimon-ai/po-core/web';
import { FileIcon, ImageIcon, Input, LoaderIcon, OptionRow } from '@agimon-ai/po-web-components';
import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';

import type { CanvasPathSuggestion } from '../_lib/canvasAddSuggestions';
import { emitCanvasWarning } from '../_lib/canvasLog';

/** Typing waits this long before asking again; the first ask, on open, goes at once. */
const SUGGEST_DELAY_MS = 150;
const IMAGE = /\.(png|jpe?g|gif|webp|svg|avif)$/iu;

export type CanvasSuggestPaths = (query: string, signal: AbortSignal) => Promise<CanvasPathSuggestion[]>;

/**
 * A path field that suggests files as the person types, and still takes any
 * typed path. The list sits inside the Add card form rather than in a portal,
 * so the form keeps focus and the board under it never sees the wheel.
 * ponytail: a third hand-built combobox (with the composer and style-system ones); extract a shared one at the fourth.
 */
export function CanvasPathCombobox({
  id,
  value,
  onChange,
  onPick,
  suggest,
  placeholder,
  autoFocus,
  invalid,
  className,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  /** A suggestion was chosen; the field already shows its path. */
  onPick: (path: string) => void;
  suggest?: CanvasSuggestPaths;
  placeholder: string;
  autoFocus?: boolean;
  invalid?: boolean;
  className?: string;
}) {
  const t = useT();
  const listId = useId();
  const [open, setOpen] = useState(suggest !== undefined);
  const [cursor, setCursor] = useState(-1);
  const [loading, setLoading] = useState(false);
  const [results, setResults] = useState<CanvasPathSuggestion[]>([]);
  const asked = useRef(false);

  useEffect(() => {
    if (!suggest) return;
    const controller = new AbortController();
    const timer = setTimeout(
      () => {
        asked.current = true;
        setLoading(true);
        suggest(value, controller.signal)
          .then((next) => {
            if (controller.signal.aborted) return;
            setResults(next);
            setCursor(-1);
          })
          .catch((error: unknown) => {
            if (controller.signal.aborted) return;
            // Suggestions only help; the typed path still works without them.
            emitCanvasWarning('[infinite-canvas] path suggestions failed', error);
            setResults([]);
          })
          .finally(() => {
            if (!controller.signal.aborted) setLoading(false);
          });
      },
      asked.current ? SUGGEST_DELAY_MS : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [suggest, value]);

  const showing = suggest !== undefined && open;
  const pick = (path: string) => {
    onChange(path);
    onPick(path);
    setOpen(false);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (!suggest) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setOpen(true);
      if (results.length === 0) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setCursor((current) => (current + step + results.length + (current < 0 && step < 0 ? 1 : 0)) % results.length);
    } else if (event.key === 'Enter' && showing && results[cursor]) {
      event.preventDefault();
      pick(results[cursor].path);
    } else if (event.key === 'Escape' && showing) {
      // The first Escape closes the list; the next reaches the form and cancels it.
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    }
  };

  const groups = (['artifact', 'workspace'] as const)
    .map((source) => ({
      source,
      label:
        source === 'artifact'
          ? t('infiniteCanvas.ui.sessionArtifacts', 'Session artifacts')
          : t('infiniteCanvas.ui.workspaceFiles', 'Workspace'),
      rows: results.flatMap((entry, index) => (entry.source === source ? [{ entry, index }] : [])),
    }))
    .filter((group) => group.rows.length > 0);

  return (
    <div className="relative">
      <Input
        id={id}
        autoFocus={autoFocus}
        size="sm"
        className={`w-full ${className ?? ''}`}
        placeholder={placeholder}
        value={value}
        autoComplete="off"
        aria-invalid={invalid || undefined}
        {...(suggest
          ? {
              role: 'combobox',
              'aria-expanded': showing,
              'aria-controls': listId,
              'aria-autocomplete': 'list' as const,
              'aria-activedescendant': showing && results[cursor] ? `${listId}-${cursor}` : undefined,
            }
          : {})}
        onChange={(event) => {
          onChange(event.target.value);
          setOpen(true);
        }}
        onBlur={() => setOpen(false)}
        onFocus={() => setOpen(true)}
        onKeyDown={onKeyDown}
      />
      {showing ? (
        <div className="absolute top-full right-0 left-0 z-30 mt-1 flex max-h-64 flex-col overflow-y-auto rounded-md border border-po-border bg-po-panel p-1 shadow-xl">
          {results.length === 0 ? (
            <span role="status" className="flex items-center gap-2 px-2 py-1.5 text-sm text-po-dim">
              {loading ? (
                <>
                  <LoaderIcon aria-hidden className="size-3.5 animate-spin" />
                  {t('infiniteCanvas.ui.searchingFiles', 'Searching files')}
                </>
              ) : (
                t('infiniteCanvas.ui.noMatchingFilesPasteAPath', 'No matching files. Paste a path to add it anyway.')
              )}
            </span>
          ) : null}
          <div
            id={listId}
            role="listbox"
            aria-label={t('infiniteCanvas.ui.suggestedFiles', 'Suggested files')}
            className="flex flex-col"
          >
            {groups.map((group) => (
              <div key={group.source} role="group" aria-label={group.label} className="flex flex-col">
                <span aria-hidden className="px-2 pt-1.5 pb-1 text-sm font-medium text-po-dim">
                  {group.label}
                </span>
                {group.rows.map(({ entry, index }) => {
                  const Icon = IMAGE.test(entry.path) ? ImageIcon : FileIcon;
                  const name = entry.path.slice(entry.path.lastIndexOf('/') + 1).replace(/^artifact:/u, '');
                  return (
                    <OptionRow
                      key={entry.path}
                      id={`${listId}-${index}`}
                      density="compact"
                      tabIndex={-1}
                      active={index === cursor}
                      title={entry.path}
                      // Mouse down keeps focus in the field, so the list does not close before the pick lands.
                      onMouseDown={(event) => {
                        event.preventDefault();
                        pick(entry.path);
                      }}
                      onMouseEnter={() => setCursor(index)}
                    >
                      <Icon aria-hidden className="size-3.5 shrink-0 text-po-dim" />
                      <span className="flex min-w-0 flex-1 flex-col text-left">
                        <span className="truncate text-sm text-po-hi">{name}</span>
                        <span className="truncate text-sm text-po-dim">{entry.path}</span>
                      </span>
                    </OptionRow>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
