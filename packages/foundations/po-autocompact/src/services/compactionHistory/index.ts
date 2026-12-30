import {
  ArtifactAccessError,
  COMPACTION_ARTIFACT_DIRECTORY,
  listArtifacts,
  openArtifact,
  readArtifactBytes,
  removeArtifact,
  writeArtifactText,
} from '@agimon-ai/po-artifact/artifactFiles';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { Path } from 'effect';

import { CHECKPOINT_MESSAGE_TYPE, CONTEXT_MESSAGE_TYPE } from '../../constants/autocompact';
import {
  checkpointSummaryFromEntry,
  contextDetailsFromUnknown,
  customMessage,
  type CompactionPolicyEntry,
} from '../compactionPolicy';
import type {
  CompactionHistoryFile,
  CompactionNote,
  CompactionNoteListOptions,
  CompactionNoteReadOptions,
} from './type';

const FORMAT = 'po-compaction/1';
const HEADER = `---\nformat: ${JSON.stringify(FORMAT)}\n`;
const HISTORY_PATH = new RegExp(
  `^${COMPACTION_ARTIFACT_DIRECTORY}/(?:epoch-\\d+/(?:summary|checkpoint-\\d+)|in-epoch/checkpoint-\\d+)\\.md$`,
);
// Native compaction wraps its summary this way (pi-durable dist/harness/compaction.js, po-core piMessages).
const NATIVE_PREFIX =
  'The conversation history before this point was compacted into the following summary:\n\n<summary>\n';
const NATIVE_SUFFIX = '\n</summary>';

type HistoryFields = Record<string, string | number | undefined>;

function historyFile(path: string, fields: HistoryFields, body: string): CompactionHistoryFile {
  const header = Object.entries({ format: FORMAT, ...fields }).flatMap(([key, value]) =>
    value === undefined ? [] : [`${key}: ${JSON.stringify(value)}`],
  );
  return { path: `${COMPACTION_ARTIFACT_DIRECTORY}/${path}`, text: `---\n${header.join('\n')}\n---\n\n${body}\n` };
}

function isoTime(value: string | number): string | undefined {
  if (typeof value === 'number' && value <= 0) return undefined;
  const time = new Date(value);
  return Number.isFinite(time.getTime()) ? time.toISOString() : undefined;
}

function passOf(value: unknown): number | undefined {
  if (typeof value !== 'object' || value === null || !('pass' in value)) return undefined;
  return value.pass === 1 || value.pass === 2 || value.pass === 3 ? value.pass : undefined;
}

function committedFields(
  entry: CompactionPolicyEntry,
): { body: string; fields: Pick<CompactionNote, 'source' | 'pass' | 'tokensBefore'> } | undefined {
  if (entry.type === 'compaction') {
    const summary = entry.summary.trim();
    const body =
      summary.startsWith(NATIVE_PREFIX) && summary.endsWith(NATIVE_SUFFIX)
        ? summary.slice(NATIVE_PREFIX.length, -NATIVE_SUFFIX.length).trim()
        : summary;
    return {
      body,
      fields: { source: 'compact', tokensBefore: entry.tokensBefore > 0 ? entry.tokensBefore : undefined },
    };
  }
  const marker = customMessage(entry);
  const details = marker?.customType === CONTEXT_MESSAGE_TYPE ? contextDetailsFromUnknown(marker.details) : undefined;
  if (!details) return undefined;
  return {
    body: checkpointSummaryFromEntry(entry) ?? '',
    fields: {
      source: 'autocompact',
      pass: details.poAutocompact.pass,
      tokensBefore: details.poAutocompact.tokensBefore,
    },
  };
}

/** The only entries `wantedHistory` reads, so mirrors can scan history without keeping the rest. */
export function isHistoryEntry(entry: CompactionPolicyEntry): boolean {
  const type = customMessage(entry)?.customType;
  return (
    entry.type === 'compaction' ||
    (entry.type === 'custom' && entry.customType === CHECKPOINT_MESSAGE_TYPE) ||
    type === CHECKPOINT_MESSAGE_TYPE ||
    type === CONTEXT_MESSAGE_TYPE
  );
}

/** Number commits along the active branch so a rewind rewrites the same epoch folders. */
export function extractCompactionNotes(entries: readonly CompactionPolicyEntry[]): CompactionNote[] {
  const notes: CompactionNote[] = [];
  let epoch = 1;
  let checkpoint = 0;
  for (const entry of entries) {
    const marker = customMessage(entry);
    if (
      (entry.type === 'custom' && entry.customType === CHECKPOINT_MESSAGE_TYPE) ||
      marker?.customType === CHECKPOINT_MESSAGE_TYPE
    ) {
      const body = checkpointSummaryFromEntry(entry);
      if (body)
        notes.push({
          kind: 'checkpoint',
          epoch,
          checkpoint: ++checkpoint,
          entryId: entry.id,
          source: 'autocompact',
          pass: passOf(entry.type === 'custom' ? entry.data : marker?.details),
          timestamp: isoTime(entry.timestamp),
          body,
        });
      continue;
    }
    const committed = committedFields(entry);
    if (!committed) continue;
    notes.push({
      kind: 'summary',
      epoch,
      entryId: entry.id,
      ...committed.fields,
      timestamp: isoTime(entry.timestamp),
      body: committed.body,
    });
    checkpoint = 0;
    epoch += 1;
  }
  return notes;
}

