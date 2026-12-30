import { useT } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';
import { useEffect, type ReactNode } from 'react';

import type { DocumentFragment } from '../../../../../types/structuredDocuments';
import { registerAuthorGridResolver } from '../_lib/authorGrid';
import { authorSlideNumber, authorStructuredCell, authorStructuredTables } from '../_lib/authorStructuredLayout';
import type { AuthorDisplayedRegion } from '../_lib/authorViewportTypes';
import {
  reviseAuthorFragment,
  setAuthorRegionCandidate,
  type AuthorWorkspaceDocument,
} from '../_lib/authorWorkspaceStore';
import { ORDINAL_BADGE, REGION_FRAME } from './AuthorMediaView';

export function AuthorStructuredView({
  sessionId,
  document,
  displayedRegions,
  readOnly = false,
}: {
  sessionId: string;
  document: AuthorWorkspaceDocument;
  displayedRegions: readonly AuthorDisplayedRegion[];
  /** Session artifacts: every cell shows but never takes edits. */
  readOnly?: boolean;
}) {
  const t = useT();
  useEffect(
    () =>
      registerAuthorGridResolver(sessionId, (cell, geometry) => {
        const { originX = 0, originY = 0, width, height } = geometry.viewport;
        const element = window.document.elementFromPoint(
          originX + cell.center.x * width,
          originY + cell.center.y * height,
        );
        const fragmentId = element?.closest<HTMLElement>('[data-author-fragment]')?.dataset.authorFragment;
        const fragment = document.fragments?.find((candidate) => candidate.id === fragmentId);
        // A read-only cell still takes a mark: the note is feedback, only its text stays uneditable.
        if (fragment === undefined) return undefined;
        if (document.kind === 'csv' || document.kind === 'xlsx') {
          return {
            anchor: { kind: 'cell', fragmentId: fragment.id, location: fragment.location },
            quote: fragment.text,
          };
        }
        const slide = authorSlideNumber(fragment.location);
        if (slide === undefined) return undefined;
        return {
          anchor: { kind: 'slide-element', fragmentId: fragment.id, location: fragment.location, slide },
          quote: fragment.text,
        };
      }),
    [document.fragments, document.kind, document.version, sessionId],
  );
  const displayedByFragment = new Map(
    displayedRegions.flatMap(({ ordinal, region }) =>
      region.anchor.kind === 'cell' || region.anchor.kind === 'slide-element'
        ? [[region.anchor.fragmentId, ordinal] as const]
        : [],
    ),
  );
  const cells = document.kind === 'csv' || document.kind === 'xlsx';
  const fragments = document.fragments ?? [];
  // One marked, editable fragment. A plain function, not a component, so each call stays inline.
  const fragmentBox = (fragment: DocumentFragment, label: string, wide: boolean): ReactNode => {
    const ordinal = displayedByFragment.get(fragment.id);
    const locked = readOnly || fragment.readOnly === true;
    const slide = authorSlideNumber(fragment.location);
    return (
      <div
        key={fragment.id}
        data-author-fragment={fragment.id}
        data-author-region={ordinal}
        className={`relative space-y-1 ${wide ? '' : 'w-44'}`}
      >
        {ordinal !== undefined ? (
          <span aria-hidden="true" className={REGION_FRAME} style={{ inset: -4 }}>
            <span className={ORDINAL_BADGE}>{ordinal}</span>
          </span>
        ) : null}
        <textarea
          aria-label={label}
          value={fragment.text}
          readOnly={locked}
          title={
            fragment.readOnly === true
              ? t(
                  'author.ui.readOnlyAFormulaRichTextOrAProtectedSheet',
                  'Read-only: a formula, rich text or a protected sheet',
                )
              : undefined
          }
          className={`block w-full rounded border p-2 text-base ${locked ? 'cursor-default border-dashed border-po-border-soft bg-po-bg text-po-dim' : 'border-po-border bg-po-deep text-po-text'}`}
          onChange={(event) => reviseAuthorFragment(sessionId, document.path, fragment.id, event.target.value)}
        />
        <Button
          size="sm"
          variant="ghost"
          className="min-h-11"
          aria-label={t('author.ui.markItem', 'Mark {item}', { item: label })}
          disabled={!cells && slide === undefined}
          onClick={(event) => {
            const bounds = event.currentTarget.getBoundingClientRect();
            if (!cells && slide === undefined) return;
            setAuthorRegionCandidate(sessionId, document.path, {
              documentPath: document.path,
              revision: document.version,
              sourceSha256: document.sourceSha256,
              quote: fragment.text,
              anchor:
                cells || slide === undefined
                  ? { kind: 'cell', fragmentId: fragment.id, location: fragment.location }
                  : { kind: 'slide-element', fragmentId: fragment.id, location: fragment.location, slide },
              viewport: { width: bounds.width, height: bounds.height },
              createdAt: Date.now(),
            });
          }}
        >
          {t('author.ui.mark', 'Mark')}
        </Button>
      </div>
    );
  };
  if (cells) {
    const { tables, loose } = authorStructuredTables(document.kind, fragments);
    const cellLabel = (fragment: DocumentFragment) => {
      const cell = authorStructuredCell(document.kind, fragment.location);
      return cell ? t('author.ui.cellLabel', 'Cell {cell}', { cell: cell.label }) : fragment.location;
    };
    return (
      <div data-testid="author-structured" className="min-h-0 flex-1 space-y-4 overflow-auto p-4">
        {tables.map((table) => (
          <section key={table.name} className="space-y-1">
            {table.name ? <h3 className="text-sm text-po-dim">{table.name}</h3> : null}
            <table className="border-separate border-spacing-2 text-left">
              <thead>
                <tr>
                  <td />
                  {table.columns.map((column) => (
                    <th key={column} scope="col" className="text-sm font-medium text-po-dim">
                      {column}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {table.rows.map(({ row, cells: rowCells }) => (
                  <tr key={row}>
                    <th scope="row" className="align-top text-sm font-medium text-po-dim">
                      {row}
                    </th>
                    {rowCells.map((fragment, index) => (
                      <td key={table.columns[index]} className="align-top">
                        {fragment ? fragmentBox(fragment, cellLabel(fragment), false) : null}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ))}
        {loose.map((fragment) => fragmentBox(fragment, cellLabel(fragment), true))}
      </div>
    );
  }
  // Slides: one card per slide, its text runs in order.
  const slides = new Map<string, { number?: number; fragments: DocumentFragment[] }>();
  for (const fragment of fragments) {
    const number = authorSlideNumber(fragment.location);
    const key = number === undefined ? fragment.location : String(number);
    const slide = slides.get(key) ?? { number, fragments: [] };
    slide.fragments.push(fragment);
    slides.set(key, slide);
  }
  return (
    <div data-testid="author-structured" className="min-h-0 flex-1 space-y-3 overflow-auto p-4">
      <p className="text-sm text-po-dim">
        {t('author.ui.slideTextViewNotALayoutFaithfulRendering', 'Slide text view, not a layout-faithful rendering.')}
      </p>
      {[...slides].map(([key, slide]) => {
        const title =
          slide.number === undefined ? key : t('author.ui.slideLabel', 'Slide {number}', { number: slide.number });
        return (
          <section key={key} className="space-y-2 rounded-lg border border-po-border bg-po-panel p-3">
            <h3 className="text-sm font-medium text-po-text">{title}</h3>
            {slide.fragments.map((fragment, index) =>
              fragmentBox(
                fragment,
                slide.fragments.length > 1
                  ? t('author.ui.slideTextLabel', '{slide}, text {number}', { slide: title, number: index + 1 })
                  : title,
                true,
              ),
            )}
          </section>
        );
      })}
    </div>
  );
}
