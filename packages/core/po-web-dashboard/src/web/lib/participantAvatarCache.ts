/** How long a loaded participant picture is reused before the next load asks the host again. */
const PRESENT_MS = 5 * 60_000;
/** How long a missing picture is remembered, so a newly added one still shows soon. */
const MISSING_MS = 30_000;
/** Completed loads kept per client. A load still in flight is never dropped, so it is never requested twice. */
const MAX_COMPLETED = 128;
/** Characters kept across completed loads. The phone's pictures are base64 data URIs, up to 256 KB each. */
const MAX_COMPLETED_BYTES = 8 * 1024 * 1024;

interface Entry {
  readonly value: Promise<unknown>;
  /** Infinity while the load is in flight. */
  expiresAt: number;
  bytes: number;
}

const entries = new Map<string, Entry>();

function trim(): void {
  let completed = 0;
  let bytes = 0;
  for (const entry of entries.values()) {
    if (entry.expiresAt !== Infinity) completed += 1;
    bytes += entry.bytes;
  }
  for (const [key, entry] of entries) {
    if (completed <= MAX_COMPLETED && bytes <= MAX_COMPLETED_BYTES) return;
    if (entry.expiresAt === Infinity) continue;
    entries.delete(key);
    completed -= 1;
    bytes -= entry.bytes;
  }
}

/**
 * One participant picture load per session and person at a time. Rows showing the same person share it, a missing
 * picture (`null` or `undefined`) is remembered briefly, and a failed load is forgotten so the next row retries.
 */
export function cacheParticipantAvatar<T>(sessionId: string, profileId: string, load: () => Promise<T>): Promise<T> {
  const key = JSON.stringify([sessionId, profileId]);
  const cached = entries.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value as Promise<T>;
  const value = load();
  const entry: Entry = { value, expiresAt: Infinity, bytes: 0 };
  entries.delete(key);
  entries.set(key, entry);
  value.then(
    (result) => {
      if (entries.get(key) !== entry) return;
      entry.expiresAt = Date.now() + (result == null ? MISSING_MS : PRESENT_MS);
      if (typeof result === 'string') entry.bytes = result.length;
      trim();
    },
    () => {
      if (entries.get(key) === entry) entries.delete(key);
    },
  );
  return value;
}
