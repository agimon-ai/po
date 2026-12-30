import { runBrowserCallback, useT } from '@agimon-ai/po-core/web';
import { useEffect, useRef, useState, type PointerEvent } from 'react';

import {
  authorHtmlImageBlob,
  authorHtmlInspectRequest,
  buildAuthorHtmlSource,
  parseAuthorHtmlMessage,
  type AuthorHtmlInspection,
  type AuthorHtmlView as AuthorHtmlFrameView,
} from '../_lib/authorHtml';
import { appendAuthorStrokePoint, authorStrokeBounds, normalizedAuthorRectangle } from '../_lib/authorRegions';
import type {
  AuthorDisplayedRegion,
  AuthorNormalizedPoint,
  AuthorNormalizedRect,
  AuthorToolMode,
} from '../_lib/authorViewportTypes';
import {
  authorSessionWorkspace,
  setAuthorRegionCandidate,
  type AuthorWorkspaceDocument,
} from '../_lib/authorWorkspaceStore';
import { ORDINAL_BADGE, REGION_FRAME } from './AuthorMediaView';

const INSPECT_TIMEOUT_MS = 4000;

interface Drag {
  x: number;
  y: number;
  pointerId: number;
  mode: 'mark' | 'comment' | 'draw';
  points: readonly AuthorNormalizedPoint[];
}

function Stroke({ points, testId }: { points: readonly AuthorNormalizedPoint[]; testId: string }) {
  return (
    <svg
      data-testid={testId}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
      viewBox="0 0 1000 1000"
      preserveAspectRatio="none"
    >
      <polyline
        points={points.map((point) => `${String(point.x * 1000)},${String(point.y * 1000)}`).join(' ')}
        fill="none"
        stroke="currentColor"
        strokeWidth="5"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="text-po-magenta"
      />
    </svg>
  );
}

function Pin({ ordinal, left, top }: { ordinal?: number; left: string; top: string }) {
  return (
    <span
      data-author-point={ordinal}
      data-testid={ordinal === undefined ? 'author-html-point-selection' : undefined}
      className={`pointer-events-none absolute z-10 flex h-6 min-w-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 px-1 text-sm font-semibold ${ordinal === undefined ? 'border-po-magenta bg-po-panel text-po-magenta' : 'border-po-panel bg-po-magenta text-po-rail'}`}
      style={{ left, top }}
    >
      {ordinal ?? '•'}
    </span>
  );
}

const percent = (value: number) => `${String(value * 100)}%`;

/**
 * Renders an HTML document in a sandboxed frame (scripts on, no same-origin access)
 * and marks it. Marks name the element under them; the page never receives Po state.
 */