export function wantedHistory(entries: readonly CompactionPolicyEntry[]): CompactionHistoryFile[] {
  const notes = extractCompactionNotes(entries);
  const last = notes.at(-1);
  const openEpoch = last?.kind === 'checkpoint' ? last.epoch : undefined;
  return notes.map(({ body, ...fields }) => {
    const folder = fields.epoch === openEpoch ? 'in-epoch' : `epoch-${fields.epoch}`;
    const name = fields.kind === 'summary' ? 'summary' : `checkpoint-${fields.checkpoint}`;
    return historyFile(`${folder}/${name}.md`, fields, body);
  });
}

function pageLimit(value: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new RangeError('Invalid compaction note limit');
  return value;
}

/** Newest first. A cursor belongs to one branch snapshot and filter, not a mutable artifact path. */
export function listCompactionNotes(
  entries: readonly CompactionPolicyEntry[],
  options: CompactionNoteListOptions = {},
): { items: Omit<CompactionNote, 'body'>[]; nextCursor?: string } {
  const { kind, cursor, limit = 20, query = '' } = options;
  const size = pageLimit(limit, 100);
  const search = query.toLowerCase();
  const notes = extractCompactionNotes(entries);
  const matches = notes
    .filter((note) => (!kind || note.kind === kind) && (!search || note.body.toLowerCase().includes(search)))
    .reverse();
  const snapshot = sha256(JSON.stringify([1, entries.map((entry) => entry.id), notes, kind, search]));
  const cursorAt = (index: number) => snapshot + ':' + index;
  const start = cursor === undefined ? 0 : Number(cursor.split(':')[1]);
  if (
    cursor !== undefined &&
    (!Number.isSafeInteger(start) || start <= 0 || start >= matches.length || cursorAt(start) !== cursor)
  )
    throw new Error('Invalid or stale compaction note cursor');
  const items = matches.slice(start, start + size).map(({ body: _body, ...fields }) => fields);
  return start + size < matches.length ? { items, nextCursor: cursorAt(start + size) } : { items };
}

/** Offset and total are UTF-16 code units, matching String.slice. */
export function readCompactionNote(
  entries: readonly CompactionPolicyEntry[],
  options: CompactionNoteReadOptions,
): CompactionNote & { offset: number; total: number; nextOffset?: number } {
  const { entryId, offset = 0, limit = 4000 } = options;
  const size = pageLimit(limit, 16000);
  const note = extractCompactionNotes(entries).find((item) => item.entryId === entryId);
  if (!note) throw new Error('Compaction note not found on active branch');
  const total = note.body.length;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > total)
    throw new RangeError('Invalid compaction note offset');
  const end = offset + size;
  return { ...note, body: note.body.slice(offset, end), offset, total, ...(end < total ? { nextOffset: end } : {}) };
}

async function ownedHistory(paths: Path.Path, root: string, path: string, fs?: FileSystem): Promise<boolean> {
  const file = await openArtifact(paths, root, path, undefined, fs).catch((error: unknown) => {
    // Gone since the listing: nothing left to prune.
    if (error instanceof ArtifactAccessError && error.status === 404) return undefined;
    throw error instanceof Error ? error : new Error(String(error), { cause: error });
  });
  if (!file) return false;
  try {
    const bytes = await readArtifactBytes(file.handle, Math.min(file.stat.size, HEADER.length));
    return new TextDecoder().decode(bytes) === HEADER;
  } finally {
    await file.handle.close();
  }
}

/** Mirror history into the session artifact folder. Pruning touches only files carrying this mirror's header. */
export async function mirrorCompactionHistory(
  paths: Path.Path,
  root: string,
  entries: readonly CompactionPolicyEntry[],
  fs?: FileSystem,
): Promise<void> {
  const files = wantedHistory(entries);
  for (const file of files) await writeArtifactText(paths, root, file.path, file.text, fs);
  const listed = await listArtifacts(paths, root, undefined, undefined, fs);
  if (listed.error) {
    if (files.length === 0) return;
    throw new Error(listed.error);
  }
  const wanted = new Set(files.map((file) => file.path));
  const stale = listed.items.filter((item) => HISTORY_PATH.test(item.path) && !wanted.has(item.path));
  for (const item of stale)
    if (await ownedHistory(paths, root, item.path, fs)) await removeArtifact(paths, root, item.path, fs);
  for (const folder of new Set(stale.map((item) => item.path.slice(0, item.path.lastIndexOf('/')))))
    await removeArtifact(paths, root, folder, fs);
}
