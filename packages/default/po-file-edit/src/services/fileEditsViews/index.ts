import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { Path } from 'effect';

import { BINARY_SAMPLE_BYTES } from '../../constants/snapshots';
import type { FileEditVersion } from '../../types/domain';
import type { FileEditsCumulativeView, FileEditsVersionView, FileEditsWorkingView } from '../../types/fileEditsApi';
import type { SnapshotStorePort } from '../../types/snapshotStore';
import { baselineOf } from '../fileChanges';
import { lineDiff, lineDiffFromEmpty } from '../lineDiff';

/** Past this, the working view reports the file rather than carrying it. */
export const MAX_WORKING_BYTES = 1024 * 1024;

const NO_BASELINE_NOTE = 'changed by a command, so no baseline was captured; showing the file as it stands';
/**
 * A change the tool layer named but never captured content for. That is what
 * every record written before this package learned to snapshot looks like, and
 * calling those "changed by a command" would be wrong: the tool is right there
 * in the record.
 */
const NO_SNAPSHOT_NOTE = 'recorded before this session began capturing content, so there is no diff for it';
const NO_AFTER_NOTE = 'the new content could not be captured: the file is binary or past the size cap';
const NO_BEFORE_NOTE = 'the previous content could not be captured: it was binary or past the size cap';
const APPROXIMATE_NOTE = 'the changed region was too large to match line by line';

/** Like Node's utf8 read, a byte-order mark stays in the text. */
const decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });

export function hashOf(content: string): string {
  return sha256(content);
}

export function isInside(path: Path.Path, root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

/** A file the source view cannot show, with the reason it says instead. */
export function unavailable(reason: string): FileEditsWorkingView {
  return { content: '', hash: '', unavailable: true, reason };
}

/** The source view of a file's bytes: refused when oversized or binary, otherwise its text and hash. */
export function workingViewOf(raw: Uint8Array): FileEditsWorkingView {
  if (raw.byteLength > MAX_WORKING_BYTES) return unavailable(`the file is larger than ${MAX_WORKING_BYTES} bytes`);
  if (raw.subarray(0, BINARY_SAMPLE_BYTES).includes(0)) return unavailable('the file is binary');
  const content = decoder.decode(raw);
  return { content, hash: hashOf(content), unavailable: false };
}

/**
 * One recorded change as the page renders it. A change with both sides captured
 * carries its own diff; one without says why, rather than showing nothing.
 *
 * A file this session created counts as captured on both sides. Its baseline is
 * empty rather than missing, so the whole file reads as arriving at once, which
 * is exactly what happened.
 */
export async function toVersionView(
  version: FileEditVersion,
  snapshots: SnapshotStorePort,
): Promise<FileEditsVersionView> {
  const view: FileEditsVersionView = {
    index: version.index,
    tool: version.tool,
    at: version.at,
    origin: version.origin,
    additions: version.additions ?? 0,
    removals: version.removals ?? 0,
  };
  const createdHere = version.before === undefined && version.created === true;
  if (version.after === undefined || (version.before === undefined && !createdHere)) {
    // A scan found the path only after it changed, so no baseline exists. A
    // tool named the path but content was not stored: either it did not fit, or
    // the record predates content capture, which the tool tells apart.
    if (version.origin === 'tool') {
      return { ...view, note: version.after === undefined ? NO_AFTER_NOTE : NO_BEFORE_NOTE };
    }
    return { ...view, note: version.tool === 'bash' ? NO_BASELINE_NOTE : NO_SNAPSHOT_NOTE };
  }
  const after = await snapshots.read(version.after);
  if (after === undefined) {
    return { ...view, note: 'the content behind this change is no longer held' };
  }
  if (version.before === undefined) {
    const fresh = lineDiffFromEmpty(after);
    return {
      ...view,
      additions: fresh.additions,
      removals: fresh.removals,
      hunks: fresh.hunks,
      ...(fresh.approximate ? { note: APPROXIMATE_NOTE } : {}),
    };
  }
  const before = await snapshots.read(version.before);
  if (before === undefined) {
    return { ...view, note: 'the content behind this change is no longer held' };
  }
  const diff = lineDiff(before, after);
  return {
    ...view,
    additions: diff.additions,
    removals: diff.removals,
    hunks: diff.hunks,
    ...(diff.approximate ? { note: APPROXIMATE_NOTE } : {}),
  };
}

/** Everything the session did to the file: its oldest baseline against what is on disk now. */
export async function toCumulativeView(
  versions: readonly FileEditVersion[],
  working: FileEditsWorkingView,
  snapshots: SnapshotStorePort,
): Promise<FileEditsCumulativeView> {
  // A file this session created starts from nothing, and nothing is a baseline
  // the snapshot store never has to hold.
  const createdHere = versions[0]?.created === true;
  const baseline = baselineOf(versions);
  if (!createdHere && baseline === undefined) {
    return {
      additions: 0,
      removals: 0,
      note: versions[0]?.origin === 'tool' ? NO_BEFORE_NOTE : NO_BASELINE_NOTE,
    };
  }
  if (working.unavailable) {
    return { additions: 0, removals: 0, note: working.reason ?? 'the file cannot be read' };
  }
  if (createdHere || baseline === undefined) {
    const fresh = lineDiffFromEmpty(working.content);
    return {
      additions: fresh.additions,
      removals: fresh.removals,
      hunks: fresh.hunks,
      ...(fresh.approximate ? { note: APPROXIMATE_NOTE } : {}),
    };
  }
  const before = await snapshots.read(baseline);
  if (before === undefined) {
    return { additions: 0, removals: 0, note: 'the content this session started from is no longer held' };
  }
  const diff = lineDiff(before, working.content);
  return {
    additions: diff.additions,
    removals: diff.removals,
    hunks: diff.hunks,
    ...(diff.approximate ? { note: APPROXIMATE_NOTE } : {}),
  };
}