export function AuthorHtmlView({
  sessionId,
  document: source,
  activeTool,
  displayedRegions,
  pendingCandidate = false,
}: {
  sessionId: string;
  document: AuthorWorkspaceDocument;
  activeTool: AuthorToolMode;
  displayedRegions: readonly AuthorDisplayedRegion[];
  pendingCandidate?: boolean;
}) {
  const t = useT();
  const frame = useRef<HTMLIFrameElement>(null);
  const drag = useRef<Drag | undefined>(undefined);
  const nextId = useRef(1);
  const pending = useRef(new Map<number, (inspection: AuthorHtmlInspection | undefined) => void>());
  const [page, setPage] = useState<{ html: string; missing: readonly string[] }>();
  const [error, setError] = useState<string>();
  const [view, setView] = useState<AuthorHtmlFrameView>();
  const [selection, setSelection] = useState<{ rect?: AuthorNormalizedRect; point?: AuthorNormalizedPoint }>();
  const [stroke, setStroke] = useState<readonly AuthorNormalizedPoint[]>();
  const annotating = (activeTool === 'mark' || activeTool === 'comment' || activeTool === 'draw') && !pendingCandidate;

  useEffect(() => {
    const controller = new AbortController();
    setError(undefined);
    void buildAuthorHtmlSource(sessionId, source.path, source.content ?? '', controller.signal)
      .then((built) => {
        if (!controller.signal.aborted) setPage(built);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => controller.abort();
  }, [sessionId, source.path, source.content]);

  useEffect(() => {
    const waiting = pending.current;
    const receive = (event: MessageEvent) => {
      if (frame.current === null || event.source !== frame.current.contentWindow) return;
      const message = parseAuthorHtmlMessage(event.data);
      if (message === undefined) return;
      if (message.type === 'view') {
        const { type: _type, ...next } = message;
        setView(next);
        return;
      }
      const { type: _type, ...inspection } = message;
      setView(inspection.view);
      waiting.get(inspection.id)?.(inspection);
      waiting.delete(inspection.id);
    };
    window.addEventListener('message', receive);
    return () => {
      window.removeEventListener('message', receive);
      for (const resolve of waiting.values()) resolve(undefined);
      waiting.clear();
    };
  }, []);

  useEffect(() => {
    drag.current = undefined;
    setStroke(undefined);
    if (!pendingCandidate) setSelection(undefined);
  }, [activeTool, pendingCandidate, source.version]);

  const inspect = (rect: { x: number; y: number; width: number; height: number }) =>
    runBrowserCallback<AuthorHtmlInspection | undefined>(({ resolve }) => {
      const target = frame.current?.contentWindow;
      if (target === null || target === undefined) {
        resolve(undefined);
        return;
      }
      const id = nextId.current++;
      const timer = setTimeout(() => {
        pending.current.delete(id);
        resolve(undefined);
      }, INSPECT_TIMEOUT_MS);
      pending.current.set(id, (inspection) => {
        resolve(inspection);
      });
      // The frame has an opaque origin, so '*' is the only deliverable target; the request carries no Po data.
      target.postMessage(authorHtmlInspectRequest(id, rect), '*');
      return () => {
        clearTimeout(timer);
        pending.current.delete(id);
      };
    });

  const relative = (event: PointerEvent<HTMLDivElement>, bounds: DOMRect): AuthorNormalizedPoint => ({
    x: Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width)),
    y: Math.min(1, Math.max(0, (event.clientY - bounds.top) / bounds.height)),
  });

  const finish = async (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (current === undefined || current.pointerId !== event.pointerId) return;
    drag.current = undefined;
    const bounds = event.currentTarget.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) return;
    const point = relative(event, bounds);
    const points = current.mode === 'draw' ? appendAuthorStrokePoint(current.points, point) : undefined;
    const rect =
      current.mode === 'draw'
        ? authorStrokeBounds(points ?? [])
        : current.mode === 'mark'
          ? normalizedAuthorRectangle(bounds, {
              left: current.x,
              top: current.y,
              right: event.clientX,
              bottom: event.clientY,
            })
          : undefined;
    setStroke(undefined);
    if (current.mode !== 'comment' && !rect) return;
    setSelection(current.mode === 'draw' ? undefined : current.mode === 'mark' ? { rect: rect! } : { point });
    const focused = authorSessionWorkspace(sessionId).focusedDocument;
    if (!focused || focused.path !== source.path) return;
    const target = rect ?? { ...point, width: 0, height: 0 };
    const inspection = await inspect({
      x: target.x * bounds.width,
      y: target.y * bounds.height,
      width: target.width * bounds.width,
      height: target.height * bounds.height,
    });
    if (authorSessionWorkspace(sessionId).focusedDocument?.generation !== focused.generation) return;
    const frameView = inspection?.view ??
      view ?? { scrollX: 0, scrollY: 0, width: bounds.width, height: bounds.height };
    const evidence = inspection?.image === undefined ? undefined : authorHtmlImageBlob(inspection.image);
    const element = inspection?.element;
    setAuthorRegionCandidate(sessionId, source.path, {
      documentPath: source.path,
      revision: source.version,
      sourceSha256: source.sourceSha256,
      mode: current.mode === 'comment' ? 'point' : 'region',
      anchor:
        current.mode === 'comment'
          ? { kind: 'html-point', point, ...(element === undefined ? {} : { element }) }
          : { kind: 'html-rect', rect: rect!, ...(element === undefined ? {} : { element }) },
      ...(inspection?.quote === undefined ? {} : { quote: inspection.quote }),
      ...(points === undefined ? {} : { stroke: points }),
      viewport: frameView,
      ...(evidence === undefined ? {} : { evidence, thumbnailUrl: URL.createObjectURL(evidence) }),
      createdAt: Date.now(),
    });
  };

  // Saved marks follow the page: shift by how far it scrolled since the mark was captured.
  const placed = (region: AuthorDisplayedRegion['region']) => {
    const captured = region.viewport;
    const width = view?.width ?? captured.width;
    const height = view?.height ?? captured.height;
    return {
      dx: ((captured.scrollX ?? 0) - (view?.scrollX ?? captured.scrollX ?? 0)) / width,
      dy: ((captured.scrollY ?? 0) - (view?.scrollY ?? captured.scrollY ?? 0)) / height,
      sx: captured.width / width,
      sy: captured.height / height,
    };
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="relative flex min-h-0 flex-1 bg-po-deep/50">
        {page === undefined ? (
          <p className="m-auto text-po-dim">
            {error === undefined
              ? t('author.ui.loadingPage', 'Loading page...')
              : t('author.ui.pageUnavailable', 'Page unavailable.')}
          </p>
        ) : (
          <iframe
            ref={frame}
            data-testid="author-html-frame"
            title={t('author.ui.rendered', 'Rendered {path}', { path: source.path })}
            sandbox="allow-scripts"
            srcDoc={page.html}
            className="h-full w-full flex-1 border-0 bg-white"
          />
        )}
        <div
          data-testid="author-html-overlay"
          className="absolute inset-0 overflow-hidden"
          style={{
            pointerEvents: annotating ? 'auto' : 'none',
            cursor: activeTool === 'mark' || activeTool === 'draw' ? 'crosshair' : undefined,
            touchAction: annotating ? 'none' : 'auto',
          }}
          onPointerDown={(event) => {
            if (event.button !== 0 || !annotating || page === undefined) return;
            event.preventDefault();
            setSelection(undefined);
            const bounds = event.currentTarget.getBoundingClientRect();
            drag.current = {
              x: event.clientX,
              y: event.clientY,
              pointerId: event.pointerId,
              mode: activeTool as Drag['mode'],
              points: activeTool === 'draw' ? [relative(event, bounds)] : [],
            };
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            const current = drag.current;
            if (current?.pointerId !== event.pointerId) return;
            const bounds = event.currentTarget.getBoundingClientRect();
            if (current.mode === 'draw') {
              current.points = appendAuthorStrokePoint(current.points, relative(event, bounds));
              setStroke(current.points);
            } else if (current.mode === 'mark') {
              const rect = normalizedAuthorRectangle(bounds, {
                left: current.x,
                top: current.y,
                right: event.clientX,
                bottom: event.clientY,
              });
              setSelection(rect === null ? undefined : { rect });
            }
          }}
          onPointerUp={(event) => void finish(event)}
          onPointerCancel={() => {
            drag.current = undefined;
            setStroke(undefined);
            setSelection(undefined);
          }}
        >
          {selection?.rect === undefined ? null : (
            <div
              data-testid="author-html-selection"
              className="pointer-events-none absolute border-2 border-dashed border-po-magenta bg-po-magenta/10"
              style={{
                left: percent(selection.rect.x),
                top: percent(selection.rect.y),
                width: percent(selection.rect.width),
                height: percent(selection.rect.height),
              }}
            />
          )}
          {selection?.point === undefined ? null : (
            <Pin left={percent(selection.point.x)} top={percent(selection.point.y)} />
          )}
          {stroke === undefined ? null : <Stroke points={stroke} testId="author-html-stroke-selection" />}
          {displayedRegions.map(({ ordinal, region }) => {
            const { anchor } = region;
            if (anchor.kind !== 'html-rect' && anchor.kind !== 'html-point') return null;
            const { dx, dy, sx, sy } = placed(region);
            if (region.stroke !== undefined) {
              return (
                <div
                  key={region.id}
                  className="pointer-events-none absolute"
                  style={{ left: percent(dx), top: percent(dy), width: percent(sx), height: percent(sy) }}
                >
                  <Stroke points={region.stroke} testId="author-html-stroke" />
                  <Pin ordinal={ordinal} left={percent(region.stroke[0]!.x)} top={percent(region.stroke[0]!.y)} />
                </div>
              );
            }
            if (anchor.kind === 'html-point') {
              return (
                <Pin
                  key={region.id}
                  ordinal={ordinal}
                  left={percent(dx + anchor.point.x * sx)}
                  top={percent(dy + anchor.point.y * sy)}
                />
              );
            }
            return (
              <div
                key={region.id}
                data-author-region={ordinal}
                className={REGION_FRAME}
                style={{
                  left: percent(dx + anchor.rect.x * sx),
                  top: percent(dy + anchor.rect.y * sy),
                  width: percent(anchor.rect.width * sx),
                  height: percent(anchor.rect.height * sy),
                }}
              >
                <span className={ORDINAL_BADGE}>{ordinal}</span>
              </div>
            );
          })}
        </div>
      </div>
      {error !== undefined || (page?.missing.length ?? 0) > 0 ? (
        <footer className="shrink-0 border-t border-po-border bg-po-bg px-3 py-1.5 text-sm">
          {error === undefined ? (
            <span className="text-po-dim">
              {t('author.ui.notFound', 'Not found:')} {page?.missing.join(', ')}
            </span>
          ) : (
            <output className="text-po-red">{error}</output>
          )}
        </footer>
      ) : null}
    </div>
  );
}
