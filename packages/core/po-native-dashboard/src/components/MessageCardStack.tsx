import {
  HOST_SLOTS,
  type MessageContextCardContribution,
  type MessageContextCardInput,
  useT,
  type WebPluginSlotProps,
} from '@agimon-ai/po-core/native';
import {
  type AttachmentCard,
  AttachmentCardStack,
  type AttachmentCardStackProps,
} from '@agimon-ai/po-native-components/shell';
import {
  type ImageRefStatus,
  type MessageCard,
  slotFills,
  useImageRefState,
  type UserImage,
} from '@agimon-ai/po-web-dashboard/core';
import { useState } from 'react';

type Translate = ReturnType<typeof useT>;

/** What a message's top card stack can open. Each is optional; a card without its opener is display only. */
export interface MessageCardActions {
  sessionId: string;
  /** The session's slot props, for plugin context cards and their openers. */
  slotProps?: WebPluginSlotProps;
  /** Opens an attached or named image full screen. */
  openImage?: (image: { uri: string; name?: string }) => void;
  /**
   * Opens a file the person attached, read from the owning host. Rejects with an error whose `kind` is `expired`
   * when the host no longer keeps it (a calm, final card); any other failure offers Retry.
   */
  openAttachment?: (file: { path: string; name: string; mimeType: string }) => Promise<void>;
  /** The session's file link resolver, for @artifact: and @space: cards. */
  openReference?: (reference: string, explicit?: boolean) => (() => void) | undefined;
}

export interface NativeCardOptions {
  t: Translate;
  entryId: string;
  /** The message's images with any read references filled in, in the order messageCards numbered them. */
  images: readonly UserImage[];
  imageStatus: ImageRefStatus;
  retryImages?: () => void;
  actions?: MessageCardActions;
  /** Read state of attached files being opened, by card id; absent means ready. */
  fileStatus?: Readonly<Record<string, 'loading' | 'error' | 'expired'>>;
  /** Opens one attached file card, tracking its state. */
  openFile?: (cardId: string, file: { path: string; name: string; mimeType: string }) => void;
  /** The plugin that draws one context item, or undefined to show the plain fallback. */
  contextFor?: (context: MessageContextCardInput) => MessageContextCardContribution | undefined;
}

function basename(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  return trimmed.slice(trimmed.lastIndexOf('/') + 1) || trimmed;
}

/** The opening words on one flowing line, enough to fill a card's two preview lines. */
function excerpt(text: string): string {
  return text.slice(0, 400).replace(/\s+/g, ' ').trim().slice(0, 160);
}

/** How an attached-file read failed: `expired` when the host no longer keeps it, else a retryable `error`. */
export function attachmentFailure(error: unknown): 'error' | 'expired' {
  const kind = typeof error === 'object' && error !== null ? (error as { kind?: unknown }).kind : undefined;
  return kind === 'expired' ? 'expired' : 'error';
}

