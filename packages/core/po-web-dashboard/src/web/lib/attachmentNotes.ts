/**
 * The sentences the composer appends so the agent can find each attachment on disk, and the
 * reverse: reading them back out of a sent message so the transcript shows what the person
 * wrote, not the agent's directions. Both sides live here so the format cannot drift.
 */

export function toolPathHint(path: string): string {
  return `To send it to a tool's file parameter, pass {"path": ${JSON.stringify(path)}}.`;
}

export interface AttachedFileNote {
  name: string;
  mimeType: string;
  size: number;
  path: string;
}

/** Text the person pasted or attached inline, sent as its own paragraph. */
export interface TextAttachmentNote {
  name: string;
  content: string;
  /** Where the host also saved it, when the composer recorded one. */
  path?: string;
}

/** A Referenced context item, such as an Author capture or an open tab, sent with the message. */
export interface ContextCardNote {
  label: string;
  body: string;
  /** The delivery Request ID the message carried. Random per delivery; never a stable key. */
  requestId?: string;
}

/** An image the composer also saved on disk, named by its note. */
export interface SavedImageNote {
  name: string;
  path: string;
}

export interface UserMessageParts {
  /** What the person wrote, with the agent-only notes removed. */
  text: string;
  /** Binary files the person attached, drawn as chips. */
  files: AttachedFileNote[];
  /** Inline text attachments, in the order sent. */
  texts: TextAttachmentNote[];
  /** Referenced context items, in the order sent. */
  contexts: ContextCardNote[];
  /** Images whose saved path the composer noted, in the order sent. */
  savedImages: SavedImageNote[];
  /** True when the message was only the placeholder sent for an image-only message. */
  imageOnly: boolean;
}

// A JSON string literal, as toolPathHint writes the path.
const PATH = String.raw`"(?:[^"\\]|\\.)*"`;
const HINT = String.raw`To send it to a tool's file parameter, pass \{"path": (${PATH})\}\.`;
// Each note is a whole paragraph: the composer joins parts with a blank line.
const paragraph = (body: string) => new RegExp(String.raw`(?:^|\n\n)${body}(?=\n\n|$)`, 'gu');
const IMAGE_NOTE = paragraph(String.raw`Attached image "([^\n]*?)" is also saved at [^\n]*? ${HINT}`);
const TEXT_NOTE = paragraph(String.raw`"([^\n]*?)" is also saved at [^\n]*? ${HINT}`);
const FILE_NOTE = paragraph(String.raw`Attached file "([^\n]*?)" \(([^,\n]+), (\d+) bytes\) saved at [^\n]*? ${HINT}`);
// A paragraph that opens an inline body; the body runs to the next such paragraph or the end.
const BODY_HEADER = /(?:^|\n\n)(Referenced context|Attached file) "([^\n]*?)":\n\n/gu;
const REQUEST_NOTE = /(?:^|\n\n)Please address the attached feedback\.\nRequest ID: ([^\s]+)(?=\n\n|$)/u;
/** Goal mode's marker on an objective the person set. The agent reads it; the person should not have to. */
const GOAL_MARKER = /^\[goal\]\n/u;
/** Sent in place of a message when the person attached only images. */
const IMAGE_ONLY = 'Please review the attached image.';

/** Splits a sent user message into the person's words and their attachments. */
export function userMessageParts(message: string, hasImages: boolean): UserMessageParts {
  const files: AttachedFileNote[] = [];
  const savedImages: SavedImageNote[] = [];
  const savedTexts = new Map<string, string>();
  let rest = message
    .replace(GOAL_MARKER, '')
    .replace(FILE_NOTE, (_, name: string, mimeType: string, size: string, path: string) => {
      files.push({ name, mimeType, size: Number(size), path: JSON.parse(path) as string });
      return '';
    });
  rest = rest
    .replace(IMAGE_NOTE, (_, name: string, path: string) => {
      savedImages.push({ name, path: JSON.parse(path) as string });
      return '';
    })
    .replace(TEXT_NOTE, (_, name: string, path: string) => {
      if (!savedTexts.has(name)) savedTexts.set(name, JSON.parse(path) as string);
      return '';
    });
  const texts: TextAttachmentNote[] = [];
  const contexts: ContextCardNote[] = [];
  const headers = [...rest.matchAll(BODY_HEADER)];
  let text = headers.length === 0 ? rest : rest.slice(0, headers[0]!.index);
  headers.forEach((header, index) => {
    const start = header.index + header[0].length;
    const end = headers[index + 1]?.index ?? rest.length;
    const body = rest.slice(start, end).trim();
    const name = header[2]!;
    if (header[1] === 'Referenced context') contexts.push({ label: name, body });
    else {
      const path = savedTexts.get(name);
      texts.push({ name, content: body, ...(path === undefined ? {} : { path }) });
    }
  });
  const request = REQUEST_NOTE.exec(text);
  if (request && contexts.length > 0) {
    const requestId = request[1]!;
    for (const context of contexts) context.requestId = requestId;
    text = text.slice(0, request.index) + text.slice(request.index + request[0].length);
  }
  text = text.trim();
  const imageOnly = text === IMAGE_ONLY && (hasImages || savedImages.length > 0);
  if (imageOnly) text = '';
  return { text, files, texts, contexts, savedImages, imageOnly };
}

/** True when the parts carry anything a rewind cannot put back in the composer. */
export function hasAttachmentNotes(parts: UserMessageParts): boolean {
  return (
    parts.files.length > 0 ||
    parts.texts.length > 0 ||
    parts.contexts.length > 0 ||
    parts.savedImages.length > 0 ||
    parts.imageOnly
  );
}
