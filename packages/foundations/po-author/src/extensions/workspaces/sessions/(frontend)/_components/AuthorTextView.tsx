import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  CodeEditor,
  Markdown,
  type CodeEditorController,
  type MarkdownMediaReview,
} from '@agimon-ai/po-web-components';
import { useCallback, useEffect, useRef, useState, type PointerEvent } from 'react';

import { authorMarkdownImagePath, authorSessionFileUrl, isMermaidPath } from '../_lib/authorFiles';
import { registerAuthorGridResolver } from '../_lib/authorGrid';
import { authorLineRange } from '../_lib/authorLineRange';
import {
  authorMarkdownFormats,
  authorMarkdownFormat,
  authorSourceLine,
  locateRenderedRuns,
  type AuthorMarkdownFormat,
} from '../_lib/authorMarkdownText';
import { loadAuthorMedia } from '../_lib/authorMedia';
import type {
  AuthorAnnotationCandidate,
  AuthorAnnotationMode,
  AuthorDisplayedRegion,
  AuthorToolMode,
} from '../_lib/authorViewportTypes';
import {
  authorDocument,
  reviseAuthorDocument,
  setAuthorRegionCandidate,
  type AuthorWorkspaceDocument,
} from '../_lib/authorWorkspaceStore';
import { AuthorFormattingSheet } from './AuthorFormattingSheet';

/** The blocks Comment marks in the reading view: one paragraph, item, heading, quote or code block. */
const COMMENT_BLOCKS = 'p,li,h1,h2,h3,h4,h5,h6,pre,blockquote,td,th';

/** The CSS highlight that paints unsent notes on the reading view. */
// ponytail: one registry name for every reading view; only the open tab renders, so they never overlap.
const NOTE_HIGHLIGHT = 'po-author-note';

/** The label shown for the passage being marked, before it has feedback. */
const CANDIDATE_LABEL = '•';

interface Mark {
  label: string;
  from: number;
  to: number;
}

interface Badge {
  label: string;
  left: number;
  top: number;
}

/** Rendered text in reading order, minus diagrams and controls that are not document text. */
function renderedRuns(article: HTMLElement): Text[] {
  const walker = article.ownerDocument.createTreeWalker(article, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest('svg,button,[aria-hidden="true"]')
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT,
  });
  const runs: Text[] = [];
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) runs.push(node as Text);
  return runs;
}

/** Maps a range over the rendered page back to the Markdown source it came from. */
function sourceRange(article: HTMLElement, source: string, range: Range): { from: number; to: number } | undefined {
  const runs = renderedRuns(article);
  const offsets = locateRenderedRuns(
    source,
    runs.map((run) => run.data),
  );
  let from: number | undefined;
  let to: number | undefined;
  runs.forEach((run, index) => {
    const at = offsets[index];
    if (at === undefined || !range.intersectsNode(run)) return;
    from ??= at + (run === range.startContainer ? range.startOffset : 0);
    to = Math.min(source.length, at + (run === range.endContainer ? range.endOffset : run.data.length));
  });
  return from === undefined || to === undefined || to <= from ? undefined : { from, to };
}

/** The rendered text a source range covers: the way back from a note to the page. */
function renderedRange(article: HTMLElement, source: string, from: number, to: number): Range | undefined {
  const runs = renderedRuns(article);
  const offsets = locateRenderedRuns(
    source,
    runs.map((run) => run.data),
  );
  let first: { run: Text; offset: number } | undefined;
  let last: { run: Text; offset: number } | undefined;
  runs.forEach((run, index) => {
    const at = offsets[index];
    if (at === undefined || at + run.data.length <= from || at >= to) return;
    first ??= { run, offset: Math.max(0, from - at) };
    last = { run, offset: Math.min(run.data.length, to - at) };
  });
  if (first === undefined || last === undefined) return undefined;
  const range = article.ownerDocument.createRange();
  range.setStart(first.run, first.offset);
  range.setEnd(last.run, last.offset);
  return range;
}

