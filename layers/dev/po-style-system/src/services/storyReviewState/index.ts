import {
  BACKGROUND_CONTEXT as context,
  createSerialRunner,
  getOrThrow,
  writeFileAtomic,
} from '@agimon-ai/po-core/platform';

import type { RenderProvenance } from '../../types/renderProvenance';
import { createDesignCheckFiles } from '../designOperations/shared';
import type { TargetRevision } from '../storyTargetApproval/type';
import type { StyleSystemPath } from '../stylePath';
import type { RecoveryChecks, StoredReview, StoryReviewStateOptions } from './type';

interface Ledger<T> {
  version: 1;
  sessionId: string;
  reviews: T[];
  targets: TargetRevision[];
}
const limit = 32 * 1024 * 1024;
function encode(value: unknown) {
  const text = JSON.stringify(value, (key, item) => {
    if (
      ArrayBuffer.isView(item) ||
      item instanceof ArrayBuffer ||
      /base64/i.test(key) ||
      (typeof item === 'string' && /^(data:image|iVBORw0KGgo)/.test(item))
    )
      throw new Error('Store frame paths, not image data.');
    return item;
  });
  if (new TextEncoder().encode(text).length > limit) throw new Error('Review ledger exceeds byte limit.');
  return text;
}

function validProvenance(p: RenderProvenance, path: StyleSystemPath) {
  return (
    typeof p?.checkoutRoot === 'string' &&
    path.isAbsolute(p.checkoutRoot) &&
    typeof p.storyPath === 'string' &&
    typeof p.storyExport === 'string' &&
    typeof p.renderHostPath === 'string' &&
    Array.isArray(p.frameManifest) &&
    p.frameManifest.length <= 8 &&
    p.frameManifest.every(
      (f) => typeof f?.frameId === 'string' && typeof f.path === 'string' && /^[a-f0-9]{64}$/.test(f.sha256),
    )
  );
}

