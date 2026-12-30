import type { TranscriptImageRef, TranscriptPage } from '@agimon-ai/po-core/sessionProtocol';
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';

import { dashboardLogger } from '../lib/dashboardLogger';
type ImageRef = TranscriptImageRef['ref'];
type EntryReader = (entryId: string) => Promise<TranscriptPage>;

/** Images read lately, kept so a row scrolled back into view does not read its entry again. */
const MAX_CACHED_IMAGES = 24;
/**
 * Base64 characters, one byte each, kept across those images. Rows on screen hold their own image and unsent
 * attachments live in the composer's store, so dropping one here only costs a later row another read.
 */
const MAX_CACHED_IMAGE_BYTES = 32 * 1024 * 1024;
/** How deep a value is searched for references, as deep as the server looks for images under a message. */
const MAX_REF_DEPTH = 34;
const readers = new Map<string, EntryReader>();
/** Bytes stay 0 while an image is still being read. */
const cache = new Map<string, { data: Promise<string>; bytes: number }>();
/** Entry reads in flight, so images in one entry, such as a tool result's content and its details, share one read. */
const entryReads = new Map<string, Promise<TranscriptPage>>();

function trimImageBytes(): void {
  let total = 0;
  for (const { bytes } of cache.values()) total += bytes;
  for (const [key, { bytes }] of cache) {
    if (total <= MAX_CACHED_IMAGE_BYTES) return;
    if (bytes === 0) continue;
    cache.delete(key);
    total -= bytes;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function refKey(ref: ImageRef): string {
  return `${ref.entryId}\n${'path' in ref ? JSON.stringify(ref.path) : String(ref.part)}`;
}

/** Lets images in the fold under `storeKey` read their saved entry. The transcript paging that fold binds it. */
export function bindImageReader(storeKey: string, read: EntryReader): () => void {
  readers.set(storeKey, read);
  return () => {
    if (readers.get(storeKey) !== read) return;
    readers.delete(storeKey);
    for (const key of cache.keys()) if (key.startsWith(`${storeKey}\n`)) cache.delete(key);
  };
}

/** The base64 data of an image a transcript sent by reference, read from the saved entry that holds it. */
export function loadImageRef(storeKey: string, ref: ImageRef): Promise<string> {
  const key = `${storeKey}\n${refKey(ref)}`;
  const cached = cache.get(key);
  if (cached) {
    cache.delete(key);
    cache.set(key, cached);
    return cached.data;
  }
  const read = readers.get(storeKey);
  if (!read) return Promise.reject(new Error('No transcript reader is bound for this image.'));
  const entryKey = `${storeKey}\n${ref.entryId}`;
  let reading = entryReads.get(entryKey);
  if (!reading) {
    const started = read(ref.entryId);
    // Only the images are kept once the read settles, never the whole entry.
    const forget = () => {
      if (entryReads.get(entryKey) === started) entryReads.delete(entryKey);
    };
    started.then(forget, forget);
    entryReads.set(entryKey, started);
    reading = started;
  }
  const loading = reading.then((page) => {
    const entry = page.entries[0];
    const message = isRecord(entry) ? entry.message : undefined;
    const path = 'path' in ref ? ref.path : ['content', ref.part];
    const block = path.reduce<unknown>(
      (value, step) => (isRecord(value) || Array.isArray(value) ? (value as Record<string, unknown>)[step] : undefined),
      message,
    );
    if (!isRecord(block) || typeof block.data !== 'string') throw new Error('The referenced image was not found.');
    return block.data;
  });
  const entry = { data: loading, bytes: 0 };
  cache.set(key, entry);
  loading.then(
    (data) => {
      entry.bytes = data.length;
      trimImageBytes();
    },
    () => {
      // A failed read is not remembered, so the image is asked for again the next time it is shown.
      if (cache.get(key) === entry) cache.delete(key);
    },
  );
  if (cache.size > MAX_CACHED_IMAGES) cache.delete(cache.keys().next().value!);
  return loading;
}

/** The fold whose saved entries an image reference points into: the store key its transcript pages under. */
export const ImageRefScope = createContext<string | null>(null);

function unreadRef(block: unknown): ImageRef | undefined {
  if (!isRecord(block) || typeof block.data === 'string' || !isRecord(block.ref)) return undefined;
  const { entryId, part, path } = block.ref;
  if (typeof entryId !== 'string') return undefined;
  if (typeof part === 'number') return { entryId, part };
  return Array.isArray(path) && path.every((step) => typeof step === 'string' || typeof step === 'number')
    ? { entryId, path }
    : undefined;
}

/** Every unread reference in `value`, however deep, such as an image in a tool result's details. */
function unreadRefs(value: unknown, depth = 0, found: ImageRef[] = []): ImageRef[] {
  const ref = unreadRef(value);
  if (ref) found.push(ref);
  else if (depth < MAX_REF_DEPTH && (isRecord(value) || Array.isArray(value)))
    for (const item of Object.values(value)) unreadRefs(item, depth + 1, found);
  return found;
}

/** `value` with each reference read so far given its data, copying only the containers on the way to one. */
function withData(value: unknown, loaded: Readonly<Record<string, string>>, depth = 0): unknown {
  const ref = unreadRef(value);
  if (ref) {
    const data = loaded[refKey(ref)];
    return data ? { ...(value as object), data } : value;
  }
  if (depth >= MAX_REF_DEPTH || !(isRecord(value) || Array.isArray(value))) return value;
  let copy: Record<string, unknown> | unknown[] | undefined;
  for (const [key, item] of Object.entries(value)) {
    const next = withData(item, loaded, depth + 1);
    if (next === item) continue;
    copy ??= Array.isArray(value) ? [...value] : { ...value };
    (copy as Record<string, unknown>)[key] = next;
  }
  return copy ?? value;
}

/**
 * `value` with each image a transcript sent by reference given its `data` once read, however deep it sits, for
 * renderers written against inline images. The same value while there is nothing to fill in, so memoized rows stay put.
 */
export function useImageRefs<T>(value: T): T {
  return useImageRefState(value).value;
}

export type ImageRefStatus = 'loading' | 'ready' | 'error';

export interface ImageRefState<T> {
  value: T;
  /** ready once every reference has data, error when any read failed, else loading. */
  status: ImageRefStatus;
  /** Reads the failed references again. */
  retry: () => void;
}

/** The status of a set of references, from which keys are wanted, loaded and failed. */
export function imageRefStatus(
  wanted: readonly string[],
  loaded: Readonly<Record<string, unknown>>,
  failed: ReadonlySet<string>,
): ImageRefStatus {
  if (wanted.some((key) => failed.has(key))) return 'error';
  return wanted.every((key) => key in loaded) ? 'ready' : 'loading';
}

/** useImageRefs with the read status and a retry, so a card can show loading and failure instead of nothing. */
export function useImageRefState<T>(value: T): ImageRefState<T> {
  const storeKey = useContext(ImageRefScope);
  const [loaded, setLoaded] = useState<Readonly<Record<string, string>>>({});
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const [attempt, setAttempt] = useState(0);
  const wanted = useMemo(() => JSON.stringify(unreadRefs(value)), [value]);
  useEffect(() => {
    if (storeKey === null || wanted === '[]') return;
    let live = true;
    for (const ref of JSON.parse(wanted) as ImageRef[]) {
      const key = refKey(ref);
      loadImageRef(storeKey, ref).then(
        (data) => {
          if (!live) return;
          setLoaded((current) => ({ ...current, [key]: data }));
          setFailed((current) => {
            if (!current.has(key)) return current;
            const next = new Set(current);
            next.delete(key);
            return next;
          });
        },
        (error: unknown) => {
          dashboardLogger.warn('A referenced transcript image could not be read', { error });
          if (live) setFailed((current) => (current.has(key) ? current : new Set(current).add(key)));
        },
      );
    }
    return () => {
      live = false;
    };
  }, [storeKey, wanted, attempt]);
  const retry = useCallback(() => {
    setFailed(new Set());
    setAttempt((current) => current + 1);
  }, []);
  return useMemo(() => {
    const keys = (JSON.parse(wanted) as ImageRef[]).map(refKey);
    return {
      value: wanted === '[]' ? value : (withData(value, loaded) as T),
      status: imageRefStatus(keys, loaded, failed),
      retry,
    };
  }, [value, wanted, loaded, failed, retry]);
}
