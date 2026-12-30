import { useT } from '@agimon-ai/po-core/native';
import type { ComposerCapture, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  Button,
  ChevronDownIcon,
  fontOf,
  PlusIcon,
  SendIcon,
  StopIcon,
  Textarea,
  UsersIcon,
} from '@agimon-ai/po-native-components';
import {
  type CompletionItem,
  type CompletionKind,
  HOST_SLOTS,
  type OutboxItem,
  renderRegion,
  slotFills,
  triggerTokenAt,
  sessionStoreFor,
  parseSelection,
  useRenderTrace,
} from '@agimon-ai/po-web-dashboard/core';
import { useStore } from '@tanstack/react-store';
import { Store } from '@tanstack/store';
import { Data, Effect } from 'effect';

class ComposerSubmitError extends Data.TaggedError('ComposerSubmitError')<{ cause: unknown }> {}
import { addClipboardListener, ContentType, type GetImageOptions, getImageAsync, hasImageAsync } from 'expo-clipboard';
import { getDocumentAsync } from 'expo-document-picker';
import { File } from 'expo-file-system';
import { launchImageLibraryAsync } from 'expo-image-picker';
import { type ComponentProps, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { CaptureTray } from './CaptureTray';
import {
  CompletionButton,
  CompletionRows,
  CompletionSheet,
  type CompletionSource,
  useCompletionItems,
} from './CompletionSheet';
import { useNativeReplacement } from './NativeReplacement';
import { OfflineOutboxStrip } from './OfflineOutboxStrip';
import { Destination, type PeopleComposer } from './PeopleDock';
import { PASTED_IMAGE_SOURCE, PICKED_IMAGE_SOURCE, uploadedFileContext } from './slotProps';

// JPEG keeps a pasted photo well under the 10 MB image limit; screenshots stay readable.
const PASTED_IMAGE_OPTIONS: GetImageOptions = { format: 'jpeg', jpegQuality: 0.8 };
// ponytail: the attachment budget (stageNativeCapture) fits four images with no other context; the error covers less.
const MAX_CAPTURES = 4;
// The host's upload limit; checked before reading so a huge file never loads into memory.
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const NO_CAPTURES: readonly ComposerCapture[] = [];
const EMPTY_DRAFT_STORE = new Store<Record<string, string>>({});
export interface ComposerProps {
  destination?: {
    people: Pick<
      PeopleComposer,
      'hasOtherMember' | 'assistantOff' | 'onSelect' | 'disabled' | 'pendingOff' | 'setParticipation' | 'directory'
    >;
    name?: string;
  };
  onQueueReply?: (text: string) => Promise<boolean> | boolean;
  /** Returning false (or a promise resolving to false) means it was not sent, so the draft stays. */
  onSend: (text: string, targetOperationId?: string) => boolean | void | Promise<boolean | void>;
  disabled?: boolean;
  attentionFocused?: boolean;
  initialText?: string;
  /** A session host may retain the draft while a prompt temporarily replaces this composer. */
  value?: string;
  onChangeText?: (text: string) => void;
  draftStore?: Store<Record<string, string>>;
  sessionId?: string;
  /** Runtime controls subscribe here, outside the navigator and transcript. */
  live?: boolean;
  searchFiles?: (query: string) => Promise<string[]>;
  /** References plugins offer before workspace files. */
  references?: CompletionSource['references'];
  /** Sessions `@` may name, offered before files. */
  mentionSessions?: CompletionSource['sessions'];
  /** Stores a picked file on the host and returns its path; without it the File option reports it is unavailable. */
  uploadAttachment?: (
    sessionId: string,
    file: { name: string; mimeType: string; bytes: Uint8Array<ArrayBuffer> },
  ) => Promise<{ path: string; mimeType: string; size: number }>;
  /** A run is in progress: Send steers it and Abort stops it. */
  running?: boolean;
  onAbort?: () => void;
  /** The current preset, shown on the options button. */
  preset?: string;
  onOpenOptions?: () => void;
  /** Offers `@` files, `$` skills and `/` commands while typing and from the insert button. */
  completion?: CompletionSource;
  portrait?: string;
  /** The session's plugin props, so plugin pages can join the insert sheet. */
  slotProps?: WebPluginSlotProps;
  /** Images staged for the next message, shown as thumbnails above the text box. */
  captures?: readonly ComposerCapture[];
  onRemoveCapture?: (capture: ComposerCapture) => void;
  /** One outlined box holding the text and its controls, with an icon Send; absent keeps the default layout. */
  quiet?: boolean;
  /** Focuses the text box on mount, such as when a conversation sheet opens to be typed in. */
  autoFocus?: boolean;
  inputRef?: ComponentProps<typeof Textarea>['ref'];
  /** Session is offline: ordinary text prompts may be explicitly queued for reconnect. */
  offline?: boolean;
  /** Offline outbox entries waiting to drain for this session. */
  offlineQueue?: readonly OutboxItem[];
  /** Explicitly queues an ordinary text-only prompt for delivery on reconnect. */
  onQueueOffline?: (
    text: string,
  ) => boolean | { ok: boolean; error?: string } | void | Promise<boolean | { ok: boolean; error?: string } | void>;
  /** Cancels a queued or paused offline prompt locally (never offered for draining items). */
  onCancelOffline?: (clientRequestId: string) => void;
}

/** The draft with a picked item in place: commands and skills lead the message, files go where the caret is. */
function withCompletion(text: string, caret: number, kind: CompletionKind, item: CompletionItem) {
  if (kind !== 'file') {
    const rest = text.replace(/^[/$]\S*\s*/u, '');
    return { text: `${item.insert}${rest}`, caret: item.insert.length };
  }
  const before = text.slice(0, caret);
  const space = before === '' || /\s$/u.test(before) ? '' : ' ';
  return {
    text: `${before}${space}${item.insert}${text.slice(caret)}`,
    caret: before.length + space.length + item.insert.length,
  };
}

/** The text box, then the options button and Send in one row outside it. Context and cost sit in the options sheet. */
export function Composer({
  destination,
  onQueueReply,
  onSend,
  disabled = false,
  attentionFocused = true,
  initialText = '',
  value,
  onChangeText,
  running: suppliedRunning = false,
  onAbort,
  preset: suppliedPreset,
  onOpenOptions,
  completion: suppliedCompletion,
  portrait,
  draftStore,
  sessionId = '',
  live = false,
  searchFiles,
  mentionSessions,
  references,
  uploadAttachment,
  slotProps,
  captures = NO_CAPTURES,
  onRemoveCapture,
  quiet,
  autoFocus,
  inputRef,
  offline = false,
  offlineQueue,
  onQueueOffline,
  onCancelOffline,
}: ComposerProps) {
  useRenderTrace('Composer');
  const t = useT();
  const [localText, setLocalText] = useState(initialText);
  const storedText = useStore(draftStore ?? EMPTY_DRAFT_STORE, (state) => state[sessionId] ?? initialText);
  const text = draftStore ? storedText : (value ?? localText);
  const setText = draftStore
    ? (next: string) =>
        draftStore.setState((state) => (state[sessionId] === next ? state : { ...state, [sessionId]: next }))
    : (onChangeText ?? setLocalText);
  const store = sessionStoreFor(sessionId);
  const liveRunning = useStore(
    store,
    (state) => live && (state.lifecycle ? state.lifecycle.operation !== null : state.streaming),
  );
  const target = useStore(store, (state) =>
    live && state.lifecycle?.operation?.kind === 'run' ? state.lifecycle.operation.id : undefined,
  );
  const working = useStore(
    store,
    (state) => live && (state.lifecycle ? state.lifecycle.operation?.kind === 'run' : state.streaming),
  );
  const stopping = useStore(store, (state) => live && state.lifecycle?.operation?.status === 'aborting');
  const livePreset = useStore(store, (state) =>
    live ? parseSelection(state.statuses['po-preset'] ?? '').preset : undefined,
  );
  const commands = useStore(store, (state) => (live ? state.commands : undefined));
  const completion = useMemo(
    () =>
      commands && searchFiles
        ? { commands, searchFiles, sessions: mentionSessions, directory: destination?.people.directory, references }
        : suppliedCompletion,
    [commands, searchFiles, mentionSessions, destination?.people.directory, references, suppliedCompletion],
  );
  const running = live ? liveRunning : suppliedRunning;
  const preset = live ? livePreset : suppliedPreset;
  const [selection, setSelection] = useState<number>();
  const showDestination =
    destination?.people.hasOtherMember ?? (destination?.people.directory?.members?.length ?? 0) > 1;
  const [destinationOpen, setDestinationOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  const [clipboardImage, setClipboardImage] = useState(false);
  const [attachError, setAttachError] = useState<string>();
  const [attaching, setAttaching] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const textRef = useRef(text);
  textRef.current = text;
  const attachCapture = slotProps?.attachComposerCapture;
  const attachContext = slotProps?.attachComposerContext;
  const canPaste = focused && attachCapture !== undefined;
  // The Paste tile shows only while typing, and only when the clipboard holds an image.
  useEffect(() => {
    if (!canPaste) return;
    let live = true;
    hasImageAsync().then(
      (has) => live && setClipboardImage(has),
      // An unreadable clipboard offers nothing to paste, so hide the chip.
      () => live && setClipboardImage(false),
    );
    const subscription = addClipboardListener(({ contentTypes }) =>
      setClipboardImage(contentTypes.includes(ContentType.IMAGE)),
    );
    return () => {
      live = false;
      subscription.remove();
    };
  }, [canPaste]);
  const pasteImage = (image: { data: string } | null) => {
    if (!attachCapture) return;
    // iOS silently refuses an old copy (or a declined prompt); a fresh copy reads fine.
    if (!image)
      return setAttachError(
        t('nativeDashboard.composer.pasteUnreadable', 'Could not read the image. Copy it again, then paste.'),
      );
    try {
      attachCapture({
        data: image.data.slice(image.data.indexOf(',') + 1),
        mimeType: 'image/jpeg',
        context: {
          kind: 'image',
          source: PASTED_IMAGE_SOURCE,
          id: `paste-${Date.now()}`,
          label: t('nativeDashboard.composer.pastedImage', 'Pasted image'),
          content: 'An image pasted from the clipboard.',
        },
      });
      setAttachError(undefined);
    } catch (error) {
      setAttachError(
        error instanceof Error
          ? error.message
          : t('nativeDashboard.composer.attachImageFailed', 'Could not attach the image.'),
      );
    }
  };
  // Photos ride along as images; base64 always comes back as JPEG, even for HEIC originals.
  const pickPhotos = async () => {
    if (!attachCapture) return;
    const result = await launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsMultipleSelection: true,
      selectionLimit: MAX_CAPTURES - captures.length,
      base64: true,
      quality: 0.8,
    });
    if (result.canceled) return;
    result.assets.forEach((asset, index) => {
      if (!asset.base64) throw new Error(t('nativeDashboard.composer.photoUnreadable', 'Could not read the photo.'));
      attachCapture({
        data: asset.base64,
        mimeType: 'image/jpeg',
        context: {
          kind: 'image',
          source: PICKED_IMAGE_SOURCE,
          id: `photo-${Date.now()}-${index}`,
          label: t('nativeDashboard.composer.photo', 'Photo'),
          content: 'An image attached from the photo library.',
        },
      });
    });
  };
  // Other files are stored on the host, as on web, and the message carries their path.
  const pickFile = async () => {
    if (!attachContext) return;
    if (!uploadAttachment)
      throw new Error(t('nativeDashboard.composer.attachUnavailable', 'Attaching files is not available here.'));
    const result = await getDocumentAsync({ copyToCacheDirectory: true });
    if (result.canceled) return;
    const [asset] = result.assets;
    const file = new File(asset.uri);
    if ((asset.size ?? file.size) > MAX_UPLOAD_BYTES)
      throw new Error(t('nativeDashboard.composer.fileTooLarge', 'The file is over the 8 MB upload limit.'));
    const stored = await uploadAttachment(sessionId, {
      name: asset.name,
      mimeType: asset.mimeType || 'application/octet-stream',
      bytes: await file.bytes(),
    });
    attachContext(uploadedFileContext(asset.name, stored));
  };
  const runAttach = (pick: () => Promise<void>) => {
    setAttaching(true);
    setAttachError(undefined);
    pick()
      .catch((error: unknown) =>
        setAttachError(
          error instanceof Error ? error.message : t('nativeDashboard.composer.attachFailed', 'Could not attach.'),
        ),
      )
      .finally(() => setAttaching(false));
  };
  const canAttach = Boolean(attachContext && sessionId && !disabled && !attaching);
  const canAttachPhoto = Boolean(attachCapture && captures.length < MAX_CAPTURES);
  // The Insert sheet carries these rows; the alert is the fallback when a session offers no completions.
  const attachActions = canAttach
    ? [
        ...(canAttachPhoto
          ? [
              {
                key: 'attach-photo',
                glyph: '+',
                title: t('nativeDashboard.composer.photo', 'Photo'),
                hint: t('nativeDashboard.composer.photoHint', 'Attach one from your library'),
                onPress: () => runAttach(pickPhotos),
              },
            ]
          : []),
        {
          key: 'attach-file',
          glyph: '+',
          title: t('nativeDashboard.composer.uploadFile', 'Upload a file'),
          hint: t('nativeDashboard.composer.uploadFileHint', 'Send a file from this phone'),
          onPress: () => runAttach(pickFile),
        },
      ]
    : [];
  const chooseAttachment = () =>
    Alert.alert(t('nativeDashboard.composer.attachTitle', 'Attach'), undefined, [
      ...(canAttachPhoto
        ? [{ text: t('nativeDashboard.composer.photo', 'Photo'), onPress: () => runAttach(pickPhotos) }]
        : []),
      { text: t('nativeDashboard.composer.file', 'File'), onPress: () => runAttach(pickFile) },
      { text: t('nativeDashboard.composer.cancel', 'Cancel'), style: 'cancel' as const },
    ]);
  const caret = Math.min(selection ?? text.length, text.length);
  const trigger = completion ? triggerTokenAt(text, caret) : null;
  const suggestions = useCompletionItems(completion, trigger?.kind ?? null, trigger?.query ?? '');
  const accept = (item: CompletionItem) => {
    if (!trigger) return;
    const next = `${text.slice(0, trigger.start)}${item.insert}${text.slice(caret)}`;
    setText(next);
    setSelection(trigger.start + item.insert.length);
  };
  const insert = (kind: CompletionKind, item: CompletionItem) => {
    const next = withCompletion(text, caret, kind, item);
    setText(next.text);
    setSelection(next.caret);
  };
  const offlineSlashOrAttachment = offline && (text.trim().startsWith('/') || captures.length > 0);
  const canQueueOffline =
    offline &&
    onQueueOffline !== undefined &&
    !submitting &&
    captures.length === 0 &&
    text.trim().length > 0 &&
    !text.trim().startsWith('/');
  const replacement = useNativeReplacement(
    sessionId,
    live &&
      !disabled &&
      attentionFocused &&
      slotProps?.canInteract === true &&
      slotProps.sessionId === sessionId &&
      !captures.length &&
      !destination?.people?.assistantOff &&
      slotProps.surfaceVisible !== false
      ? draftStore
      : undefined,
    slotProps?.authGeneration,
  );
  const queueOffline = () => {
    if (!canQueueOffline || !onQueueOffline) return;
    const submittedRaw = text;
    const submittedTrimmed = submittedRaw.trim();
    setAttachError(undefined);
    const applyOutcome = (outcome: boolean | { ok: boolean; error?: string } | void) => {
      if (outcome === false) return;
      if (outcome && typeof outcome === 'object') {
        if (!outcome.ok) {
          if (outcome.error) setAttachError(outcome.error);
          return;
        }
      }
      const current = draftStore ? (draftStore.state[sessionId] ?? initialText) : textRef.current;
      if (current === submittedRaw) setText('');
    };
    const result = onQueueOffline(submittedTrimmed);
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      setSubmitting(true);
      void Effect.runPromise(
        Effect.tryPromise({
          try: async () => await result,
          catch: (cause) => new ComposerSubmitError({ cause }),
        }).pipe(
          Effect.tap((outcome) => Effect.sync(() => applyOutcome(outcome))),
          Effect.catch((error) =>
            Effect.sync(() => {
              setAttachError(
                error.cause instanceof Error
                  ? error.cause.message
                  : t('nativeDashboard.composer.queueFailed', 'Could not save offline prompt.'),
              );
            }),
          ),
          Effect.ensuring(Effect.sync(() => setSubmitting(false))),
        ),
      );
      return;
    }
    applyOutcome(result as boolean | { ok: boolean; error?: string } | void);
  };
  const canSend = !disabled && !offline && !submitting && text.trim().length > 0;
  const submit = (deliver: ComposerProps['onSend']) => {
    if (!canSend || !replacement.beginSubmit()) return;
    const submittedRaw = text;
    const submittedTrimmed = submittedRaw.trim();
    let result: ReturnType<ComposerProps['onSend']>;
    try {
      result = deliver(submittedTrimmed);
    } catch (error) {
      replacement.finishSubmit(false);
      throw error;
    }
    if (result === false) replacement.finishSubmit(false);
    if (result === false) return;
    if (result && typeof (result as PromiseLike<boolean | void>).then === 'function') {
      setSubmitting(true);
      void Effect.runPromise(
        Effect.tryPromise({
          try: async () => await result,
          catch: (cause) => new ComposerSubmitError({ cause }),
        }).pipe(
          Effect.tap((accepted) =>
            Effect.sync(() => {
              replacement.finishSubmit(accepted !== false);
              if (accepted === false) return;
              const current = draftStore ? (draftStore.state[sessionId] ?? initialText) : textRef.current;
              if (current === submittedRaw) setText('');
            }),
          ),
          Effect.catch((error) =>
            Effect.sync(() => {
              replacement.finishSubmit(false);
              setAttachError(
                error.cause instanceof Error
                  ? error.cause.message
                  : t('nativeDashboard.composer.sendFailed', 'Could not send.'),
              );
            }),
          ),
          Effect.ensuring(Effect.sync(() => setSubmitting(false))),
        ),
      );
      return;
    }
    replacement.finishSubmit(true);
    setText('');
  };
  const send = () =>
    submit((message) => {
      if (!live || !running || message.startsWith('/')) return onSend(message);
      if (!target) {
        setAttachError('target_ended');
        return false;
      }
      return onSend(message, target);
    });
  const dock = (
    <View style={styles.dock}>
      {offlineQueue && offlineQueue.length > 0 ? (
        <OfflineOutboxStrip items={offlineQueue} onCancel={onCancelOffline} />
      ) : null}
      {replacement.queue}
      {trigger && suggestions && suggestions.length > 0 ? (
        <ScrollView style={styles.suggestions} keyboardShouldPersistTaps="handled">
          <CompletionRows items={suggestions} onPick={accept} />
        </ScrollView>
      ) : null}
      {/* ponytail: iOS asks "Allow Paste" on each tap. expo-clipboard's ClipboardPasteButton (UIPasteControl)
          skips the prompt but rendered blank on the iOS 26.5 simulator; try it again on a device. */}
      <CaptureTray
        captures={captures}
        onPaste={
          canPaste && clipboardImage && captures.length < MAX_CAPTURES
            ? () =>
                getImageAsync(PASTED_IMAGE_OPTIONS).then(pasteImage, () =>
                  setAttachError(t('nativeDashboard.composer.clipboardUnreadable', 'Could not read the clipboard.')),
                )
            : undefined
        }
        onRemove={(capture) => onRemoveCapture?.(capture)}
      />
      {offlineSlashOrAttachment ? (
        <Text style={styles.offlineHint} testID="composer-offline-hint">
          {t(
            'nativeDashboard.composer.offlineOnlineOnlyHint',
            'Slash commands and attachments send while online only.',
          )}
        </Text>
      ) : null}
      {attachError ? <Text style={styles.attachError}>{attachError}</Text> : null}
      <View style={quiet ? styles.box : styles.plain}>
        {replacement.original}
        <Textarea
          ref={inputRef}
          style={quiet ? styles.quietInput : styles.input}
          value={text}
          onChangeText={setText}
          onSelectionChange={(event) => setSelection(event.nativeEvent.selection.end)}
          onFocus={() => setFocused(true)}
          onBlur={() => {
            setFocused(false);
            setAttachError(undefined);
          }}
          placeholder={
            quiet
              ? running
                ? t('nativeDashboard.composer.placeholderInterrupt', 'Interrupt the run and respond…')
                : t('nativeDashboard.composer.placeholderQuiet', 'Ask anything…')
              : running
                ? t('nativeDashboard.composer.placeholderSteer', 'Steer the run, or queue a reply...')
                : t('nativeDashboard.composer.placeholder', 'Ask anything · / commands · $ skills · @ files')
          }
          accessibilityLabel={t('nativeDashboard.composer.message', 'Message')}
          disabled={disabled && !offline}
          autoFocus={autoFocus}
        />
        {replacement.actions}
        <View style={[styles.row, showDestination && styles.wrap]}>
          {!completion && attachContext && sessionId && !disabled ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                attaching
                  ? t('nativeDashboard.composer.attaching', 'Attaching')
                  : t('nativeDashboard.composer.attach', 'Attach a photo or file')
              }
              accessibilityState={{ busy: attaching, disabled: attaching }}
              disabled={attaching}
              onPress={chooseAttachment}
              hitSlop={6}
              style={({ pressed }) => [styles.attach, (pressed || attaching) && styles.pressed]}
            >
              <PlusIcon size={16} color="green" />
            </Pressable>
          ) : null}
          {completion ? (
            <CompletionButton
              portrait={portrait}
              working={!stopping && (live ? working : running)}
              onPress={() => setSheetOpen(true)}
            />
          ) : null}
          {completion && showDestination && destination ? (
            <Button
              variant="ghost"
              size="icon-md"
              accessibilityLabel={`${t('nativeDashboard.room.destination', 'Message destination')}: ${t(
                'nativeDashboard.people.assistant',
                '{name} + people',
                {
                  name: destination.name ?? t('nativeDashboard.people.default', 'Assistant'),
                },
              )}`}
              onPress={() => setDestinationOpen(true)}
            >
              <UsersIcon size={18} color="dim" />
            </Button>
          ) : null}
          {showDestination && destination && (!completion || destinationOpen) ? (
            <Destination
              onDismiss={completion ? () => setDestinationOpen(false) : undefined}
              {...destination}
              more={completion ? () => setSheetOpen(true) : undefined}
              busy={running}
              draft={text}
              queue={
                canSend && onQueueReply && !captures.length && !text.trim().startsWith('/')
                  ? () => submit(onQueueReply)
                  : undefined
              }
              steer={canSend && !stopping && !captures.length && !text.trim().startsWith('/') ? send : undefined}
            />
          ) : null}
          {onOpenOptions ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('nativeDashboard.composer.options', 'Session options, {preset}', {
                preset: preset ?? t('nativeDashboard.composer.presetFallback', 'preset'),
              })}
              onPress={onOpenOptions}
              style={({ pressed }) => [styles.options, pressed && styles.pressed]}
            >
              <Text style={styles.optionsText} numberOfLines={1}>
                {preset || t('nativeDashboard.composer.optionsShort', 'Options')}
              </Text>
              <ChevronDownIcon size={12} color="green" />
            </Pressable>
          ) : null}
          <View style={styles.flex} />
          {/* Plugin actions, such as voice dictation, sit beside Send. */}
          {slotProps
            ? slotFills(HOST_SLOTS.composerActions, slotProps.sessionId).map(({ pluginId, id, component: Action }) =>
                Action ? <Action key={`${pluginId}:${id}`} {...slotProps} /> : null,
              )
            : null}
          {/* An icon, so Abort and Steer both fit beside the meter and dictation on a phone. */}
          {running && onAbort ? (
            <Button
              variant="danger-outline"
              size="icon-md"
              disabled={stopping}
              onPress={onAbort}
              accessibilityLabel={
                stopping
                  ? t('nativeDashboard.session.stopping', 'Stopping…')
                  : t('nativeDashboard.composer.abort', 'Abort the run')
              }
            >
              <StopIcon size={16} color="red" />
            </Button>
          ) : null}
          {offline && onQueueOffline ? (
            <Button
              variant="outline"
              size="md"
              onPress={queueOffline}
              disabled={!canQueueOffline}
              accessibilityLabel={t('nativeDashboard.composer.sendWhenOnline', 'Send when online')}
            >
              <Text style={styles.offlineButtonText}>
                {t('nativeDashboard.composer.sendWhenOnline', 'Send when online')}
              </Text>
            </Button>
          ) : null}
          {quiet ? (
            <Button
              variant="primary"
              size="icon-md"
              onPress={send}
              disabled={!canSend}
              accessibilityLabel={
                running ? t('nativeDashboard.composer.steer', 'Steer') : t('nativeDashboard.composer.send', 'Send')
              }
            >
              <SendIcon size={16} color="on-selected" />
            </Button>
          ) : (
            <Button
              variant="primary"
              size="md"
              onPress={send}
              disabled={!canSend}
              accessibilityLabel={
                running ? t('nativeDashboard.composer.steer', 'Steer') : t('nativeDashboard.composer.send', 'Send')
              }
            >
              <View style={styles.send}>
                <SendIcon size={14} color="on-selected" />
                <Text style={styles.sendText}>
                  {running ? t('nativeDashboard.composer.steer', 'Steer') : t('nativeDashboard.composer.send', 'Send')}
                </Text>
              </View>
            </Button>
          )}
        </View>
      </View>
      {completion ? (
        <CompletionSheet
          open={sheetOpen}
          onOpenChange={setSheetOpen}
          source={completion}
          onPick={insert}
          slotProps={slotProps}
          actions={attachActions}
        />
      ) : null}
    </View>
  );
  // A person's own package may wrap the composer on the phone as in the cockpit.
  if (!slotProps) return dock;
  const Attention =
    attentionFocused && slotProps.sessionId && !disabled
      ? slotFills(HOST_SLOTS.composerAttention, slotProps.sessionId).find((fill) => fill.component)?.component
      : undefined;
  return (
    <>
      {Attention ? <Attention key={slotProps.sessionId} {...slotProps} /> : null}
      {renderRegion(HOST_SLOTS.composerRegion, dock, slotProps, slotProps.sessionId)}
    </>
  );
}

