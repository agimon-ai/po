import { useT } from '@agimon-ai/po-core/web';
import {
  AppWindowIcon,
  Badge,
  Button,
  ExternalLinkIcon,
  FileIcon,
  FitIcon,
  ImageIcon,
  Markdown,
  NoteIcon,
  PlayCircleIcon,
  PuzzleIcon,
  Input,
  Skeleton,
  Textarea,
  cn,
} from '@agimon-ai/po-web-components';
import { useEffect, useRef, useState, type ComponentType, type KeyboardEvent, type ReactNode } from 'react';

import { CANVAS_MAX_NOTE_LENGTH } from '../../../../../constants/infiniteCanvas';
import type { CanvasBoardNode } from '../../../../../types/canvasBoard';
import type { CanvasNodeTypeContribution } from '../../../../../types/canvasNodeType';
import { MIN_PREVIEW_WIDTH, NEW_NOTE_TEXT } from '../_lib/canvasBoardEdits';
import { type CanvasNodePreview, formatTimecode } from '../_lib/canvasView';

/**
 * One board card. The editable FlowGraph draws its border and selection box,
 * so this paints only the fill: a header with the title and an open action,
 * the preview body, and a quiet path footer. Notes are plain sticky notes.
 */
export interface CanvasNodeCardProps {
  node: CanvasBoardNode;
  title: string;
  width: number;
  height: number;
  /** Undefined while the preview is still loading. */
  preview?: CanvasNodePreview;
  /** Object or data URL for an image or video preview, resolved by the caller. */
  mediaUrl?: string;
  /** 1-based position in a sequence chain, for frames. */
  sequenceStep?: number;
  /** The plugin view whose type matches this node or its custom preview. */
  nodeType?: CanvasNodeTypeContribution;
  /** Handed to the plugin view, which may fetch from its own session routes. */
  sessionId?: string;
  onOpen?: () => void;
  /** Opens a note's text for editing; given only while the board is editable. */
  onEditNote?: () => void;
  /** Present while the note's text is open for editing. */
  noteEdit?: NoteEdit;
  /** Opens the title for renaming, from a double-click on the header; given only while the board is editable. */
  onRename?: () => void;
  /** Present while the title is open for renaming. */
  titleEdit?: NoteEdit;
  /** Explicitly fit an editable card to its preview. */
  onFit?: (media: MediaSize) => void;
}

export interface MediaSize {
  width: number;
  height: number;
}

type Measure = (width: number, height: number) => void;

export interface NoteEdit {
  save: (text: string) => void;
  cancel: () => void;
}

const TYPE_ICONS: Record<string, ComponentType<{ className?: string }>> = {
  artifact: FileIcon,
  story: AppWindowIcon,
  frame: ImageIcon,
  note: NoteIcon,
};

const TABLE_ROWS = 6;
const TABLE_COLUMNS = 4;
const SLIDE_TITLES = 6;

/** The reference a person recognises: a story's file and export, or the referenced path. */
function refCaption(node: CanvasBoardNode): string | undefined {
  const ref = node.ref;
  if (ref === undefined) return undefined;
  if (ref.storyPath) return ref.storyExport ? `${ref.storyPath} > ${ref.storyExport}` : ref.storyPath;
  return ref.path;
}

function Quiet({ icon: Icon, children }: { icon: ComponentType<{ className?: string }>; children: ReactNode }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center text-sm text-po-dim">
      <Icon className="size-5" />
      <span className="leading-snug">{children}</span>
    </div>
  );
}

function VideoPoster({
  url,
  timeSeconds,
  fit,
  onMeasure,
}: {
  url?: string;
  timeSeconds?: number;
  fit: string;
  onMeasure: Measure;
}) {
  return (
    <div className="relative h-full bg-po-deep">
      {url ? (
        <video
          src={url}
          muted
          playsInline
          preload="metadata"
          className={cn('size-full', fit)}
          onLoadedMetadata={(event) => {
            onMeasure(event.currentTarget.videoWidth, event.currentTarget.videoHeight);
            if (timeSeconds !== undefined) event.currentTarget.currentTime = timeSeconds;
          }}
        />
      ) : null}
      <div className="absolute inset-0 flex items-center justify-center">
        <PlayCircleIcon className="size-8 text-po-dim" />
      </div>
    </div>
  );
}

const DEFAULT_HTML_VIEWPORT = { width: 1280, height: 720 };

