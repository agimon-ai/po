import {
  useT,
  type MessageContextCardContribution,
  type MessageContextCardInput,
  type WebPluginSlotProps,
} from '@agimon-ai/po-core/web';
import {
  type AttachmentCard,
  AttachmentCardStack,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  type MarkdownMedia,
  markdownMediaReview,
  MediaViewerDialog,
} from '@agimon-ai/po-web-components';
import { useEffect, useMemo, useState } from 'react';

import { SessionAssetError } from '../../../dataTypes/sessionAssetError';
import type { MessageCard } from '../../lib/messageCards';
import { HOST_SLOTS, hostSlotFills } from '../../lib/pluginRegistry';
import { loadSessionAsset, loadSessionAttachment, type SessionAsset } from '../../lib/sessionAsset';
import { isSupportedImageMimeType, type UserImage } from '../../lib/sessionModel';
import { useImageRefState } from '../../stores/imageRefStore';
import type { MessageFileLinkHandler } from './MessageMarkdown';

type Translate = ReturnType<typeof useT>;
type AssetState = { status: 'loading' } | { status: 'ready'; asset: SessionAsset } | { status: 'error' | 'expired' };

const sizeFormat = new Intl.NumberFormat(undefined, { style: 'unit', unit: 'kilobyte', maximumFractionDigits: 0 });
const baseName = (path: string): string => path.split('/').at(-1) || path;
const firstLine = (text: string): string => text.trim().split('\n', 1)[0] ?? '';
const NO_IMAGES: readonly UserImage[] = [];

/** expired is the calm 7-day attachment state; not-found and no-access read the same and never retry. */
function failedStatus(error: unknown): 'error' | 'expired' {
  return error instanceof SessionAssetError && !error.retryable ? 'expired' : 'error';
}

/** The plugin contribution that claims a Referenced context item; the first claim wins. */
export function claimedContextCard(context: MessageContextCardInput): MessageContextCardContribution | undefined {
  for (const fill of hostSlotFills(HOST_SLOTS.messageContextCard)) {
    const data = fill.data as Partial<MessageContextCardContribution> | undefined;
    if (typeof data?.claims !== 'function' || data.component === undefined) continue;
    try {
      if (data.claims(context)) return data as MessageContextCardContribution;
    } catch {
      // A failing claim falls through to the generic card.
    }
  }
  return undefined;
}

