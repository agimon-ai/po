import type { MediaKind } from '../../types/media';
import {
  type AttachedFileNote,
  type ContextCardNote,
  type TextAttachmentNote,
  userMessageParts,
} from './attachmentNotes';
import { parseFileMentions } from './fileMentions';
import type { AssistantEntry, UserEntry, UserImage } from './sessionModel';

/** One card in a message's top attachment stack. Ids are stable for the same message text. */
export type MessageCard =
  | { kind: 'image'; id: string; image: UserImage; name?: string; path?: string }
  | { kind: 'file'; id: string; file: AttachedFileNote }
  | { kind: 'text'; id: string; note: TextAttachmentNote }
  | {
      kind: 'mention';
      id: string;
      /** The reference as written after @, such as artifact:report.pdf. */
      reference: string;
      scheme: 'artifact' | 'space' | 'file';
      /** The reference without its scheme. */
      path: string;
      media: MediaKind | 'file';
    }
  | { kind: 'context'; id: string; note: ContextCardNote };

export interface MessageCards {
  /** The prose to draw under the stack, with agent-only notes removed. */
  text: string;
  cards: MessageCard[];
}

const SCHEMES = ['artifact', 'space'] as const;

function mentionCard(reference: string, kind: MediaKind | 'file' | 'directory'): MessageCard | undefined {
  if (kind === 'directory') return undefined;
  const scheme = SCHEMES.find((name) => reference.startsWith(`${name}:`));
  const path = scheme === undefined ? reference : reference.slice(scheme.length + 1);
  if (!path) return undefined;
  return { kind: 'mention', id: `mention:${reference}`, reference, scheme: scheme ?? 'file', path, media: kind };
}

/**
 * The cards a message shows at its top. A person's message yields its images, attached files,
 * pasted text, mentions and context notes; an assistant's yields only explicit @artifact: and
 * @space: references, each once.
 */
export function messageCards(
  entry: Pick<UserEntry, 'kind' | 'text' | 'images'> | Pick<AssistantEntry, 'kind' | 'text'>,
): MessageCards {
  if (entry.kind === 'assistant') {
    const cards = parseFileMentions(entry.text)
      .filter((mention) => SCHEMES.some((name) => mention.path.startsWith(`${name}:`)))
      .flatMap((mention) => mentionCard(mention.path, mention.kind) ?? []);
    return { text: entry.text, cards };
  }
  const images = entry.images ?? [];
  const parts = userMessageParts(entry.text, images.length > 0);
  const cards: MessageCard[] = [];
  images.forEach((image, index) => {
    const saved = parts.savedImages[index];
    cards.push({
      kind: 'image',
      id: `image:${String(index)}`,
      image,
      ...(saved === undefined ? {} : { name: saved.name, path: saved.path }),
    });
  });
  parts.files.forEach((file, index) => cards.push({ kind: 'file', id: `file:${String(index)}:${file.path}`, file }));
  parts.texts.forEach((note, index) => cards.push({ kind: 'text', id: `text:${String(index)}:${note.name}`, note }));
  for (const mention of parseFileMentions(parts.text)) {
    const card = mentionCard(mention.path, mention.kind);
    if (card) cards.push(card);
  }
  parts.contexts.forEach((note, index) =>
    cards.push({ kind: 'context', id: `context:${String(index)}:${note.label}`, note }),
  );
  return { text: parts.text, cards };
}
