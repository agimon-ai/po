import { useT } from '@agimon-ai/po-core/native';
import {
  AnnotationSurface,
  Badge,
  Button,
  CheckIcon,
  fontOf,
  Markdown,
  type MarkdownImageLoader,
  PlayCircleIcon,
  RedoIcon,
  SectionLabel,
  SegmentedControl,
  sheetsYielded,
  Textarea,
  TrashIcon,
  UndoIcon,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { cloneElement, type ComponentRef, type ReactNode, useEffect, useRef, useState } from 'react';
import { Image, Pressable, ScrollView, Text, View, type TextInput } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { DocumentFragment } from '../../../../../types/structuredDocuments';
import type {} from '../../../../../types/unistyles.native';
import { authorLineRange } from '../_lib/authorLineRange';
import { authorMarkdownFormat, type AuthorMarkdownFormat } from '../_lib/authorMarkdownText';
import { nativeAuthorTextRange, nativeAuthorVisibleNotes, type AuthorNoteInput } from '../_lib/authorNotes';
import { normalizedAuthorRectangle } from '../_lib/authorRegions';
import type { AuthorRequestRecord, AuthorViewportSnapshot } from '../_lib/authorViewportTypes';
import { AuthorCanvasWorkspace } from './AuthorCanvasWorkspace.native';
import { AuthorFormattingSheet } from './AuthorFormattingSheet.native';
import { AuthorRequestLog } from './AuthorRequestLog.native';
import { AuthorVoiceGrid, type AuthorVoiceGridLayout } from './AuthorVoiceGrid.native';

export interface AuthorNote extends AuthorNoteInput {
  id: string;
}

export type AuthorDocumentBody =
  | { kind: 'image'; uri: string; aspectRatio: number; naturalWidth?: number; naturalHeight?: number }
  | { kind: 'text'; text: string }
  | { kind: 'pdf' | 'video' }
  | { kind: 'structured'; format: 'csv' | 'xlsx' | 'pptx'; fragments: readonly DocumentFragment[] };

export type AuthorSendStatus =
  | { state: 'idle' }
  | { state: 'sending' }
  | { state: 'sent' }
  | { state: 'failed'; message: string };

export interface AuthorDocumentViewProps {
  name: string;
  /** A linked line: the text opens in source view with that line selected. */
  reveal?: { line: number; column?: number };
  voiceGrid?: boolean;
  onGridLayoutChange?: (layout: AuthorVoiceGridLayout | undefined) => void;
  body: AuthorDocumentBody;
  notes: readonly AuthorNote[];
  selectedId?: string;
  /** The note being written: where it sits and what it says so far. */
  draft?: Omit<AuthorNote, 'id'>;
  status: AuthorSendStatus;
  /** Another device holds this document for the agent; notes still work here. */
  ownedElsewhere?: boolean;
  onPlace?: (point: { x: number; y: number; fragmentId?: string }) => void;
  onSelect?: (id: string) => void;
  onSelectText?: (range: NonNullable<AuthorNoteInput['textRange']>) => void;
  onDelete?: (id: string) => void;
  /** Removes every mark in one undoable step. */
  onClearMarks?: () => void;
  onDraftChange?: (text: string) => void;
  onDraftSave?: () => void;
  onDraftCancel?: () => void;
  onSend?: () => void;
  sendCount?: number;
  edit?: {
    text?: string;
    fragments?: readonly DocumentFragment[];
    image?: { uri: string; aspectRatio: number };
    saving: boolean;
    error?: string;
    /** The file changed elsewhere: Save stays off until the person copies their edits and reloads. */
    conflict?: boolean;
  };
  onEdit?: () => void;
  onEditChange?: (text: string) => void;
  onEditFragmentChange?: (id: string, text: string) => void;
  onEditCancel?: () => void;
  onEditSave?: () => void;
  onEditCopy?: () => void;
  onEditReload?: () => void;
  onCrop?: () => void;
  cropping?: boolean;
  onDraw?: (points: { x: number; y: number }[]) => void;
  onAddMark?: (mark: AuthorNoteInput) => void;
  onNoteChange?: (id: string, text: string) => void;
  onUndo?: () => void;
  onRedo?: () => void;
  /** Opens the host conversation beside the canvas with the prompt focused. */
  onOpenConversation?: () => void;
  canUndo?: boolean;
  canRedo?: boolean;
  nativeContent?: ReactNode;
  /** Capture only the annotated document, never its notes, controls, or request history. */
  captureContent?: (children: ReactNode) => ReactNode;
  onViewportChange?: (viewport: AuthorViewportSnapshot) => void;
  onResumeVideo?: () => void;
  storageMessage?: string;
  /** Set when the storage message reports a failure the person can retry. */
  onStorageRetry?: () => void;
  /** Removes the given notes in one undoable step. */
  onRemoveNotes?: (ids: readonly string[]) => void;
  page?: number;
  timeSeconds?: number;
  requests?: readonly AuthorRequestRecord[];
  /** Per-annotation status chips for this document, rendered above the request history. */
  annotationStatus?: ReactNode;
  sourceSha256?: string;
  loadImage?: MarkdownImageLoader;
}

const DRAFT_ID = 'draft';
const clock = (seconds: number) => {
  const tenths = Math.round(seconds * 10);
  return `${String(Math.floor(tenths / 600))}:${((tenths % 600) / 10).toFixed(1).padStart(4, '0')}`;
};

/** One open document on the phone: the content to mark up, its notes, and one way to hand them to the agent. */
/** The revealed line as a text selection, or undefined when there is none or it is past the end. */
export function revealSelection(
  text: string,
  reveal: AuthorDocumentViewProps['reveal'],
): { start: number; end: number } | undefined {
  const range = reveal === undefined ? undefined : authorLineRange(text, reveal.line, reveal.column);
  return range === undefined ? undefined : { start: range.from, end: range.to };
}

export function AuthorDocumentView(props: AuthorDocumentViewProps) {
  const t = useT();
  const { body, notes, draft, status } = props;
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const [gridRevision, setGridRevision] = useState(0);
  const [gridMoving, setGridMoving] = useState(false);
  const [tool, setTool] = useState<'pin' | 'draw' | 'rectangle'>('pin');
  // A revealed line lives in the source, so a `:line` link opens the source view, as on the web.
  const [readingMode, setReadingMode] = useState<'read' | 'source'>(props.reveal === undefined ? 'read' : 'source');
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const [sourceSelection, setSourceSelection] = useState<{ key: string; startOffset: number; endOffset: number }>();
  const sourceKey = `${props.name}\n${props.sourceSha256 ?? ''}`;
  useEffect(() => setGridMoving(false), [props.voiceGrid, sourceKey]);
  const [formattingOpen, setFormattingOpen] = useState(false);
  const [formattingNotice, setFormattingNotice] = useState<string>();
  const editor = useRef<ComponentRef<typeof TextInput>>(null);
  const restoringSelection = useRef(false);
  const formattingRange = useRef<
    | {
        key: string;
        text: string;
        range: { start: number; end: number };
        restore: { start: number; end: number };
        resultText?: string;
      }
    | undefined
  >(undefined);
  useEffect(() => {
    if (formattingRange.current?.key !== sourceKey || !props.edit || props.edit.saving) {
      formattingRange.current = undefined;
      setFormattingOpen(false);
      setFormattingNotice(undefined);
    }
  }, [sourceKey, props.edit]);
  const selectedRange =
    body.kind === 'text' && sourceSelection?.key === sourceKey
      ? nativeAuthorTextRange(body.text, sourceSelection)
      : undefined;
  if (body.kind === 'image' && !props.edit) return <AuthorCanvasWorkspace key={sourceKey} {...props} body={body} />;
  const canInspectSource = body.kind === 'text' && props.nativeContent === undefined;
  const markdown = body.kind === 'text' && /\.(?:md|markdown)$/iu.test(props.name);
  const rangeLabel = (note: AuthorNote): string | undefined => {
    if (note.textRange === undefined) return undefined;
    const range =
      body.kind === 'text' && note.sourceSha256 === props.sourceSha256
        ? nativeAuthorTextRange(body.text, note.textRange)
        : undefined;
    return range === undefined
      ? t('author.ui.sourceSelection', 'Source selection')
      : range.startLine === range.endLine
        ? t('author.ui.line', 'Line {line}', { line: range.startLine })
        : t('author.ui.linesTo', 'Lines {start} to {end}', { start: range.startLine, end: range.endLine });
  };
  const noteLocation = (note: AuthorNote) =>
    [
      note.sourceSha256 !== undefined && note.sourceSha256 !== props.sourceSha256
        ? t('author.ui.earlierVersion', 'Earlier version')
        : undefined,
      note.page !== undefined ? t('author.ui.page', 'Page {page}', { page: note.page }) : undefined,
      note.timeSeconds !== undefined
        ? t('author.ui.atTime', 'At {time}', { time: clock(note.timeSeconds) })
        : undefined,
      rangeLabel(note),
    ]
      .filter(Boolean)
      .join(' · ');
  const openFormatting = () => {
    if (props.edit?.text === undefined || props.edit.saving || !props.onEditChange) return;
    formattingRange.current = {
      key: sourceKey,
      text: props.edit.text,
      range: { ...selection },
      restore: { ...selection },
    };
    setFormattingNotice(undefined);
    setFormattingOpen(true);
  };
  const formatMarkdown = (format: AuthorMarkdownFormat) => {
    const snapshot = formattingRange.current;
    if (
      !snapshot ||
      snapshot.resultText !== undefined ||
      props.edit?.text === undefined ||
      props.edit.saving ||
      !props.onEditChange
    )
      return;
    if (snapshot.key !== sourceKey || snapshot.text !== props.edit.text) {
      setFormattingNotice(
        t(
          'author.ui.textChangedWhileFormattingWasOpenSelectItAgain',
          'Text changed while formatting was open. Select it again.',
        ),
      );
      setFormattingOpen(false);
      return;
    }
    const text = props.edit.text;
    const edit = authorMarkdownFormat(
      text,
      Math.min(snapshot.range.start, text.length),
      Math.min(snapshot.range.end, text.length),
      format,
    );
    snapshot.resultText = text.slice(0, edit.from) + edit.insert + text.slice(edit.to);
    snapshot.restore = { start: edit.select.from, end: edit.select.to };
    props.onEditChange(snapshot.resultText);
    setSelection(snapshot.restore);
    setFormattingOpen(false);
  };
  const restoreAfterFormatting = () => {
    const snapshot = formattingRange.current;
    if (
      snapshot &&
      snapshot.key === sourceKey &&
      props.edit?.text === (snapshot.resultText ?? snapshot.text) &&
      !props.edit.saving
    ) {
      setSelection(snapshot.restore);
      restoringSelection.current = true;
      try {
        if (!sheetsYielded()) editor.current?.focus();
      } finally {
        restoringSelection.current = false;
      }
    }
    formattingRange.current = undefined;
  };
  const marks = nativeAuthorVisibleNotes(
    [
      ...notes.map((note, index) => ({
        id: note.id,
        x: note.x,
        y: note.y,
        label: String(index + 1),
        description: note.text,
        points: note.points,
        page: note.page,
        timeSeconds: note.timeSeconds,
        sourceSha256: note.sourceSha256,
        textRange: note.textRange,
      })),
      ...(draft
        ? [
            {
              id: DRAFT_ID,
              x: draft.x,
              y: draft.y,
              label: String(notes.length + 1),
              points: draft.points,
              page: draft.page,
              timeSeconds: draft.timeSeconds,
              sourceSha256: draft.sourceSha256,
              textRange: draft.textRange,
            },
          ]
        : []),
    ].filter(
      (mark) =>
        mark.textRange === undefined && (mark.sourceSha256 === undefined || mark.sourceSha256 === props.sourceSha256),
    ),
    body.kind,
    props.page,
    props.timeSeconds,
  );
  const sending = status.state === 'sending';
  const inspectingSource = canInspectSource && readingMode === 'source';
  const askPo = body.kind === 'text' && !props.edit && !draft && props.onOpenConversation !== undefined;
  const drawing = !inspectingSource && !draft && !sending && props.onDraw !== undefined && tool !== 'pin';
  // Prose pins sit in a left gutter so the badge never covers the words it refers to.
  const gutter = body.kind === 'text' && props.nativeContent === undefined && !props.voiceGrid;
  const gridScrollStart = () => {
    if (!props.voiceGrid) return;
    props.onGridLayoutChange?.(undefined);
    setGridMoving(true);
  };
  const gridScrollEnd = () => {
    if (!props.voiceGrid) return;
    setGridMoving(false);
    setGridRevision((value) => value + 1);
  };
  const annotation = (
    <AnnotationSurface
      accessibilityLabel={props.name}
      // Live video keeps its own controls; a captured frame (onResumeVideo) is a still picture.
      zoomable={body.kind === 'image' || body.kind === 'pdf' || (body.kind === 'video' && !!props.onResumeVideo)}
      onViewportChange={props.onViewportChange}
      marks={inspectingSource ? [] : gutter ? marks.map((mark) => (mark.points ? mark : { ...mark, x: 0 })) : marks}
      selectedId={inspectingSource ? undefined : draft ? DRAFT_ID : props.selectedId}
      onPlace={inspectingSource || draft || sending || tool !== 'pin' ? undefined : props.onPlace}
      onDraw={
        drawing
          ? (points) => {
              if (tool === 'draw') {
                props.onDraw?.(points);
                return;
              }
              const first = points[0];
              const last = points.at(-1);
              if (!first || !last) return;
              const rect = normalizedAuthorRectangle(
                { left: 0, top: 0, right: 1, bottom: 1 },
                { left: first.x, top: first.y, right: last.x, bottom: last.y },
              );
              if (rect)
                props.onDraw?.([
                  { x: rect.x, y: rect.y },
                  { x: rect.x + rect.width, y: rect.y },
                  { x: rect.x + rect.width, y: rect.y + rect.height },
                  { x: rect.x, y: rect.y + rect.height },
                  { x: rect.x, y: rect.y },
                ]);
            }
          : undefined
      }
      onSelectMark={inspectingSource ? undefined : (id) => id !== DRAFT_ID && props.onSelect?.(id)}
    >
      {body.kind === 'image' ? (
        <Image source={{ uri: body.uri }} style={[s.image, { aspectRatio: body.aspectRatio }]} resizeMode="contain" />
      ) : body.kind === 'structured' ? (
        <View style={s.notes}>
          {body.format === 'pptx' ? (
            <Text style={s.meta}>
              {t(
                'author.ui.slideTextNotALayoutPreviewImagesNotesAndEmbeddedObjectsStay',
                'Slide text, not a layout preview. Images, notes and embedded objects stay in the file.',
              )}
            </Text>
          ) : null}
          {body.fragments.map((fragment, index) => (
            <Pressable
              key={fragment.id}
              accessibilityRole="button"
              accessibilityLabel={t('author.ui.commentAt', 'Comment on {location}', { location: fragment.location })}
              disabled={!!draft || sending || !props.onPlace}
              style={[s.notes, s.touchTarget]}
              onPress={(event) => {
                event.stopPropagation();
                props.onPlace?.({ x: 0.5, y: (index + 0.5) / body.fragments.length, fragmentId: fragment.id });
              }}
            >
              <SectionLabel>{fragment.location}</SectionLabel>
              <Text style={s.text}>{fragment.text}</Text>
            </Pressable>
          ))}
        </View>
      ) : (
        (props.nativeContent ??
        (body.kind === 'text' ? (
          inspectingSource ? (
            <Textarea
              accessibilityLabel={t('author.ui.selectSource', 'Select source text in {name}', { name: props.name })}
              style={s.text}
              rows={16}
              value={body.text}
              // Selects the revealed line until the reader makes a selection of their own.
              selection={sourceSelection?.key === sourceKey ? undefined : revealSelection(body.text, props.reveal)}
              readOnly
              showSoftInputOnFocus={false}
              scrollEnabled
              onSelectionChange={(event) => {
                const { start, end } = event.nativeEvent.selection;
                setSourceSelection({ key: sourceKey, startOffset: start, endOffset: end });
              }}
            />
          ) : (
            <View style={s.gutter}>
              {markdown ? (
                <Markdown text={body.text} loadImage={props.loadImage} />
              ) : (
                <Text style={s.text}>{body.text}</Text>
              )}
            </View>
          )
        ) : null))
      )}
    </AnnotationSurface>
  );
  return (
    <View style={s.screen}>
      <View style={s.header}>
        {props.ownedElsewhere ? (
          <View style={s.ask}>
            <Badge tone="magenta">{t('author.ui.openOnAnotherDevice', 'Open on another device')}</Badge>
            <Text style={s.meta}>
              {t(
                'author.ui.youCanStillAddNotesTheAgentKeepsUsingTheOtherDevice',
                'You can still add notes. The agent keeps using the other device until it closes there.',
              )}
            </Text>
          </View>
        ) : null}
        {props.onEdit && !props.edit ? (
          <Button variant="ghost" disabled={sending || draft !== undefined} onPress={props.onEdit}>
            {body.kind === 'structured'
              ? t('author.ui.editDocument', 'Edit document')
              : t('author.ui.editText', 'Edit text')}
          </Button>
        ) : null}
        {props.onDraw && !props.edit && !inspectingSource ? (
          <SegmentedControl
            accessibilityLabel={t('author.ui.markTool', 'Mark tool')}
            style={s.touchTarget}
            options={[
              { value: 'pin', label: t('author.ui.pin', 'Pin') },
              { value: 'rectangle', label: t('author.ui.rectangle', 'Rectangle') },
              { value: 'draw', label: t('author.ui.draw', 'Draw') },
            ]}
            value={tool}
            disabled={sending || draft !== undefined}
            onValueChange={(value) => {
              if (value === 'pin' || value === 'rectangle' || value === 'draw') {
                props.onGridLayoutChange?.(undefined);
                setGridRevision((revision) => revision + 1);
                setTool(value);
              }
            }}
          />
        ) : null}
        {props.onCrop && !props.edit ? (
          <Button variant="ghost" disabled={sending || !!draft} loading={props.cropping} onPress={props.onCrop}>
            {t('author.ui.cropToSelectedMark', 'Crop to selected mark')}
          </Button>
        ) : null}
        {props.onResumeVideo ? (
          <View style={s.row}>
            <Button variant="ghost" disabled={sending || !!draft} onPress={props.onResumeVideo}>
              <PlayCircleIcon /> {t('author.ui.backToVideo', 'Back to video')}{' '}
            </Button>
            {props.timeSeconds !== undefined ? (
              <Text style={[s.meta, s.grow, s.end]}>
                {t('author.ui.markingFrame', 'Marking frame')} {clock(props.timeSeconds)}
              </Text>
            ) : null}
          </View>
        ) : null}
        {canInspectSource && !props.edit ? (
          <SegmentedControl
            accessibilityLabel={t('author.ui.documentView', 'Document view')}
            style={s.touchTarget}
            options={[
              { value: 'read', label: t('author.ui.read', 'Read') },
              { value: 'source', label: t('author.ui.source', 'Source') },
            ]}
            value={readingMode}
            disabled={sending || !!draft}
            onValueChange={(value) => {
              if (value === 'read' || value === 'source') setReadingMode(value);
            }}
          />
        ) : null}
        {inspectingSource && props.onSelectText && !props.edit ? (
          <Button
            variant="ghost"
            disabled={sending || !!draft || selectedRange === undefined}
            onPress={() => {
              if (selectedRange !== undefined)
                props.onSelectText?.({ startOffset: selectedRange.startOffset, endOffset: selectedRange.endOffset });
            }}
          >
            {t('author.ui.noteOnSelectedText', 'Note on selected text')}
          </Button>
        ) : null}
        {props.storageMessage ? (
          <Text style={s.meta} accessibilityLiveRegion="polite">
            {props.storageMessage}
          </Text>
        ) : null}
        {props.storageMessage && props.onStorageRetry ? (
          <Button variant="ghost" size="sm" onPress={props.onStorageRetry}>
            {t('author.ui.tryAgain', 'Try again')}
          </Button>
        ) : null}
      </View>
      <AuthorFormattingSheet
        open={formattingOpen}
        onOpenChange={setFormattingOpen}
        onFormat={formatMarkdown}
        onDismiss={restoreAfterFormatting}
        disabled={props.edit?.saving || !props.onEditChange}
      />
      {/* The native scroll pan would take every drag from the Rectangle and Draw tools; Pin keeps scrolling. */}
      <ScrollView
        ref={scroll}
        onLayout={() => {
          if (!props.voiceGrid) return;
          props.onGridLayoutChange?.(undefined);
          setGridRevision((value) => value + 1);
        }}
        onScroll={gridScrollStart}
        onScrollBeginDrag={gridScrollStart}
        onMomentumScrollBegin={gridScrollStart}
        onScrollEndDrag={gridScrollEnd}
        onMomentumScrollEnd={gridScrollEnd}
        scrollEventThrottle={16}
        style={s.scroll}
        contentContainerStyle={s.content}
        keyboardShouldPersistTaps="handled"
        scrollEnabled={!drawing}
      >
        {props.edit?.image ? (
          <AnnotationSurface accessibilityLabel={t('author.ui.cropPreview', 'Crop preview')} zoomable marks={[]}>
            <Image
              source={{ uri: props.edit.image.uri }}
              style={[s.image, { aspectRatio: props.edit.image.aspectRatio }]}
              resizeMode="contain"
            />
          </AnnotationSurface>
        ) : props.edit?.fragments !== undefined ? (
          <View style={s.notes}>
            {props.edit.fragments.map((fragment) => (
              <View key={fragment.id} style={s.notes}>
                <SectionLabel>
                  {fragment.location}
                  {fragment.readOnly ? t('author.ui.readOnly', ' (read-only)') : ''}
                </SectionLabel>
                <Textarea
                  accessibilityLabel={t('author.ui.editLocation', 'Edit {location}', { location: fragment.location })}
                  value={fragment.text}
                  disabled={props.edit?.saving || fragment.readOnly}
                  onChangeText={(text) => props.onEditFragmentChange?.(fragment.id, text)}
                />
              </View>
            ))}
          </View>
        ) : props.edit ? (
          <View style={s.notes}>
            {markdown ? (
              <View style={s.toolbar}>
                <Button
                  variant="outline"
                  size="card"
                  style={s.grow}
                  accessibilityLabel={t('author.ui.formatting', 'Formatting')}
                  accessibilityState={{ expanded: formattingOpen }}
                  disabled={props.edit?.saving || !props.onEditChange}
                  onPress={openFormatting}
                >
                  {t('author.ui.formatting', 'Formatting')}
                </Button>
              </View>
            ) : null}
            {formattingNotice ? (
              <Text style={s.failed} accessibilityLiveRegion="polite">
                {formattingNotice}
              </Text>
            ) : null}
            <Textarea
              ref={editor}
              accessibilityLabel={t('author.ui.editName', 'Edit {name}', { name: props.name })}
              rows={16}
              value={props.edit.text}
              onChangeText={props.onEditChange}
              selection={markdown ? selection : undefined}
              onSelectionChange={
                markdown
                  ? (event) => {
                      if (!formattingOpen && !restoringSelection.current) setSelection(event.nativeEvent.selection);
                    }
                  : undefined
              }
              disabled={props.edit.saving}
              autoFocus
            />
          </View>
        ) : props.voiceGrid &&
          !inspectingSource &&
          props.nativeContent === undefined &&
          (body.kind === 'text' || body.kind === 'structured') ? (
          <AuthorVoiceGrid
            key={sourceKey}
            body={body}
            name={props.name}
            clippingRef={scroll}
            geometryRevision={gridRevision}
            scrollEnabled={!drawing}
            onGridLayoutChange={gridMoving ? undefined : props.onGridLayoutChange}
            onFragmentPress={
              !draft && !sending && props.onPlace
                ? (fragmentId) => {
                    if (body.kind === 'structured') {
                      const index = body.fragments.findIndex((fragment) => fragment.id === fragmentId);
                      props.onPlace?.({ x: 0.5, y: (index + 0.5) / body.fragments.length, fragmentId });
                    }
                  }
                : undefined
            }
            renderContent={(children) => {
              const marked = cloneElement(annotation, { style: { flex: 1 } }, children);
              return props.captureContent ? props.captureContent(marked) : marked;
            }}
          />
        ) : props.captureContent ? (
          props.captureContent(annotation)
        ) : (
          annotation
        )}
        {(notes.length === 0 || inspectingSource) && !draft && !props.edit ? (
          <Text style={s.meta}>
            {inspectingSource
              ? t(
                  'author.ui.selectSourceTextToAddANoteSwitchToReadToSend',
                  'Select source text to add a note. Switch to Read to send notes.',
                )
              : body.kind === 'video' && !props.onResumeVideo
                ? t('author.ui.pauseOnAMomentThenMarkThisFrame', 'Pause on a moment, then mark this frame.')
                : t('author.ui.tapChange', 'Tap the {target} where something should change, then say what.', {
                    target:
                      body.kind === 'image'
                        ? t('author.ui.image', 'image')
                        : body.kind === 'video'
                          ? t('author.ui.frame', 'frame')
                          : t('author.ui.document', 'document'),
                  })}
          </Text>
        ) : null}
        {notes.length > 0 || props.canUndo || props.canRedo ? (
          <View style={s.notes}>
            <View style={s.summary}>
              <View style={s.grow}>
                <SectionLabel>{t('author.ui.notes', 'Notes')}</SectionLabel>
              </View>
              {props.onUndo ? (
                <Button
                  variant="ghost"
                  size="card"
                  accessibilityLabel={t('author.ui.undo', 'Undo')}
                  disabled={sending || !props.canUndo}
                  onPress={props.onUndo}
                >
                  <UndoIcon />
                </Button>
              ) : null}
              {props.onRedo ? (
                <Button
                  variant="ghost"
                  size="card"
                  accessibilityLabel={t('author.ui.redo', 'Redo')}
                  disabled={sending || !props.canRedo}
                  onPress={props.onRedo}
                >
                  <RedoIcon />
                </Button>
              ) : null}
              {props.onClearMarks && notes.length > 0 ? (
                // One undoable step, so no confirm: Undo brings every note back.
                <Button
                  variant="ghost"
                  size="card"
                  accessibilityLabel={t('author.ui.clearAllMarks', 'Clear all marks')}
                  disabled={sending}
                  onPress={props.onClearMarks}
                >
                  <TrashIcon color="red" />
                </Button>
              ) : null}
            </View>
            {notes.map((note, index) => (
              <Pressable
                key={note.id}
                accessibilityRole="button"
                accessibilityState={{ selected: note.id === props.selectedId }}
                onPress={() => props.onSelect?.(note.id)}
                style={[s.note, note.id === props.selectedId && s.noteSelected]}
              >
                <View style={s.badge}>
                  <Text style={s.number}>{index + 1}</Text>
                </View>
                <View style={s.noteBody}>
                  {props.onNoteChange ? (
                    <Textarea
                      rows={2}
                      maxLength={2048}
                      accessibilityLabel={t('author.ui.noteNumber', 'Note {number}', { number: index + 1 })}
                      value={note.text}
                      disabled={sending}
                      onChangeText={(text) => props.onNoteChange?.(note.id, text)}
                    />
                  ) : (
                    <Text style={s.noteText}>{note.text}</Text>
                  )}
                  {noteLocation(note) ? <Text style={s.meta}>{noteLocation(note)}</Text> : null}
                </View>
                <Button
                  variant="ghost"
                  size="card"
                  accessibilityLabel={t('author.ui.removeNote', 'Remove note {number}', { number: index + 1 })}
                  disabled={sending}
                  onPress={() => props.onDelete?.(note.id)}
                >
                  <TrashIcon />
                </Button>
              </Pressable>
            ))}
          </View>
        ) : null}
        {props.annotationStatus ?? null}
        {props.requests?.length ? <AuthorRequestLog key={sourceKey} requests={props.requests} /> : null}
      </ScrollView>
      {props.edit || draft || notes.length > 0 || status.state !== 'idle' || askPo ? (
        <View style={s.footer}>
          {props.edit ? (
            <>
              {props.edit.conflict ? (
                <>
                  <Text style={s.failed} accessibilityRole="alert" accessibilityLiveRegion="polite">
                    {t(
                      'author.ui.fileChangedElsewhere',
                      'This file changed elsewhere. Copy your edits, then reload from disk.',
                    )}
                  </Text>
                  <View style={s.row}>
                    <Button variant="outline" style={s.grow} testID="author-copy-edits" onPress={props.onEditCopy}>
                      {t('author.ui.copyMyEdits', 'Copy my edits')}
                    </Button>
                    <Button variant="outline" style={s.grow} testID="author-reload" onPress={props.onEditReload}>
                      {t('author.ui.reloadFromDisk', 'Reload from disk')}
                    </Button>
                  </View>
                </>
              ) : props.edit.error ? (
                <Text style={s.failed} accessibilityLiveRegion="polite">
                  {props.edit.error} {t('author.ui.yourEditsAreStillHere', 'Your edits are still here.')}{' '}
                </Text>
              ) : null}
              <View style={s.summary}>
                {props.edit.image ? (
                  <Text style={[s.meta, s.grow]}>
                    {t('author.ui.checkTheCropThenSaveIt', 'Check the crop, then save it')}
                  </Text>
                ) : null}
                <Button
                  variant="ghost"
                  size="lg"
                  style={props.edit.image ? undefined : s.grow}
                  disabled={props.edit.saving}
                  onPress={props.onEditCancel}
                >
                  {t('author.ui.cancel', 'Cancel')}
                </Button>
                <Button
                  variant="success"
                  size="lg"
                  style={props.edit.image ? undefined : s.grow}
                  loading={props.edit.saving}
                  disabled={props.edit.conflict}
                  loadingLabel={t('author.ui.savingDocument', 'Saving document')}
                  onPress={props.onEditSave}
                >
                  {props.edit.image ? t('author.ui.saveCrop', 'Save crop') : t('author.ui.save', 'Save')}
                </Button>
              </View>
            </>
          ) : draft ? (
            <>
              <Textarea
                autoFocus
                accessibilityLabel={t('author.ui.noteNumber', 'Note {number}', { number: notes.length + 1 })}
                placeholder={t('author.ui.whatShouldChangeHere', 'What should change here?')}
                maxLength={2048}
                value={draft.text}
                onChangeText={props.onDraftChange}
              />
              <View style={s.row}>
                <Button variant="ghost" style={s.grow} onPress={props.onDraftCancel}>
                  {t('author.ui.cancel', 'Cancel')}
                </Button>
                <Button variant="success" style={s.grow} disabled={!draft.text.trim()} onPress={props.onDraftSave}>
                  {t('author.ui.addNote', 'Add note')}
                </Button>
              </View>
            </>
          ) : (
            <>
              {status.state === 'failed' ? (
                <Text style={s.failed} accessibilityRole="alert" accessibilityLiveRegion="polite">
                  {' '}
                  {t('author.ui.couldnTSend', "Couldn't send:")} {status.message}{' '}
                  {t('author.ui.yourNotesAreStillHere', 'Your notes are still here.')}{' '}
                </Text>
              ) : null}
              {status.state === 'sent' ? (
                <View style={s.summary}>
                  <CheckIcon color="green" />
                  <Text style={[s.meta, s.grow, s.sent]} accessibilityLiveRegion="polite">
                    {t(
                      'author.ui.sentToTheAgentYouCanKeepAddingNotes',
                      'Sent to the agent. You can keep adding notes.',
                    )}
                  </Text>
                </View>
              ) : null}
              {askPo ? (
                // Comment without marking: opens the conversation with the prompt focused and this file attached.
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('author.ui.askAbout', 'Ask Po about {name}', { name: props.name })}
                  accessibilityHint={t(
                    'author.ui.opensTheConversationWithThisFileAttached',
                    'Opens the conversation with this file attached',
                  )}
                  style={s.field}
                  onPress={props.onOpenConversation}
                >
                  <Text style={s.placeholder} numberOfLines={1}>
                    {t('author.ui.askPoAboutThisDocument', 'Ask Po about this document')}
                  </Text>
                </Pressable>
              ) : null}
              {notes.length > 0 ? (
                <View style={s.summary}>
                  <Text style={[s.meta, s.grow]}>
                    {notes.length === 1
                      ? t('author.ui.notesUnchangedOne', '{count} note · {kind} unchanged', {
                          count: notes.length,
                          kind:
                            body.kind === 'video'
                              ? t('author.ui.video', 'video')
                              : body.kind === 'pdf'
                                ? 'PDF'
                                : t('author.ui.file', 'file'),
                        })
                      : t('author.ui.notesUnchanged', '{count} notes · {kind} unchanged', {
                          count: notes.length,
                          kind:
                            body.kind === 'video'
                              ? t('author.ui.video', 'video')
                              : body.kind === 'pdf'
                                ? 'PDF'
                                : t('author.ui.file', 'file'),
                        })}
                  </Text>
                  <Button
                    variant="success"
                    size="lg"
                    loading={sending}
                    disabled={inspectingSource || props.sendCount === 0}
                    loadingLabel={t('author.ui.sendingNotes', 'Sending notes')}
                    onPress={props.onSend}
                  >
                    {status.state === 'failed'
                      ? t('author.ui.tryAgain', 'Try again')
                      : props.sendCount === 0
                        ? t('author.ui.openAMarkedPageOrFrame', 'Open a marked page or frame')
                        : (props.sendCount ?? notes.length) === 1
                          ? t('author.ui.sendNotesOne', 'Send {count} note', { count: props.sendCount ?? notes.length })
                          : t('author.ui.sendNotes', 'Send {count} notes', { count: props.sendCount ?? notes.length })}
                  </Button>
                </View>
              ) : null}
            </>
          )}
        </View>
      ) : null}
    </View>
  );
}