/** One writer per session. Every mutation commits before returning, including dispatch intent. */
export function createStoryReviewState<T extends StoredReview = StoredReview>({
  fs,
  path,
  piAgentDirectory,
  sessionId,
}: StoryReviewStateOptions) {
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId) || !path.isAbsolute(piAgentDirectory))
    throw new Error('Invalid Story review session.');
  const serial = createSerialRunner();
  const files = createDesignCheckFiles(fs, new AbortController().signal, limit);
  async function location(write: boolean) {
    let dir = await files.realpath(piAgentDirectory);
    for (const part of ['po-style-system', 'reviews']) {
      dir = path.join(dir, part);
      const info = await fs.fileInfo(dir, context);
      if (!info.ok && info.error.code === 'not_found') {
        if (!write) return;
        getOrThrow(await fs.createDir(dir, { recursive: false }, context));
      } else getOrThrow(info);
      if (!(await files.lstat(dir)).isDirectory() || (await files.realpath(dir)) !== dir)
        throw new Error('Unsafe review ledger directory.');
    }
    return path.join(dir, sessionId + '.json');
  }
  function validate(data: Ledger<T>) {
    if (
      data?.version !== 1 ||
      data.sessionId !== sessionId ||
      !Array.isArray(data.reviews) ||
      !Array.isArray(data.targets) ||
      !data.reviews.every(
        (r) =>
          typeof r?.reviewId === 'string' &&
          typeof r.artifactId === 'string' &&
          typeof r.status === 'string' &&
          (r.attempts === undefined || Array.isArray(r.attempts)) &&
          validProvenance(r.provenance, path),
      ) ||
      !data.targets.every(
        (t) =>
          /^[a-f0-9]{64}$/.test(t?.requestRevisionId) &&
          t.conflictKey &&
          t.artifactId &&
          validProvenance(t.provenance, path),
      )
    )
      throw new Error('Invalid Story review ledger.');
  }
  async function read(): Promise<Ledger<T>> {
    const empty: Ledger<T> = { version: 1, sessionId, reviews: [], targets: [] };
    const file = await location(false);
    if (!file) return empty;
    const info = await fs.fileInfo(file, context);
    if (!info.ok && info.error.code === 'not_found') return empty;
    if (getOrThrow(info).kind !== 'file' || (await files.realpath(file)) !== file)
      throw new Error('Unsafe review ledger.');
    const data = JSON.parse(await files.readFile(file, 'utf8'));
    validate(data);
    return data;
  }
  async function write(data: Ledger<T>) {
    validate(data);
    await writeFileAtomic(fs, (await location(true))!, encode(data), context, path);
  }
  const listeners = new Set<(row: T) => void>();
  function subscribe(listener: (row: T) => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }
  function notify(row: T) {
    for (const listener of listeners) {
      try {
        listener(structuredClone(row));
      } catch {
        /* A disconnected observer cannot roll back the checkpoint. */
      }
    }
  }
  function put(review: T, witness?: T) {
    const copy = JSON.parse(encode(review));
    return serial(async () => {
      const data = await read();
      const previous = data.reviews.find((r) => r.reviewId === copy.reviewId);
      // Reject stale snapshots (including engine writes racing person feedback).
      if (
        (previous &&
          'revision' in previous &&
          (typeof previous.revision !== 'number' ||
            copy.revision !== previous.revision + 1 ||
            copy.statusBeforeDrift !== previous.statusBeforeDrift)) ||
        (witness && !data.reviews.some((r) => r.reviewId === witness.reviewId && encode(r) === encode(witness)))
      )
        throw Object.assign(new Error('stale-review'), { status: 409 });
      data.reviews = data.reviews.filter((r) => r.reviewId !== copy.reviewId);
      data.reviews.push(copy);
      await write(data);
      notify(copy);
    });
  }
  function saveTarget(target: TargetRevision) {
    const copy = JSON.parse(encode(target));
    return serial(async () => {
      const data = await read();
      const i = data.targets.findIndex((t) => t.requestRevisionId === copy.requestRevisionId);
      if (i < 0) data.targets.push(copy);
      else data.targets[i] = copy;
      await write(data);
      for (const row of data.reviews)
        if (row.artifactId === copy.artifactId && row.provenance.checkoutRoot === copy.provenance.checkoutRoot)
          notify(row);
    });
  }
  function recover(check: RecoveryChecks<T>) {
    return serial(async () => {
      const data = await read();
      const resume: T[] = [];
      const before = data.reviews.map((row) => encode(row));
      for (const review of data.reviews) {
        const last = review.attempts?.at(-1);
        // A lost reply is not permission to bill again, even if the previous
        // checkpoint still labels the work queued.
        let status = review.statusBeforeDrift ?? review.status;
        // An unsent repair or fallback does not make its whole chain unsent.
        const partial = ['queued', 'unsent'].includes(status) && review.attempts?.some((a) => a.state !== 'unsent');
        if (partial || status === 'dispatched' || last?.state === 'dispatched') {
          status = 'uncertain';
          if (last?.state === 'dispatched')
            review.attempts = [...review.attempts!.slice(0, -1), { ...last, state: 'uncertain' }];
        }
        const current = await check.current(review).catch(() => false);
        const durable = current && (await check.evidence(review).catch(() => false));
        if (!durable) {
          review.statusBeforeDrift = status;
          review.status = current ? 'evidence-missing' : 'stale';
          continue;
        }
        delete review.statusBeforeDrift;
        review.status = status;
        if (['queued', 'unsent'].includes(review.status) && (await check.canResume(review).catch(() => false)))
          resume.push(review);
      }
      const changed = data.reviews.filter((row, i) => encode(row) !== before[i]);
      if (changed.length) {
        for (const row of changed) if ('revision' in row && typeof row.revision === 'number') row.revision++;
        await write(data);
        changed.forEach(notify);
      }
      return resume;
    });
  }
  return {
    list: () => serial(async () => (await read()).reviews),
    put,
    subscribe,
    recover,
    targets: () => serial(async () => (await read()).targets),
    saveTarget,
    flush: () => serial(async () => {}),
  };
}