/** Maps the shared messageCards onto the phone stack's cards, with their openers and states. */
export function nativeAttachmentCards(cards: readonly MessageCard[], options: NativeCardOptions): AttachmentCard[] {
  const { t, actions } = options;
  return cards.map((card): AttachmentCard => {
    switch (card.kind) {
      case 'image': {
        const index = Number(card.id.slice('image:'.length));
        const image = options.images[index] ?? card.image;
        const title = card.name ?? t('nativeDashboard.timeline.attachment', 'Attachment {index}', { index: index + 1 });
        if (image.data === undefined) {
          const failed = options.imageStatus === 'error';
          return {
            id: card.id,
            kind: 'image',
            title,
            status: failed ? 'error' : 'loading',
            ...(failed && options.retryImages ? { onRetry: options.retryImages } : {}),
          };
        }
        const uri = `data:${image.mimeType};base64,${image.data}`;
        const open = actions?.openImage;
        return {
          id: card.id,
          kind: 'image',
          title,
          thumbnailUrl: uri,
          status: 'ready',
          ...(open ? { onOpen: () => open({ uri, name: title }) } : {}),
        };
      }
      case 'file': {
        const status = options.fileStatus?.[card.id];
        const open = options.openFile;
        const file = {
          path: card.file.path,
          name: card.file.name || basename(card.file.path),
          mimeType: card.file.mimeType,
        };
        return {
          id: card.id,
          kind: 'file',
          title: file.name,
          subtitle: t('nativeDashboard.cards.attachedFile', 'Attached file'),
          status: status ?? 'ready',
          ...(open && status === undefined ? { onOpen: () => open(card.id, file) } : {}),
          ...(open && status === 'error' ? { onRetry: () => open(card.id, file) } : {}),
        };
      }
      case 'text':
        return {
          id: card.id,
          kind: 'pasted-text',
          title: card.note.name,
          subtitle: excerpt(card.note.content),
        };
      case 'mention': {
        const open = actions?.openReference?.(card.reference);
        return {
          id: card.id,
          kind: card.media === 'image' ? 'image' : 'mention',
          title: basename(card.path),
          subtitle: card.reference,
          ...(open ? { onOpen: open } : {}),
        };
      }
      case 'context': {
        const context: MessageContextCardInput = {
          sessionId: actions?.sessionId ?? '',
          entryId: options.entryId,
          label: card.note.label,
          body: card.note.body,
          ...(card.note.requestId === undefined ? {} : { requestId: card.note.requestId }),
        };
        const contribution = options.contextFor?.(context);
        const slotProps = actions?.slotProps;
        if (contribution && slotProps) {
          const Card = contribution.component;
          return {
            id: card.id,
            kind: 'context',
            title: card.note.label,
            render: () => <Card {...slotProps} context={context} active />,
            ...(contribution.open ? { onOpen: () => contribution.open?.(context, slotProps) } : {}),
          };
        }
        return {
          id: card.id,
          kind: 'context',
          title: t('nativeDashboard.cards.context', 'Context: {label}', { label: card.note.label }),
          subtitle: excerpt(card.note.body),
        };
      }
    }
  });
}

export interface MessageCardStackProps {
  entryId: string;
  cards: readonly MessageCard[];
  images: readonly UserImage[];
  actions?: MessageCardActions;
  /** The row's swipe-to-quote gesture, which the stack's own Pan blocks inside its bounds. */
  block?: AttachmentCardStackProps['block'];
}

/** A message's attachments, mentions and context items, at the top of the message in one fixed-height stack. */
export function MessageCardStack({ entryId, cards, images, actions, block }: MessageCardStackProps) {
  const t = useT();
  const refs = useImageRefState(images);
  const [fileStatus, setFileStatus] = useState<Readonly<Record<string, 'loading' | 'error' | 'expired'>>>({});
  const openAttachment = actions?.openAttachment;
  const openFile = openAttachment
    ? (cardId: string, file: { path: string; name: string; mimeType: string }) => {
        const settle = (status?: 'error' | 'expired') =>
          setFileStatus((current) => {
            const { [cardId]: _, ...rest } = current;
            return status === undefined ? rest : { ...rest, [cardId]: status };
          });
        setFileStatus((current) => ({ ...current, [cardId]: 'loading' }));
        openAttachment(file).then(
          () => settle(),
          (error: unknown) => settle(attachmentFailure(error)),
        );
      }
    : undefined;
  // Data fills arrive untyped from the registry; only a fill shaped like a contribution can claim a card.
  const contributions = actions
    ? slotFills(HOST_SLOTS.messageContextCard, actions.sessionId).flatMap((fill) => {
        const data = fill.data as Partial<MessageContextCardContribution> | null | undefined;
        return typeof data?.claims === 'function' && data.component !== undefined
          ? [data as MessageContextCardContribution]
          : [];
      })
    : [];
  const mapped = nativeAttachmentCards(cards, {
    t,
    entryId,
    images: refs.value,
    imageStatus: refs.status,
    fileStatus,
    ...(openFile ? { openFile } : {}),
    retryImages: refs.retry,
    ...(actions ? { actions } : {}),
    contextFor: (context) => contributions.find((contribution) => contribution.claims(context)),
  });
  return (
    <AttachmentCardStack
      cards={mapped}
      block={block}
      accessibilityLabel={t('nativeDashboard.cards.label', 'Message attachments')}
    />
  );
}
