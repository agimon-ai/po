import { useT } from '@agimon-ai/po-core/native';
import {
  AnnotationSurface,
  Badge,
  Button,
  CheckIcon,
  FitIcon,
  fontOf,
  MinusIcon,
  PlusIcon,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  Textarea,
  TrashIcon,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Image, Pressable, Text, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

import type {} from '../../../../../types/unistyles.native';
import { authorAnnotationStroke } from '../_lib/authorRegions';
import { AuthorCanvasToolPicker, type AuthorCanvasTool } from './AuthorCanvasToolPicker.native';
import type { AuthorDocumentViewProps, AuthorNote } from './AuthorDocumentView.native';
import { AuthorRequestLog } from './AuthorRequestLog.native';
import { AuthorVoiceGrid } from './AuthorVoiceGrid.native';
const FIT = { width: 0, height: 0, zoom: 1, originX: 0, originY: 0 };
const SEND_LIMIT = 16;

/** Image feedback is a canvas first. Explanations and delivery live in the review sheet. */
export function AuthorCanvasWorkspace(
  props: AuthorDocumentViewProps & { body: Extract<AuthorDocumentViewProps['body'], { kind: 'image' }> },
) {
  const t = useT();
  const { body, notes, draft, status } = props;
  const { theme } = useUnistyles();
  const [tool, setTool] = useState<AuthorCanvasTool>('move');
  const [reviewOpen, setReviewOpen] = useState(!!draft || !!props.selectedId);
  const [reviewVisible, setReviewVisible] = useState(reviewOpen);
  const [toolsOpen, setToolsOpen] = useState(false);
  const toolsRequestedOpen = useRef(false);
  const showReview = (open: boolean) => {
    props.onGridLayoutChange?.(undefined);
    if (open) setReviewVisible(true);
    setReviewOpen(open);
  };
  const [reviewId, setReviewId] = useState(props.selectedId ?? notes[0]?.id);
  const [area, setArea] = useState({ width: 0, height: 0 });
  const [viewport, setViewport] = useState(FIT);
  const [gridRevision, setGridRevision] = useState(0);
  useLayoutEffect(() => {
    props.onGridLayoutChange?.(undefined);
  }, [reviewOpen, toolsOpen, props.voiceGrid, body, props.onGridLayoutChange]);
  const sending = status.state === 'sending';
  const sendAfterFit = useRef(false);
  useEffect(() => {
    if (sendAfterFit.current && viewport.zoom === 1 && viewport.originX === 0 && viewport.originY === 0) {
      sendAfterFit.current = false;
      props.onSend?.();
    }
  }, [viewport, props.onSend]);
  const send = () => {
    if (viewport.zoom === 1 && viewport.originX === 0 && viewport.originY === 0) props.onSend?.();
    else {
      sendAfterFit.current = true;
      setViewport((current) => ({ ...current, zoom: 1, originX: 0, originY: 0 }));
    }
  };
  const onViewportChange = useCallback(
    (next: typeof FIT) => {
      props.onGridLayoutChange?.(undefined);
      if (props.voiceGrid) setGridRevision((revision) => revision + 1);
      setViewport((previous) =>
        previous.width === next.width &&
        previous.height === next.height &&
        previous.zoom === next.zoom &&
        previous.originX === next.originX &&
        previous.originY === next.originY
          ? previous
          : next,
      );
      props.onViewportChange?.(next);
    },
    [props.onViewportChange, props.onGridLayoutChange, props.voiceGrid],
  );
  const ratio = Number.isFinite(body.aspectRatio) && body.aspectRatio > 0 ? body.aspectRatio : 1;
  // Reserve the approved outside-axis gutter before fitting the document.
  const axis = props.voiceGrid ? theme.spacing(6) : 0;
  const width = Math.min(Math.max(0, area.width - axis), Math.max(0, area.height - axis) * ratio);
  const height = width / ratio;
  const overviewWidth = 64 * Math.min(1, ratio);
  const overviewHeight = 64 / Math.max(1, ratio);
  const zoomTo = (zoom: number) => {
    const next = Math.min(4, Math.max(1, zoom));
    setViewport((current) => ({
      ...current,
      zoom: next,
      originX: current.width / 2 - ((current.width / 2 - current.originX) / current.zoom) * next,
      originY: current.height / 2 - ((current.height / 2 - current.originY) / current.zoom) * next,
    }));
  };
  const focus = (note: AuthorNote) => {
    setReviewId(note.id);
    props.onSelect?.(note.id);
    setViewport((current) => ({
      ...current,
      zoom: 2,
      originX: current.width / 2 - note.x * current.width * 2,
      originY: current.height / 2 - note.y * current.height * 2,
    }));
  };
  const batch = notes.slice(0, SEND_LIMIT);
  const needsExplanation = batch.some((note) => !note.text.trim());
  const stale = batch.some((note) => note.sourceSha256 !== undefined && note.sourceSha256 !== props.sourceSha256);
  const selected = notes.find((note) => note.id === reviewId);
  const marks = notes.flatMap((note, index) =>
    note.sourceSha256 !== undefined && note.sourceSha256 !== props.sourceSha256
      ? []
      : [
          {
            ...note,
            label: String(index + 1),
            description: note.text || t('author.ui.needsAnExplanation', 'Needs an explanation'),
          },
        ],
  );
  if (draft)
    marks.push({
      ...draft,
      id: 'draft',
      label: String(notes.length + 1),
      description: t('author.ui.unfinishedNote', 'Unfinished note'),
    });
  const annotation = (
    <AnnotationSurface
      accessibilityLabel={props.name}
      // The outer canvas clips zoomed content, not the image's initial fitted bounds.
      style={{ overflow: 'visible' }}
      zoomable={!sending}
      navigation={tool === 'move' && !sending}
      viewport={viewport}
      onViewportChange={onViewportChange}
      marks={marks}
      selectedId={selected?.id ?? props.selectedId}
      drawingHighlight={tool === 'highlight'}
      onPlace={
        !sending && tool === 'pin'
          ? (point) => {
              if (props.onAddMark) props.onAddMark({ ...point, text: '' });
              else props.onPlace?.(point);
            }
          : undefined
      }
      onDraw={
        !sending && props.onAddMark && tool !== 'move' && tool !== 'pin' && tool !== 'erase'
          ? (points) => {
              const stroke = authorAnnotationStroke(tool, points, ratio);
              const point = tool === 'arrow' ? points.at(-1) : stroke?.at(-1);
              if (stroke && point)
                props.onAddMark?.({
                  ...point,
                  points: stroke,
                  text: '',
                  ...(tool === 'highlight' ? { highlight: true } : {}),
                });
            }
          : undefined
      }
      onSelectMark={
        sending
          ? undefined
          : (id) => {
              if (id === 'draft') {
                showReview(true);
                return;
              }
              if (tool === 'erase') {
                props.onDelete?.(id);
                return;
              }
              const note = notes.find((note) => note.id === id);
              if (note) focus(note);
              showReview(true);
            }
      }
    >
      <Image source={{ uri: body.uri }} style={{ width, height }} resizeMode="contain" />
    </AnnotationSurface>
  );
  const sendMessage =
    status.state === 'failed'
      ? t('author.ui.sendFailed', "Couldn't send: {error} Your notes are still here.", { error: status.message })
      : status.state === 'sent'
        ? t('author.ui.sentToTheAgentYouCanKeepMarking', 'Sent to the agent. You can keep marking.')
        : undefined;
  const done = status.state === 'sent' && !batch.length && !draft;

  return (
    <View style={s.screen}>
      {props.ownedElsewhere || props.storageMessage ? (
        <View style={s.header}>
          {props.ownedElsewhere ? (
            <Badge tone="magenta">{t('author.ui.alsoOpenOnAnotherDevice', 'Also open on another device')}</Badge>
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
      ) : null}
      <View
        style={s.canvas}
        onLayout={(event) => {
          props.onGridLayoutChange?.(undefined);
          if (props.voiceGrid) setGridRevision((revision) => revision + 1);
          const { width, height } = event.nativeEvent.layout;
          if (Number.isFinite(width) && Number.isFinite(height))
            setArea({ width: Math.max(0, width), height: Math.max(0, height) });
        }}
      >
        {width > 0 && height > 0 ? (
          props.voiceGrid ? (
            <AuthorVoiceGrid
              body={body}
              viewport={viewport}
              viewportStyle={{ width, height, aspectRatio: undefined }}
              geometryRevision={gridRevision}
              onGridLayoutChange={reviewVisible || toolsOpen ? undefined : props.onGridLayoutChange}
            >
              {props.captureContent ? props.captureContent(annotation) : annotation}
            </AuthorVoiceGrid>
          ) : (
            <View style={{ width, height }}>
              {props.captureContent ? props.captureContent(annotation) : annotation}
            </View>
          )
        ) : null}
        {viewport.zoom > 1 && width > 0 && !props.voiceGrid ? (
          <View pointerEvents="none" accessible={false} style={s.overview}>
            <Image
              source={{ uri: body.uri }}
              style={{ width: overviewWidth, height: overviewHeight }}
              resizeMode="contain"
            />
            <View
              style={[
                s.overviewWindow,
                {
                  left: (-viewport.originX / (viewport.zoom * width)) * overviewWidth,
                  top: (-viewport.originY / (viewport.zoom * height)) * overviewHeight,
                  width: overviewWidth / viewport.zoom,
                  height: overviewHeight / viewport.zoom,
                },
              ]}
            />
          </View>
        ) : null}
        <View style={s.zoomPill}>
          <Button
            size="icon-md"
            variant="ghost"
            accessibilityLabel={t('author.ui.zoomOut', 'Zoom out')}
            disabled={sending || viewport.zoom <= 1}
            onPress={() => zoomTo(viewport.zoom / 1.5)}
          >
            <MinusIcon />
          </Button>
          <Text
            style={s.zoom}
            accessibilityLabel={t('author.ui.zoomPercent', 'Zoom {percent} percent', {
              percent: Math.round(viewport.zoom * 100),
            })}
          >
            {Math.round(viewport.zoom * 100)}%
          </Text>
          <Button
            size="icon-md"
            variant="ghost"
            accessibilityLabel={t('author.ui.zoomIn', 'Zoom in')}
            disabled={sending || viewport.zoom >= 4}
            onPress={() => zoomTo(viewport.zoom * 1.5)}
          >
            <PlusIcon />
          </Button>
          <View style={s.pillDivider} />
          <Button
            size="md"
            variant="ghost"
            accessibilityLabel={t('author.ui.fit', 'Fit')}
            disabled={sending}
            onPress={() => setViewport((current) => ({ ...current, zoom: 1, originX: 0, originY: 0 }))}
          >
            <FitIcon /> {t('author.ui.fit', 'Fit')}{' '}
          </Button>
        </View>
      </View>
      <View style={s.dock}>
        <AuthorCanvasToolPicker
          value={tool}
          onValueChange={(value) => {
            props.onGridLayoutChange?.(undefined);
            if (props.voiceGrid) setGridRevision((revision) => revision + 1);
            setTool(value);
          }}
          onOpenChange={(open) => {
            props.onGridLayoutChange?.(undefined);
            toolsRequestedOpen.current = open;
            if (open) setToolsOpen(true);
          }}
          onDismiss={() => {
            if (!toolsRequestedOpen.current) setToolsOpen(false);
          }}
          disabled={sending}
          canMark={!!props.onAddMark}
          canUndo={props.canUndo}
          canRedo={props.canRedo}
          onUndo={props.onUndo}
          onRedo={props.onRedo}
          marks={notes.length}
          onClearMarks={props.onClearMarks}
        />
        <View style={s.summary}>
          {props.onOpenConversation ? (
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
                {t('author.ui.askPoAboutThisImage', 'Ask Po about this image')}
              </Text>
            </Pressable>
          ) : (
            <Text style={[s.meta, s.grow]}>
              {notes.length === 1
                ? t('author.ui.marksUnchangedOne', '{count} mark · original unchanged', { count: notes.length })
                : t('author.ui.marksUnchanged', '{count} marks · original unchanged', { count: notes.length })}
            </Text>
          )}
          <Button
            size="lg"
            variant={reviewOpen ? 'outline' : 'success'}
            disabled={sending || (!notes.length && !draft && !props.requests?.length)}
            onPress={() => showReview(true)}
          >
            {t('author.ui.reviewSend', 'Review & send')}
          </Button>
        </View>
        {sendMessage ? (
          <Text style={status.state === 'failed' ? s.failed : s.meta} accessibilityLiveRegion="polite">
            {sendMessage}
          </Text>
        ) : null}
      </View>
      <Sheet
        open={reviewOpen}
        onOpenChange={(open) => {
          if (!sending) showReview(open);
        }}
      >
        <SheetContent
          onDismiss={() => {
            if (!reviewOpen) setReviewVisible(false);
          }}
          keep
          // Sized to its content the sheet measures before the pinned footer, leaving room for one mark; a fixed
          // height keeps every mark reachable by scrolling above the footer.
          snapPoints={notes.length > 1 || props.requests?.length ? ['70%'] : undefined}
          footer={
            <View style={s.sheetActions}>
              {status.state === 'failed' ? (
                <Text style={s.failed} accessibilityRole="alert" accessibilityLiveRegion="polite">
                  {sendMessage}
                </Text>
              ) : status.state === 'sent' ? (
                <View style={s.summary}>
                  <CheckIcon color="green" />
                  <Text style={[s.meta, s.grow, s.sent]} accessibilityLiveRegion="polite">
                    {sendMessage}
                  </Text>
                </View>
              ) : (
                <View style={s.summary}>
                  <Text style={[s.meta, s.grow]}>
                    {stale
                      ? t(
                          'author.ui.someMarksAreOnAnEarlierVersion',
                          'Some marks are on an earlier version of this image and cannot be sent with it.',
                        )
                      : needsExplanation
                        ? t(
                            'author.ui.addAnExplanationToEachMarkBeforeSending',
                            'Add an explanation to each mark before sending.',
                          )
                        : notes.length > SEND_LIMIT
                          ? t(
                              'author.ui.batchHelp',
                              'Sends the first {count} notes. The rest stay here for the next batch.',
                              { count: SEND_LIMIT },
                            )
                          : t(
                              'author.ui.sendsTheMarkedImageWithYourExplanationsTheOriginalStaysUnchanged',
                              'Sends the marked image with your explanations. The original stays unchanged.',
                            )}
                  </Text>
                  {stale && props.onRemoveNotes ? (
                    <Button
                      variant="outline"
                      size="sm"
                      testID="author-remove-stale-marks"
                      onPress={() =>
                        props.onRemoveNotes?.(
                          notes
                            .filter(
                              (note) => note.sourceSha256 !== undefined && note.sourceSha256 !== props.sourceSha256,
                            )
                            .map((note) => note.id),
                        )
                      }
                    >
                      {t('author.ui.removeEarlierVersionMarks', 'Remove earlier-version marks')}
                    </Button>
                  ) : null}
                </View>
              )}
              <View style={s.row}>
                <Button size="card" variant="ghost" style={s.grow} disabled={sending} onPress={() => showReview(false)}>
                  {done ? t('author.ui.done', 'Done') : t('author.ui.keepMarking', 'Keep marking')}
                </Button>
                {done ? null : (
                  <Button
                    size="card"
                    variant="success"
                    style={s.grow}
                    loading={sending}
                    loadingLabel={t('author.ui.sendingFeedback', 'Sending feedback')}
                    disabled={!batch.length || needsExplanation || stale || !!draft || !props.onSend}
                    onPress={send}
                  >
                    {status.state === 'failed'
                      ? t('author.ui.tryAgain', 'Try again')
                      : batch.length === 1
                        ? t('author.ui.sendNotesOne', 'Send {count} note', { count: batch.length })
                        : t('author.ui.sendNotes', 'Send {count} notes', { count: batch.length })}
                  </Button>
                )}
              </View>
            </View>
          }
        >
          <SheetHeader closeLabel={t('author.ui.closeReview', 'Close review')} dismissible={!sending}>
            <SheetTitle>
              {notes.length
                ? notes.length === 1
                  ? t('author.ui.reviewMarksOne', 'Review {count} mark', { count: notes.length })
                  : t('author.ui.reviewMarks', 'Review {count} marks', { count: notes.length })
                : t('author.ui.reviewYourMarks', 'Review your marks')}
            </SheetTitle>
          </SheetHeader>
          <SheetBody>
            <SheetDescription>
              {t('author.ui.tapANumberToFindTheMarkOnTheImage', 'Tap a number to find the mark on the image.')}
            </SheetDescription>
            {draft ? (
              <View style={s.note}>
                <Text style={s.title}>{t('author.ui.unfinishedNote', 'Unfinished note')}</Text>
                <Textarea
                  rows={3}
                  maxLength={2048}
                  accessibilityLabel={t('author.ui.unfinishedNoteExplanation', 'Unfinished note explanation')}
                  value={draft.text}
                  disabled={sending}
                  onChangeText={props.onDraftChange}
                />
                <View style={s.row}>
                  <Button size="card" variant="danger-outline" disabled={sending} onPress={props.onDraftCancel}>
                    {t('author.ui.discardDraft', 'Discard draft')}
                  </Button>
                  <Button size="card" disabled={sending || !draft.text.trim()} onPress={props.onDraftSave}>
                    {t('author.ui.keepNote', 'Keep note')}
                  </Button>
                </View>
              </View>
            ) : null}
            {!notes.length && !draft ? (
              <Text style={s.meta}>
                {t(
                  'author.ui.noMarksYetKeepMarkingWheneverYouAreReady',
                  'No marks yet. Keep marking whenever you are ready.',
                )}
              </Text>
            ) : null}
            {notes.map((note, index) => (
              <View key={note.id} style={[s.note, selected?.id === note.id && s.noteSelected]}>
                <Button
                  size="card"
                  variant="ghost"
                  accessibilityLabel={t('author.ui.findMark', 'Find mark {number}', { number: index + 1 })}
                  accessibilityState={{ selected: selected?.id === note.id }}
                  disabled={sending}
                  onPress={() => focus(note)}
                >
                  <View style={s.badge}>
                    <Text style={s.badgeText}>{index + 1}</Text>
                  </View>
                </Button>
                <View style={s.noteBody}>
                  <Textarea
                    rows={2}
                    maxLength={2048}
                    accessibilityLabel={t('author.ui.markExplanation', 'Mark {number} explanation', {
                      number: index + 1,
                    })}
                    placeholder={t('author.ui.whatShouldChangeHere', 'What should change here?')}
                    value={note.text}
                    disabled={sending}
                    onChangeText={(text) => props.onNoteChange?.(note.id, text)}
                  />
                  {note.sourceSha256 !== undefined && note.sourceSha256 !== props.sourceSha256 ? (
                    <Text style={s.meta}>{t('author.ui.earlierImageVersion', 'Earlier image version')}</Text>
                  ) : null}
                  {selected?.id === note.id && note.points && props.onCrop ? (
                    <Button
                      size="sm"
                      variant="outline"
                      style={s.start}
                      loading={props.cropping}
                      disabled={sending}
                      onPress={() => {
                        showReview(false);
                        props.onCrop?.();
                      }}
                    >
                      {t('author.ui.previewCrop', 'Preview crop')}
                    </Button>
                  ) : null}
                </View>
                <Button
                  size="card"
                  variant="ghost"
                  accessibilityLabel={t('author.ui.removeMark', 'Remove mark {number}', { number: index + 1 })}
                  disabled={sending || !props.onDelete}
                  onPress={() => props.onDelete?.(note.id)}
                >
                  <TrashIcon />
                </Button>
              </View>
            ))}
            {props.annotationStatus ?? null}
            {props.requests?.length ? <AuthorRequestLog requests={props.requests} /> : null}
          </SheetBody>
        </SheetContent>
      </Sheet>
    </View>
  );
}

const s = StyleSheet.create((theme: PoNativeTheme, rt) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  header: {
    paddingHorizontal: theme.spacing(4),
    paddingTop: theme.spacing(3),
    gap: theme.spacing(1),
    alignItems: 'flex-start',
  },
  title: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.semibold,
  },
  meta: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  zoomPill: {
    position: 'absolute',
    right: theme.spacing(2),
    top: theme.spacing(2),
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(1),
    paddingHorizontal: theme.spacing(1),
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.rail,
  },
  pillDivider: { width: 1, height: theme.spacing(5), backgroundColor: theme.colors.border },
  zoom: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    minWidth: 40,
    textAlign: 'center',
  },
  canvas: {
    flex: 1,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    marginHorizontal: theme.spacing(2),
    marginTop: theme.spacing(2),
    backgroundColor: theme.colors.deep,
    overflow: 'hidden',
    borderRadius: theme.borderRadius.lg,
  },
  overview: {
    position: 'absolute',
    left: theme.spacing(2),
    top: theme.spacing(2),
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.rail,
    overflow: 'hidden',
  },
  overviewWindow: { position: 'absolute', borderWidth: 2, borderColor: theme.colors.green },
  dock: {
    padding: theme.spacing(2),
    paddingBottom: Math.max(theme.spacing(3), rt.insets.bottom),
    gap: theme.spacing(3),
  },
  summary: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  // Outlined like the composer it opens, so it reads as a place to type rather than a button.
  field: {
    flex: 1,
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
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2) },
  grow: { flex: 1 },
  sheetActions: { gap: theme.spacing(3), paddingHorizontal: theme.spacing(4), paddingVertical: theme.spacing(3) },
  note: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    padding: theme.spacing(1),
  },
  noteSelected: { borderColor: theme.colors['edge-magenta'] },
  noteBody: { flex: 1, minWidth: 0, gap: theme.spacing(1), paddingVertical: theme.spacing(1) },
  start: { alignSelf: 'flex-start' },
  sent: { color: theme.colors.green },
  badge: {
    width: 26,
    height: 26,
    borderRadius: theme.borderRadius.full,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: theme.colors['edge-magenta'],
    backgroundColor: theme.colors['tint-magenta'],
  },
  badgeText: {
    color: theme.colors.magenta,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
  },
  failed: {
    color: theme.colors.red,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
}));