const s = StyleSheet.create((theme: PoNativeTheme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  header: { gap: theme.spacing(2), padding: theme.spacing(4), paddingBottom: theme.spacing(2) },
  ask: {
    alignItems: 'flex-start',
    gap: theme.spacing(2),
    padding: theme.spacing(3),
    borderWidth: 1,
    borderColor: theme.colors['edge-magenta'],
    backgroundColor: theme.colors['tint-magenta'],
    borderRadius: theme.borderRadius.md,
  },
  scroll: { flex: 1 },
  content: { gap: theme.spacing(4), padding: theme.spacing(4) },
  image: { width: '100%', borderRadius: theme.borderRadius.md, backgroundColor: theme.colors.deep },
  text: {
    padding: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.deep,
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
  },
  meta: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  notes: { gap: theme.spacing(2) },
  gutter: { paddingLeft: theme.spacing(5) },
  touchTarget: { minHeight: 44 },
  note: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: theme.spacing(2),
    padding: theme.spacing(1),
    paddingLeft: theme.spacing(2),
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
  },
  noteSelected: { borderColor: theme.colors['edge-magenta'], backgroundColor: theme.colors['tint-magenta'] },
  badge: {
    width: 26,
    height: 26,
    marginTop: theme.spacing(2),
    borderRadius: theme.borderRadius.full,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: theme.colors['edge-magenta'],
    backgroundColor: theme.colors['tint-magenta'],
  },
  number: {
    color: theme.colors.magenta,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
  },
  noteBody: { flex: 1, minWidth: 0, gap: theme.spacing(0.5), paddingVertical: theme.spacing(2) },
  noteText: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  footer: {
    gap: theme.spacing(3),
    padding: theme.spacing(4),
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
    backgroundColor: theme.colors.rail,
  },
  failed: {
    color: theme.colors.red,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  toolbar: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(1) },
  row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  summary: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  // Outlined like the composer it opens, so it reads as a place to type rather than a button.
  field: {
    height: 44,
    justifyContent: 'center',
    paddingHorizontal: theme.spacing(4),
    borderRadius: 22,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  placeholder: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  grow: { flex: 1 },
  end: { textAlign: 'right' },
  sent: { color: theme.colors.green },
}));