const styles = StyleSheet.create((theme, rt) => {
  const sans = fontOf(theme.fontFamily.sans);
  return {
    flex: { flex: 1 },
    dock: {
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(3),
      paddingTop: theme.spacing(2),
      // Clears the home indicator; the keyboard covers that edge while it is open.
      paddingBottom: theme.spacing(2) + (rt.insets.ime > 0 ? 0 : rt.insets.bottom),
      backgroundColor: theme.colors.bg,
    },
    input: {
      minHeight: 48,
      maxHeight: theme.spacing(32),
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(3),
      // Like the cockpit composer: an outline, no fill.
      borderRadius: 22,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: 'transparent',
      color: theme.colors.text,
      fontSize: theme.fontSize.lg,
      lineHeight: theme.lineHeight.lg,
    },
    plain: { gap: theme.spacing(2) },
    box: {
      gap: theme.spacing(1),
      paddingHorizontal: theme.spacing(3),
      paddingTop: theme.spacing(1),
      paddingBottom: theme.spacing(2),
      borderRadius: 22,
      borderWidth: 1,
      borderColor: theme.colors.border,
    },
    quietInput: {
      minHeight: 44,
      maxHeight: theme.spacing(32),
      paddingHorizontal: theme.spacing(1),
      paddingVertical: theme.spacing(2),
      borderWidth: 0,
      backgroundColor: 'transparent',
      color: theme.colors.text,
      fontSize: theme.fontSize.lg,
      lineHeight: theme.lineHeight.lg,
    },
    suggestions: { maxHeight: 4 * 56, flexGrow: 0 },
    wrap: { flexWrap: 'wrap' },
    row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    options: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(1.5),
      height: 32,
      maxWidth: 170,
      flexShrink: 1,
      paddingHorizontal: theme.spacing(3),
      borderRadius: 16,
      backgroundColor: theme.colors['tint-green'],
    },
    pressed: { opacity: 0.7 },
    attach: {
      width: 32,
      height: 32,
      borderRadius: 16,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: theme.colors['tint-green'],
    },
    optionsText: {
      fontFamily: sans,
      fontSize: theme.fontSize.base,
      lineHeight: theme.lineHeight.base,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.green,
      flexShrink: 1,
    },
    attachError: {
      fontFamily: sans,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeight.sm,
      color: theme.colors.red,
    },
    send: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1.5) },
    sendText: {
      fontFamily: sans,
      fontSize: theme.fontSize.base,
      lineHeight: theme.lineHeight.base,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors['on-selected'],
    },
    offlineHint: {
      fontFamily: sans,
      fontSize: theme.fontSize.xs,
      lineHeight: theme.lineHeight.xs,
      color: theme.colors.dim,
      paddingHorizontal: theme.spacing(1),
    },
    offlineButtonText: {
      fontFamily: sans,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeight.sm,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.text,
    },
  };
});