/** The rendered text a dragged box covers, run by run. */
function rangeInBox(article: HTMLElement, box: DOMRect): Range | undefined {
  const probe = article.ownerDocument.createRange();
  const covered = renderedRuns(article).filter((run) => {
    probe.selectNodeContents(run);
    return [...probe.getClientRects()].some(
      (rect) => rect.right > box.left && rect.left < box.right && rect.bottom > box.top && rect.top < box.bottom,
    );
  });
  const first = covered[0];
  const last = covered.at(-1);
  if (first === undefined || last === undefined) return undefined;
  probe.setStart(first, 0);
  probe.setEnd(last, last.data.length);
  return probe;
}

interface Box {
  pointerId: number;
  x: number;
  y: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

export { authorLineRange };

export function AuthorTextView({
  sessionId,
  document,
  preview,
  activeTool = 'select',
  displayedRegions,
  candidate,
  renderMediaReview,
  readOnly = false,
  reveal,
}: {
  sessionId: string;
  document: AuthorWorkspaceDocument;
  preview: boolean;
  activeTool?: AuthorToolMode;
  displayedRegions: readonly AuthorDisplayedRegion[];
  /** The passage being marked; drawn with the saved notes so the person sees what the rail asks about. */
  candidate?: AuthorAnnotationCandidate;
  renderMediaReview?: MarkdownMediaReview;
  /** Session artifacts: the source shows but never takes edits. */
  readOnly?: boolean;
  /** A 1-based line to scroll to and select once the source editor is ready. */
  reveal?: { line: number; column?: number };
}) {
  const t = useT();
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<CodeEditorController>(null);
  const article = useRef<HTMLElement>(null);
  const selected = useRef({ from: 0, to: 0 });
  const [box, setBox] = useState<Box>();
  const [notice, setNotice] = useState<string>();
  const [badges, setBadges] = useState<readonly Badge[]>([]);
  const [formattingOpen, setFormattingOpen] = useState(false);
  const formattingRange = useRef<
    { from: number; to: number; content: string; path: string; sessionId: string } | undefined
  >(undefined);
  const pendingFormat = useRef<AuthorMarkdownFormat | undefined>(undefined);
  const formatting = !preview && document.kind === 'markdown' && !isMermaidPath(document.path);
  useEffect(() => {
    formattingRange.current = undefined;
    pendingFormat.current = undefined;
    setFormattingOpen(false);
  }, [sessionId, document.path, formatting]);
  const marks: Mark[] = [
    ...displayedRegions.flatMap(({ ordinal, region }) =>
      region.anchor.kind === 'text-range'
        ? [{ label: String(ordinal), from: region.anchor.startOffset, to: region.anchor.endOffset }]
        : [],
    ),
    ...(candidate?.anchor.kind === 'text-range'
      ? [{ label: CANDIDATE_LABEL, from: candidate.anchor.startOffset, to: candidate.anchor.endOffset }]
      : []),
  ];
  // The regions array is rebuilt on every render; effects key on what the marks are, not on its identity.
  const marksKey = JSON.stringify(marks);
  useEffect(
    () =>
      registerAuthorGridResolver(sessionId, (cell, geometry) => {
        if (preview || editor.current === null) return undefined;
        const { originX = 0, originY = 0, width, height } = geometry.viewport;
        const range = editor.current.resolveViewportRegion({
          left: originX + cell.rect.x * width,
          top: originY + cell.rect.y * height,
          right: originX + (cell.rect.x + cell.rect.width) * width,
          bottom: originY + (cell.rect.y + cell.rect.height) * height,
        });
        if (range === null || range.from === range.to) return undefined;
        return {
          anchor: {
            kind: 'text-range',
            startOffset: range.from,
            endOffset: range.to,
            startLine: range.startLine,
            endLine: range.endLine,
          },
          quote: range.text,
        };
      }),
    [preview, sessionId],
  );
  useEffect(() => {
    editor.current?.setMarkedRanges(JSON.parse(marksKey) as Mark[]);
  }, [marksKey]);
  useEffect(() => {
    const root = article.current;
    const frame = root?.parentElement;
    if (!preview || !root || !frame) return undefined;
    const paint = () => {
      const source = document.content ?? '';
      const placed = (JSON.parse(marksKey) as Mark[]).flatMap((mark) => {
        const range = renderedRange(root, source, mark.from, mark.to);
        return range === undefined ? [] : [{ label: mark.label, range }];
      });
      if (typeof CSS !== 'undefined' && 'highlights' in CSS)
        CSS.highlights.set(NOTE_HIGHLIGHT, new Highlight(...placed.map(({ range }) => range)));
      const origin = frame.getBoundingClientRect();
      setBadges(
        placed.map(({ label, range }) => {
          const rect = range.getClientRects()[0] ?? range.getBoundingClientRect();
          return { label, left: rect.left - origin.left, top: rect.top - origin.top };
        }),
      );
    };
    paint();
    // Images and diagrams load after the text, so the marks move with the page.
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(paint);
    observer?.observe(root);
    return () => {
      observer?.disconnect();
      if (typeof CSS !== 'undefined' && 'highlights' in CSS) CSS.highlights.delete(NOTE_HIGHLIGHT);
    };
  }, [preview, marksKey, document.content]);
  const lines = (document.content ?? '').split('\n').length;
  const revealLine = reveal?.line;
  const revealColumn = reveal?.column;
  const hasContent = document.content !== undefined;
  useEffect(() => {
    if (preview || revealLine === undefined || !hasContent) return undefined;
    let frame = 0;
    let tries = 0;
    // The editor mounts a frame after the text arrives, so wait briefly for its controller.
    const attempt = () => {
      const range = authorLineRange(authorDocument(sessionId, document.path)?.content ?? '', revealLine, revealColumn);
      if (editor.current !== null && range !== undefined) editor.current.revealAndSelect(range);
      else if (tries++ < 30) frame = requestAnimationFrame(attempt);
    };
    attempt();
    return () => cancelAnimationFrame(frame);
  }, [preview, revealLine, revealColumn, hasContent, sessionId, document.path]);
  const loadImage = useCallback(
    async (imagePath: string) => {
      const path = authorMarkdownImagePath(document.path, imagePath);
      return { ...(await loadAuthorMedia(authorSessionFileUrl(sessionId, path), new AbortController().signal)), path };
    },
    [sessionId, document.path],
  );
  const format = (style: AuthorMarkdownFormat, range = selected.current) => {
    const current = authorDocument(sessionId, document.path);
    if (!current || editor.current === null) return;
    const { from, to } = range;
    const edit = authorMarkdownFormat(current.content ?? '', from, to, style);
    editor.current.applyEdits([{ from: edit.from, to: edit.to, insert: edit.insert }]);
    editor.current.revealAndSelect(edit.select);
    editor.current.focus();
  };
  const captureFormattingRange = () => {
    const current = authorDocument(sessionId, document.path);
    if (!current || editor.current === null) {
      setNotice(
        t('author.ui.theEditorIsStillLoadingTryFormattingAgain', 'The editor is still loading. Try formatting again.'),
      );
      return;
    }
    formattingRange.current = { ...selected.current, content: current.content ?? '', path: current.path, sessionId };
  };
  const closeFormatting = (event: Event) => {
    event.preventDefault();
    const range = formattingRange.current;
    const style = pendingFormat.current;
    formattingRange.current = undefined;
    pendingFormat.current = undefined;
    if (!range || range.sessionId !== sessionId || range.path !== document.path) return;
    const current = authorDocument(sessionId, document.path);
    if (style !== undefined) {
      if ((current?.content ?? '') !== range.content) {
        setNotice(
          t(
            'author.ui.textChangedWhileFormattingWasOpenSelectItAgain',
            'Text changed while formatting was open. Select it again.',
          ),
        );
        editor.current?.focus();
        return;
      }
      format(style, range);
    } else {
      if ((current?.content ?? '') === range.content) editor.current?.revealAndSelect(range);
      editor.current?.focus();
    }
  };
  /** Makes a source range the annotation candidate the rail asks feedback for. */
  const markSource = (found: { from: number; to: number } | undefined, mode: AuthorAnnotationMode, missing: string) => {
    const current = authorDocument(sessionId, document.path);
    const bounds = host.current?.getBoundingClientRect();
    if (!current || !bounds) return;
    if (found === undefined || found.to <= found.from) {
      setNotice(missing);
      return;
    }
    const source = current.content ?? '';
    setNotice(undefined);
    setAuthorRegionCandidate(sessionId, document.path, {
      documentPath: current.path,
      revision: current.version,
      sourceSha256: current.sourceSha256,
      mode,
      quote: source.slice(found.from, found.to),
      anchor: {
        kind: 'text-range',
        startOffset: found.from,
        endOffset: found.to,
        startLine: authorSourceLine(source, found.from),
        endLine: authorSourceLine(source, found.to),
      },
      viewport: { width: bounds.width, height: bounds.height },
      createdAt: Date.now(),
    });
  };
  const markRendered = (range: Range, mode: AuthorAnnotationMode) => {
    if (article.current === null) return;
    markSource(
      sourceRange(article.current, authorDocument(sessionId, document.path)?.content ?? '', range),
      mode,
      t(
        'author.ui.thatPartOfThePageHasNoSourceTextToMarkPress',
        'That part of the page has no source text to mark. Press Edit to select it in the source.',
      ),
    );
  };
  const markSelection = () => {
    if (activeTool !== 'select' || article.current === null) return;
    const selection = window.getSelection();
    if (selection === null || selection.isCollapsed || selection.rangeCount === 0) return;
    const range = selection.getRangeAt(0);
    if (article.current.contains(range.commonAncestorContainer)) markRendered(range, 'region');
  };
  const annotating = activeTool === 'mark' || activeTool === 'comment';
  const drawBox = (event: PointerEvent<HTMLDivElement>, start: Box): Box => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - bounds.left;
    const y = event.clientY - bounds.top;
    return {
      ...start,
      left: Math.min(start.x, x),
      top: Math.min(start.y, y),
      width: Math.abs(x - start.x),
      height: Math.abs(y - start.y),
    };
  };
  /** Region and Comment over the source editor: a dragged stretch of text, or the clicked line. */
  const finishSourceAnnotation = (event: PointerEvent<HTMLDivElement>, started: Box) => {
    const source = authorDocument(sessionId, document.path)?.content ?? '';
    if (editor.current === null) return;
    if (activeTool === 'comment') {
      const hit = editor.current.resolveViewportRegion({
        left: event.clientX,
        top: event.clientY,
        right: event.clientX,
        bottom: event.clientY,
      });
      const lineStart = hit === null ? 0 : source.lastIndexOf('\n', hit.from - 1) + 1;
      const lineEnd = hit === null ? -1 : source.indexOf('\n', hit.from);
      markSource(
        hit === null ? undefined : { from: lineStart, to: lineEnd === -1 ? source.length : lineEnd },
        'point',
        t('author.ui.clickALineWithTextToCommentOnIt', 'Click a line with text to comment on it.'),
      );
      return;
    }
    const drawn = drawBox(event, started);
    if (drawn.width < 4 && drawn.height < 4) return;
    const overlay = event.currentTarget.getBoundingClientRect();
    const hit = editor.current.resolveViewportRegion({
      left: overlay.left + drawn.left,
      top: overlay.top + drawn.top,
      right: overlay.left + drawn.left + drawn.width,
      bottom: overlay.top + drawn.top + drawn.height,
    });
    markSource(
      hit === null ? undefined : { from: hit.from, to: hit.to },
      'region',
      t('author.ui.dragOverSomeTextToMarkIt', 'Drag over some text to mark it.'),
    );
  };
  const finishAnnotation = (event: PointerEvent<HTMLDivElement>) => {
    const started = box;
    setBox(undefined);
    if (started === undefined || started.pointerId !== event.pointerId) return;
    if (!preview) {
      finishSourceAnnotation(event, started);
      return;
    }
    if (article.current === null) return;
    if (activeTool === 'comment') {
      const block = window.document
        .elementsFromPoint(event.clientX, event.clientY)
        .find((element) => article.current?.contains(element) && element.closest(COMMENT_BLOCKS) !== null)
        ?.closest(COMMENT_BLOCKS);
      if (!block) return;
      const range = window.document.createRange();
      range.selectNodeContents(block);
      markRendered(range, 'point');
      return;
    }
    const drawn = drawBox(event, started);
    if (drawn.width < 4 || drawn.height < 4) return;
    const overlay = event.currentTarget.getBoundingClientRect();
    const range = rangeInBox(
      article.current,
      new DOMRect(overlay.left + drawn.left, overlay.top + drawn.top, drawn.width, drawn.height),
    );
    if (range === undefined) {
      setNotice(t('author.ui.dragOverSomeTextToMarkIt', 'Drag over some text to mark it.'));
      return;
    }
    markRendered(range, 'region');
  };
  const overlay = annotating ? (
    <div
      data-testid="author-text-overlay"
      className={`absolute inset-0 z-10 touch-none ${activeTool === 'mark' ? 'cursor-crosshair' : 'cursor-pointer'}`}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        const bounds = event.currentTarget.getBoundingClientRect();
        const x = event.clientX - bounds.left;
        const y = event.clientY - bounds.top;
        setBox({ pointerId: event.pointerId, x, y, left: x, top: y, width: 0, height: 0 });
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (activeTool === 'mark' && box?.pointerId === event.pointerId) setBox(drawBox(event, box));
      }}
      onPointerUp={finishAnnotation}
      onPointerCancel={() => setBox(undefined)}
      // Over the editor the overlay is a sibling of its scroller, so it hands the wheel on.
      onWheel={(event) =>
        preview
          ? undefined
          : host.current?.querySelector('.cm-scroller')?.scrollBy({ left: event.deltaX, top: event.deltaY })
      }
    >
      {box === undefined || activeTool !== 'mark' ? null : (
        <div
          data-testid="author-text-selection"
          className="pointer-events-none absolute border-2 border-dashed border-po-magenta bg-po-magenta/10"
          style={{ left: box.left, top: box.top, width: box.width, height: box.height }}
        />
      )}
    </div>
  ) : null;
  return (
    <div ref={host} className="flex min-h-0 flex-1 flex-col">
      {formatting ? (
        <div
          role="toolbar"
          aria-label={t('author.ui.formatMarkdown', 'Format Markdown')}
          data-testid="author-format-toolbar"
          className="hidden shrink-0 items-center gap-1 border-b border-po-border bg-po-bg px-3 py-1.5 [@media(pointer:fine)]:flex"
        >
          {authorMarkdownFormats(t).map(({ format: style, label, glyph }) => (
            <Button
              key={style}
              size="sm"
              variant="ghost"
              aria-label={label}
              title={label}
              className="min-h-11 gap-1.5 [@media(pointer:fine)]:min-h-8"
              // Keeps the editor's selection: the button never takes focus from it.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => format(style)}
            >
              <span aria-hidden="true" className="font-semibold">
                {glyph}
              </span>
              <span className="text-sm">{label}</span>
            </Button>
          ))}
          <span className="ml-auto truncate text-sm text-po-dim">
            {t('author.ui.selectTextThenFormatIt', 'Select text, then format it.')}
          </span>
        </div>
      ) : null}
      {formatting ? (
        <div className="shrink-0 border-b border-po-border bg-po-bg px-3 py-1.5 [@media(pointer:fine)]:hidden">
          <Button
            variant="outline"
            className="min-h-11"
            aria-label={t('author.ui.formatting', 'Formatting')}
            aria-haspopup="dialog"
            aria-expanded={formattingOpen}
            onPointerDown={captureFormattingRange}
            onClick={() => {
              if (!formattingRange.current) captureFormattingRange();
              if (formattingRange.current) setFormattingOpen(true);
            }}
          >
            {t('author.ui.formatting', 'Formatting')}
          </Button>
          <AuthorFormattingSheet
            open={formattingOpen}
            onOpenChange={setFormattingOpen}
            onFormat={(style) => {
              if (pendingFormat.current !== undefined) return;
              pendingFormat.current = style;
              setFormattingOpen(false);
            }}
            onCloseAutoFocus={closeFormatting}
          />
        </div>
      ) : null}
      {preview ? (
        <div data-testid="author-markdown" className="min-h-0 flex-1 overflow-auto bg-po-deep/50 p-6">
          <div className="relative mx-auto min-h-full max-w-3xl">
            <article
              ref={article}
              onPointerUp={markSelection}
              onKeyUp={markSelection}
              className="min-h-full rounded-md bg-po-panel px-6 py-8 sm:px-10 text-lg leading-relaxed text-po-text shadow-sm ring-1 ring-po-border-soft [&::highlight(po-author-note)]:bg-po-tint-magenta [&_*::highlight(po-author-note)]:bg-po-tint-magenta"
            >
              <Markdown
                text={
                  isMermaidPath(document.path)
                    ? `\`\`\`\`mermaid\n${document.content ?? ''}\n\`\`\`\``
                    : (document.content ?? '')
                }
                loadImage={loadImage}
                documentPath={document.path}
                renderMediaReview={renderMediaReview}
              />
            </article>
            {badges.map((badge, index) => (
              <span
                key={`${badge.label}-${String(index)}`}
                aria-hidden="true"
                data-author-region={badge.label}
                className={`pointer-events-none absolute z-10 flex h-6 min-w-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 px-1 text-sm font-semibold ${badge.label === CANDIDATE_LABEL ? 'border-po-magenta bg-po-panel text-po-magenta' : 'border-po-panel bg-po-magenta text-po-rail'}`}
                style={{ left: badge.left, top: badge.top }}
              >
                {badge.label}
              </span>
            ))}
            {overlay}
          </div>
        </div>
      ) : (
        <div className="relative flex min-h-0 flex-1 flex-col">
          <CodeEditor
            value={document.content ?? ''}
            path={document.path}
            data-testid="author-editor"
            controllerRef={editor}
            className="min-h-0 flex-1"
            readOnly={readOnly}
            onChange={(content) => reviseAuthorDocument(sessionId, document.path, content)}
            onSelect={(range) => {
              selected.current = { from: range.from, to: range.to };
              const current = authorDocument(sessionId, document.path);
              const bounds = host.current?.getBoundingClientRect();
              // Plain Select edits the source: only Region and Comment turn a selection into a note.
              if (activeTool !== 'mark' && activeTool !== 'comment') return;
              if (!current || !bounds || range.from === range.to) return;
              setAuthorRegionCandidate(sessionId, document.path, {
                documentPath: current.path,
                revision: current.version,
                sourceSha256: current.sourceSha256,
                quote: range.text,
                anchor: {
                  kind: 'text-range',
                  startOffset: range.from,
                  endOffset: range.to,
                  startLine: range.startLine,
                  endLine: range.endLine,
                },
                viewport: { width: bounds.width, height: bounds.height },
                createdAt: Date.now(),
              });
            }}
          />
          {overlay}
        </div>
      )}
      {notice === undefined ? null : (
        <output className="shrink-0 border-t border-po-border bg-po-bg px-4 py-1.5 text-sm text-po-dim">
          {notice}
        </output>
      )}
      <footer className="flex shrink-0 items-center gap-2 border-t border-po-border bg-po-bg px-4 py-1.5 text-sm text-po-dim">
        <span className="first-letter:uppercase">
          {document.kind === 'markdown'
            ? t('author.ui.typeMarkdown', 'markdown')
            : document.kind === 'text'
              ? t('author.ui.typeText', 'text')
              : document.kind}
        </span>
        <span aria-hidden="true">·</span>
        <span>
          {lines === 1
            ? t('author.ui.lineCountOne', '{count} line', { count: lines })
            : t('author.ui.lineCount', '{count} lines', { count: lines })}
        </span>
      </footer>
    </div>
  );
}