/** Reads a set of sealed assets once each, keyed by id, with a retry per key. */
function useSealedAssets(wanted: readonly { key: string; load: () => Promise<SessionAsset> }[]) {
  const [states, setStates] = useState<Readonly<Record<string, AssetState>>>({});
  const [attempts, setAttempts] = useState<Readonly<Record<string, number>>>({});
  const signature = wanted.map((item) => `${item.key}#${String(attempts[item.key] ?? 0)}`).join('|');
  useEffect(() => {
    let live = true;
    const held: SessionAsset[] = [];
    for (const item of wanted) {
      setStates((current) => ({ ...current, [item.key]: { status: 'loading' } }));
      item.load().then(
        (asset) => {
          if (!live) return asset.dispose();
          held.push(asset);
          setStates((current) => ({ ...current, [item.key]: { status: 'ready', asset } }));
        },
        (error: unknown) => {
          if (live) setStates((current) => ({ ...current, [item.key]: { status: failedStatus(error) } }));
        },
      );
    }
    return () => {
      live = false;
      for (const asset of held) asset.dispose();
    };
    // The signature names every key and attempt; wanted itself is rebuilt each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);
  const retry = (key: string) => setAttempts((current) => ({ ...current, [key]: (current[key] ?? 0) + 1 }));
  return { states, retry };
}

type Opened = { kind: 'media'; media: MarkdownMedia } | { kind: 'text'; title: string; body: string };

/**
 * A message's attachments, mentions and context items as one fixed-height card stack at the top of the message.
 * Images open full screen with Author's review action, files and mentions open through the session's sealed reads,
 * and a context item draws the message-context-card contribution that claims it, else a plain text card.
 */
export function MessageCardStack({
  sessionId,
  entryId,
  cards,
  images = NO_IMAGES,
  onFileLink,
  slotProps,
  className,
}: {
  sessionId: string | null;
  entryId: string;
  cards: readonly MessageCard[];
  images?: readonly UserImage[];
  onFileLink: MessageFileLinkHandler;
  slotProps: WebPluginSlotProps;
  className?: string;
}) {
  const t = useT();
  const [index, setIndex] = useState(0);
  const [opened, setOpened] = useState<Opened>();
  const [fileStates, setFileStates] = useState<Readonly<Record<string, AssetState>>>({});
  const imageRefs = useImageRefState(images);
  const mentionImages = useMemo(
    () =>
      sessionId === null
        ? []
        : cards.flatMap((card) =>
            card.kind === 'mention' && card.media === 'image'
              ? [{ key: card.id, load: () => loadSessionAsset(sessionId, card.reference) }]
              : [],
          ),
    [cards, sessionId],
  );
  const mentions = useSealedAssets(mentionImages);
  const review = useMemo(() => markdownMediaReview(slotProps), [slotProps]);

  const openFile = (card: Extract<MessageCard, { kind: 'file' }>): void => {
    if (sessionId === null) return;
    setFileStates((current) => ({ ...current, [card.id]: { status: 'loading' } }));
    loadSessionAttachment(sessionId, card.file.path).then(
      (asset) => {
        setFileStates((current) => ({ ...current, [card.id]: { status: 'ready', asset } }));
        if (isSupportedImageMimeType(asset.contentType)) {
          setOpened({ kind: 'media', media: { kind: 'image', title: card.file.name, url: asset.url } });
          return;
        }
        const link = document.createElement('a');
        link.href = asset.url;
        link.download = card.file.name;
        link.click();
      },
      (error: unknown) => setFileStates((current) => ({ ...current, [card.id]: { status: failedStatus(error) } })),
    );
  };

  const stack = cards.map((card, position): AttachmentCard => {
    switch (card.kind) {
      case 'image': {
        const image = imageRefs.value[images.indexOf(card.image)] ?? card.image;
        const title =
          card.name ?? t('webDashboard.session.attachmentAlt', 'Attachment {index}', { index: String(position + 1) });
        const url =
          image.data !== undefined && isSupportedImageMimeType(image.mimeType)
            ? `data:${image.mimeType};base64,${image.data}`
            : undefined;
        if (url === undefined) {
          const status = image.data === undefined && imageRefs.status === 'loading' ? 'loading' : 'error';
          return { id: card.id, kind: 'image', title, status, onRetry: imageRefs.retry };
        }
        return {
          id: card.id,
          kind: 'image',
          title,
          thumbnailUrl: url,
          onOpen: () => setOpened({ kind: 'media', media: { kind: 'image', title, url, sourcePath: card.path } }),
        };
      }
      case 'file': {
        const state = fileStates[card.id];
        return {
          id: card.id,
          kind: 'file',
          title: card.file.name,
          subtitle: sizeFormat.format(Math.max(1, Math.round(card.file.size / 1024))),
          status: state?.status === 'error' || state?.status === 'expired' ? state.status : 'ready',
          onOpen: () => openFile(card),
          onRetry: () => openFile(card),
        };
      }
      case 'text':
        return {
          id: card.id,
          kind: 'pasted-text',
          title: card.note.name,
          subtitle: firstLine(card.note.content),
          onOpen: () => setOpened({ kind: 'text', title: card.note.name, body: card.note.content }),
        };
      case 'mention': {
        const state = mentions.states[card.id];
        const open = onFileLink(card.reference, true);
        return {
          id: card.id,
          kind: 'mention',
          title: baseName(card.path),
          subtitle: `@${card.reference}`,
          mentionTarget: card.scheme,
          ...(card.media === 'image'
            ? {
                status: state === undefined ? 'loading' : state.status,
                ...(state?.status === 'ready' ? { thumbnailUrl: state.asset.url } : {}),
                onRetry: () => mentions.retry(card.id),
              }
            : {}),
          ...(open
            ? { onOpen: open }
            : state?.status === 'ready'
              ? {
                  onOpen: () =>
                    setOpened({
                      kind: 'media',
                      media: {
                        kind: 'image',
                        title: baseName(card.path),
                        url: state.asset.url,
                        sourcePath: card.reference,
                      },
                    }),
                }
              : {}),
        };
      }
      case 'context':
        return contextCard(t, card, position === index, sessionId, entryId, slotProps, setOpened);
    }
  });

  if (stack.length === 0) return null;
  return (
    <>
      <AttachmentCardStack
        cards={stack}
        index={index}
        onIndexChange={setIndex}
        label={t('webDashboard.session.messageAttachments', 'Message attachments')}
        className={className}
      />
      <MediaViewerDialog
        media={opened?.kind === 'media' ? opened.media : undefined}
        onClose={() => setOpened(undefined)}
        review={opened?.kind === 'media' && review ? review(opened.media, () => setOpened(undefined)) : undefined}
      />
      <Dialog open={opened?.kind === 'text'} onOpenChange={(open) => (open ? undefined : setOpened(undefined))}>
        {opened?.kind === 'text' ? (
          <DialogContent data-testid="message-card-text" width="lg">
            <DialogHeader dismissible closeLabel={t('webDashboard.session.closeAttachment', 'Close')}>
              <DialogTitle className="min-w-0 truncate text-base">{opened.title}</DialogTitle>
              <DialogDescription className="sr-only">
                {t('webDashboard.session.attachedTextOpened', 'Attached text opened.')}
              </DialogDescription>
            </DialogHeader>
            <DialogBody>
              <pre className="max-h-[70dvh] overflow-auto text-sm whitespace-pre-wrap break-words text-po-text">
                {opened.body}
              </pre>
            </DialogBody>
          </DialogContent>
        ) : null}
      </Dialog>
    </>
  );
}

function contextCard(
  t: Translate,
  card: Extract<MessageCard, { kind: 'context' }>,
  active: boolean,
  sessionId: string | null,
  entryId: string,
  slotProps: WebPluginSlotProps,
  setOpened: (opened: Opened) => void,
): AttachmentCard {
  const generic: AttachmentCard = {
    id: card.id,
    kind: 'context',
    title: t('webDashboard.session.contextCardTitle', 'Context: {label}', { label: card.note.label }),
    subtitle: firstLine(card.note.body),
    onOpen: () => setOpened({ kind: 'text', title: card.note.label, body: card.note.body }),
  };
  if (sessionId === null) return generic;
  const context: MessageContextCardInput = {
    sessionId,
    entryId,
    label: card.note.label,
    body: card.note.body,
    ...(card.note.requestId === undefined ? {} : { requestId: card.note.requestId }),
  };
  const claimed = claimedContextCard(context);
  if (!claimed) return generic;
  const Component = claimed.component;
  return {
    id: card.id,
    kind: 'context',
    title: card.note.label,
    render: () => <Component {...slotProps} context={context} active={active} />,
    ...(claimed.open ? { onOpen: () => claimed.open?.(context, slotProps) } : {}),
  };
}