/** Observe layout pixels, not the graph's zoomed screen rectangle. */
function HtmlPreview({ title, html, viewport }: { title: string; html: string; viewport: MediaSize }) {
  const container = useRef<HTMLDivElement>(null);
  const [body, setBody] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const element = container.current;
    if (!element) return;
    setBody({ width: element.clientWidth, height: element.clientHeight });
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setBody({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const scale = Math.min(body.width / viewport.width, body.height / viewport.height);
  return (
    <div ref={container} className="absolute inset-0 overflow-hidden">
      <iframe
        title={title}
        sandbox=""
        srcDoc={html}
        tabIndex={-1}
        className="pointer-events-none absolute left-1/2 top-1/2 max-w-none border-0 bg-po-bg"
        style={{
          width: viewport.width,
          height: viewport.height,
          transform: 'translate(-50%, -50%) scale(' + scale + ')',
        }}
      />
    </div>
  );
}

function PreviewBody({
  node,
  title,
  preview,
  mediaUrl,
  nodeType,
  sessionId,
  width,
  height,
  onMeasure,
}: Pick<
  CanvasNodeCardProps,
  'node' | 'title' | 'preview' | 'mediaUrl' | 'nodeType' | 'sessionId' | 'width' | 'height'
> & { onMeasure: Measure }) {
  const t = useT();
  if (nodeType !== undefined) {
    const Render = nodeType.render;
    return (
      <Render node={node} preview={preview} mediaUrl={mediaUrl} sessionId={sessionId} width={width} height={height} />
    );
  }
  if (preview === undefined) {
    return (
      <div
        className="flex h-full flex-col gap-2 p-3"
        aria-label={t('infiniteCanvas.ui.loadingValue1', 'Loading {value1}', { value1: title })}
      >
        <Skeleton className="h-1/2 w-full" />
        <Skeleton className="h-3 w-3/4" />
        <Skeleton className="h-3 w-1/2" />
      </div>
    );
  }
  // A sized card shows its media whole, so a fitted card held at its height bound letterboxes instead of cropping.
  const fit = node.size ? 'object-contain' : 'object-cover';
  switch (preview.kind) {
    case 'image':
      return mediaUrl ? (
        <img
          src={mediaUrl}
          alt={title}
          draggable={false}
          className="size-full object-contain object-center"
          onLoad={(event) => onMeasure(event.currentTarget.naturalWidth, event.currentTarget.naturalHeight)}
        />
      ) : (
        <Skeleton className="size-full rounded-none" />
      );
    case 'video':
      return (
        <VideoPoster
          url={mediaUrl}
          timeSeconds={preview.timeSeconds ?? node.ref?.timeSeconds}
          fit={fit}
          onMeasure={onMeasure}
        />
      );
    case 'pdf':
      return <Quiet icon={FileIcon}>{t('infiniteCanvas.ui.pDFDocument', 'PDF document')}</Quiet>;
    case 'text':
      return (
        <div className="h-full overflow-hidden px-3 py-2 text-sm text-po-text">
          {preview.language === 'markdown' ? (
            <Markdown text={preview.text} />
          ) : (
            <pre className="whitespace-pre-wrap font-mono text-sm">{preview.text}</pre>
          )}
        </div>
      );
    case 'table':
      return (
        <div className="h-full overflow-hidden p-2">
          <table className="w-full table-fixed border-collapse text-sm">
            <tbody>
              {preview.rows.slice(0, TABLE_ROWS).map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.slice(0, TABLE_COLUMNS).map((cell, cellIndex) => (
                    <td
                      key={cellIndex}
                      className={cn(
                        'truncate border border-po-border-soft px-1.5 py-0.5',
                        rowIndex === 0 ? 'bg-po-deep font-semibold text-po-hi' : 'text-po-text',
                      )}
                    >
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'slides':
      return (
        <ol className="flex h-full flex-col gap-1 overflow-hidden px-3 py-2 text-sm text-po-text">
          {preview.titles.slice(0, SLIDE_TITLES).map((slide, index) => (
            <li key={index} className="flex min-w-0 items-baseline gap-2">
              <span className="w-4 shrink-0 text-right tabular-nums text-po-dim">{index + 1}</span>
              <span className="truncate">{slide}</span>
            </li>
          ))}
        </ol>
      );
    case 'html':
      return (
        <HtmlPreview
          title={t('infiniteCanvas.ui.value1Preview', '{value1} preview', { value1: title })}
          html={preview.html}
          viewport={node.ref?.previewViewport ?? DEFAULT_HTML_VIEWPORT}
        />
      );
    case 'custom':
      return (
        <Quiet icon={PuzzleIcon}>
          {t(
            'infiniteCanvas.ui.noViewerForValue1CardsIsInstalledOpenItToSeeTheFile',
            'No viewer for {value1} cards is installed. Open it to see the file.',
            { value1: preview.type },
          )}
        </Quiet>
      );
    case 'unavailable':
      return <Quiet icon={FileIcon}>{preview.reason}</Quiet>;
  }
}

/** The note's text as a field. Blur or Cmd/Ctrl+Enter saves, Esc puts the text back. */
function NoteEditor({ text, edit }: { text: string; edit: NoteEdit }) {
  const t = useT();
  const field = useRef<HTMLTextAreaElement>(null);
  const done = useRef(false);
  useEffect(() => {
    const area = field.current;
    if (!area) return;
    area.focus();
    // A fresh note's placeholder is selected so typing replaces it; real text keeps the caret at its end.
    if (area.value === NEW_NOTE_TEXT) area.select();
    else area.setSelectionRange(area.value.length, area.value.length);
  }, []);
  const finish = (event: KeyboardEvent<HTMLTextAreaElement>, save: boolean) => {
    done.current = true;
    const value = event.currentTarget.value;
    // A keyboard finish hands focus back to the card, so Enter reopens it and Delete removes it.
    event.currentTarget.closest<HTMLElement>('.react-flow__node')?.focus();
    if (save) edit.save(value);
    else edit.cancel();
  };
  return (
    <Textarea
      ref={field}
      variant="bare"
      aria-label={t('infiniteCanvas.ui.noteText', 'Note text')}
      defaultValue={text}
      maxLength={CANVAS_MAX_NOTE_LENGTH}
      className="nodrag nowheel size-full leading-snug"
      onBlur={(event) => {
        if (!done.current) edit.save(event.currentTarget.value);
      }}
      onKeyDown={(event) => {
        // Keys belong to the text here, not to the board around it.
        event.stopPropagation();
        if (event.key === 'Escape') finish(event, false);
        else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          finish(event, true);
        }
      }}
    />
  );
}

/** A title as a one-line field. Enter or blur saves, Esc puts the title back; an empty title falls back to the default. */
export function TitleEditor({ text, label, edit }: { text: string; label: string; edit: NoteEdit }) {
  const done = useRef(false);
  const finish = (value: string, save: boolean) => {
    done.current = true;
    if (save) edit.save(value);
    else edit.cancel();
  };
  return (
    <Input
      autoFocus
      size="sm"
      aria-label={label}
      defaultValue={text}
      maxLength={200}
      className="nodrag nowheel h-6 min-w-0 flex-1"
      onFocus={(event) => event.currentTarget.select()}
      onBlur={(event) => {
        if (!done.current) finish(event.currentTarget.value, true);
      }}
      onKeyDown={(event) => {
        // Keys belong to the field here, not to the board around it.
        event.stopPropagation();
        if (event.key === 'Escape') finish(event.currentTarget.value, false);
        else if (event.key === 'Enter') {
          event.preventDefault();
          finish(event.currentTarget.value, true);
        }
      }}
    />
  );
}

export function CanvasNodeCard(props: CanvasNodeCardProps) {
  const t = useT();
  const { node, title, onOpen, sequenceStep } = props;
  // A measurement belongs to the file and media URL it was read from, so a swapped reference never offers a stale fit.
  const source = JSON.stringify([node.type, node.ref, props.preview?.kind]);
  const [measured, setMeasured] = useState<MediaSize & { source: string; url?: string }>();
  const html = props.nodeType === undefined && props.preview?.kind === 'html' ? props.preview : undefined;
  const media = html
    ? (node.ref?.previewViewport ?? DEFAULT_HTML_VIEWPORT)
    : props.nodeType === undefined && measured?.source === source && measured.url === props.mediaUrl
      ? measured
      : undefined;
  const measure: Measure = (width, height) => {
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0)
      setMeasured({ source, url: props.mediaUrl, width, height });
  };
  if (node.type === 'note') {
    return (
      <div
        className={
          // While editing, the card takes the field focus edge so the person sees the text is open.
          props.noteEdit
            ? 'h-full overflow-hidden rounded-md bg-po-tint-yellow p-3 text-base leading-snug text-po-hi ring-2 ring-inset ring-po-green/60'
            : 'h-full overflow-hidden whitespace-pre-wrap break-words rounded-md bg-po-tint-yellow p-3 text-base leading-snug text-po-hi'
        }
        onDoubleClick={props.onEditNote ?? onOpen}
      >
        {props.noteEdit ? <NoteEditor text={node.text ?? ''} edit={props.noteEdit} /> : (node.text ?? title)}
      </div>
    );
  }
  const Icon = TYPE_ICONS[node.type] ?? PuzzleIcon;
  const builtIn = node.type in TYPE_ICONS;
  const caption = refCaption(node);
  const time = node.ref?.timeSeconds;
  // A type Po has no view for still shows any built-in preview the server answered, such as a file's HTML.
  const unknown =
    !builtIn && props.nodeType === undefined && (props.preview === undefined || props.preview.kind === 'unavailable');
  // Keep recovery outside the clipping region of a legacy card smaller than its controls.
  const compactFit = props.width < MIN_PREVIEW_WIDTH || props.height < 32;
  const fitButton =
    props.onFit && media ? (
      <Button
        variant="ghost"
        size="icon"
        className={compactFit ? 'nodrag absolute bottom-full left-0 mb-2 bg-po-panel' : 'nodrag'}
        aria-label={t('infiniteCanvas.ui.fitValue1ToPreview', 'Fit {value1} to preview', { value1: title })}
        title={t('infiniteCanvas.ui.fitToPreview', 'Fit to preview')}
        onClick={() => props.onFit?.({ width: media.width, height: media.height })}
      >
        <FitIcon className="size-3.5" />
      </Button>
    ) : null;
  return (
    <>
      {compactFit && fitButton}
      <div className="flex h-full flex-col overflow-hidden rounded-md bg-po-panel" onDoubleClick={onOpen}>
        <div className="flex h-8 shrink-0 items-center gap-2 border-b border-po-border-soft pl-2.5 pr-1">
          <Icon className="size-3.5 shrink-0 text-po-dim" />
          {props.titleEdit ? (
            <TitleEditor text={title} label={t('infiniteCanvas.ui.cardTitle', 'Card title')} edit={props.titleEdit} />
          ) : (
            <span
              className="min-w-0 flex-1 truncate text-base font-medium text-po-hi"
              onDoubleClick={
                props.onRename
                  ? (event) => {
                      // Renaming wins over opening the card, which the rest of the card still does.
                      event.stopPropagation();
                      props.onRename?.();
                    }
                  : undefined
              }
            >
              {title}
            </span>
          )}
          {html?.truncated ? <Badge size="xs">{t('infiniteCanvas.ui.truncated', 'Truncated')}</Badge> : null}
          {!builtIn ? (
            <Badge size="xs" tone="violet">
              {props.nodeType?.label ?? node.type}
            </Badge>
          ) : null}
          {!compactFit && fitButton}
          {onOpen && caption ? (
            <Button
              variant="ghost"
              size="icon"
              className="nodrag"
              aria-label={t('infiniteCanvas.ui.openValue1InAuthor', 'Open {value1} in Author', { value1: title })}
              title={t('infiniteCanvas.ui.openInAuthor', 'Open in Author')}
              onClick={onOpen}
            >
              <ExternalLinkIcon className="size-3.5" />
            </Button>
          ) : null}
        </div>
        <div className="relative min-h-0 flex-1 bg-po-bg">
          {unknown ? (
            <Quiet icon={PuzzleIcon}>
              {t(
                'infiniteCanvas.ui.poHasNoViewerForValue1CardsYetOpenItToSeeTheFile',
                'Po has no viewer for {value1} cards yet. Open it to see the file.',
                { value1: node.type },
              )}
            </Quiet>
          ) : (
            <PreviewBody {...props} onMeasure={measure} />
          )}
          {sequenceStep !== undefined || time !== undefined ? (
            <div className="absolute bottom-2 left-2 flex items-center gap-1">
              {sequenceStep !== undefined ? (
                <Badge
                  size="xs"
                  className="bg-po-panel text-po-hi"
                  aria-label={t('infiniteCanvas.ui.stepValue1', 'Step {value1}', { value1: sequenceStep })}
                >
                  {sequenceStep}
                </Badge>
              ) : null}
              {time !== undefined ? (
                <Badge
                  size="xs"
                  className="bg-po-panel tabular-nums text-po-hi"
                  aria-label={t('infiniteCanvas.ui.atValue1', 'At {value1}', { value1: formatTimecode(time) })}
                >
                  {formatTimecode(time)}
                </Badge>
              ) : null}
            </div>
          ) : null}
        </div>
        {caption ? (
          <div className="flex h-6 shrink-0 items-center border-t border-po-border-soft px-2.5">
            <span className="truncate font-mono text-sm text-po-dim">{caption}</span>
          </div>
        ) : null}
      </div>
    </>
  );
}
