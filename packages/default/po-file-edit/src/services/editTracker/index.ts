import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Effect, type Path } from 'effect';

import type { FileEditTool, TimelineEvent } from '../../types/domain';
import type { IEditTracker } from '../../types/editTracker';
import type { GitStatusPort } from '../../types/gitStatus';
import type { SnapshotStorePort } from '../../types/snapshotStore';
import type { ITimelineStore } from '../../types/timelineStore';
import type { TreeManifest, TreeManifestPort } from '../../types/treeManifest';
import { bashTargets } from '../bashTargets';
import { fileIo, runFileEdit } from '../fileEditIo';
import { lineDiff, lineDiffFromEmpty } from '../lineDiff';
import { IGNORED_DIRECTORIES } from '../manifestComparison';

const EDIT_TOOL = 'edit';
const WRITE_TOOL = 'write';
const BASH_TOOL = 'bash';
/** Code mode scripts can write files like a shell can, so they get the same git comparison. */
const EXEC_TOOL = 'exec';

/**
 * Records what the session changed, and captures enough of it to be diffed.
 *
 * Three mechanisms, because none is enough alone, and none walks the tree.
 * `edit` and `write` name their file in the call arguments, so the content is
 * read before the tool runs and both sides of the change are known exactly. A
 * `bash` command that names its outputs (`> f`, `tee f`, `sed -i f`, `rm f`)
 * gets the same treatment from its text. Whatever a command writes without
 * naming it, through a script or a build, is found by asking git which files
 * are dirty either side of the call; outside a repository it goes unseen.
 *
 * A git-found path is recorded without a baseline, because it was only
 * identified after it had already changed. That is a real limit and the wire
 * carries it as `origin: 'scan'` rather than pretending a diff exists.
 *
 * A manifest compares size and modification time, so it answers whether a file
 * differs, never when it moved. A path a previous session left dirty, or one a
 * checkout or an install rewrote, differs exactly like a path the command just
 * wrote. So a candidate is called verified only when something actually proves
 * its bytes moved: it appeared, it vanished, its recorded size differs, or its
 * content hash differs from one this session already took. Absence of proof is
 * not proof, so a candidate that shows none of those is still recorded, because
 * the timeline is the evidence, but it goes out unverified and every surface
 * leaves it out.
 *
 * ponytail: a tracked file a script deletes without naming it is not seen, since
 * the manifest only fingerprints files that exist. Carry a deletion marker in
 * the manifest if those deletions need to show.
 */
interface PendingEdit {
  tool: FileEditTool;
  filePath: string;
  before: string | undefined;
  /**
   * Whether the file was there when the call began. A missing `before` cannot
   * say on its own: content is left uncaptured both for a file that does not
   * exist and for one too large or too binary to store.
   */
  existed: boolean;
}

function objectValue(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const found = (value as Record<string, unknown>)[key];
  return typeof found === 'string' ? found : undefined;
}

export interface EditTrackerCommittedReport {
  readonly path: string;
  readonly action: 'create' | 'update' | 'delete';
  readonly tool: string;
  readonly toolCallId?: string;
  readonly revisionRef?: string;
  readonly verified: boolean;
}

export interface EditTrackerOptions {
  invocation?: PoInvocation['Service'];
  /** Injectable so a test can pin the recorded timestamps. */
  now?: () => number;
  onChanged?: (paths: readonly string[]) => Promise<void>;
  /** Called after a verified, non-noop mutation is recorded in the timeline. */
  onCommitted?: (report: EditTrackerCommittedReport) => void | Promise<void>;
  /**
   * Decides whether a first-seen scan candidate actually changed. Optional:
   * without it the tracker keeps recording every candidate it cannot disprove.
   */
  git?: GitStatusPort;
  /**
   * Told when a deferred comparison fails. Required: the chain carries on
   * regardless, so this is the only place the failure becomes visible. It must
   * not throw, or every later call waits on a rejected chain.
   */
  onScanFailed: (error: unknown) => void;
}

/**
 * How far before a call started a write may claim to have happened and still be
 * attributed to it. A working tree can sit on a filesystem that stores whole
 * seconds, which floors a write made just after the call began to a stamp just
 * before it, and the cost of being generous here is one second of the staleness
 * this check exists to remove.
 */
const MODIFIED_TOLERANCE_MS = 1000;
const SNAPSHOT_CONCURRENCY = 4;
const METADATA_CONCURRENCY = 8;

export class EditTracker implements IEditTracker {
  private readonly pending = new Map<string, PendingEdit>();
  /** The files each in-flight bash call named in its text, read before it ran. */
  private readonly named = new Map<string, PendingEdit[]>();
  /** Start time per in-flight bash call, so its end knows what it may claim. */
  private readonly bracketed = new Map<string, number>();
  /**
   * The watched files as this tracker last saw them. A bash call compares
   * against it and then replaces it, so a change made between calls is still
   * noticed on the next one.
   */
  #manifest: TreeManifest | undefined;
  /**
   * This package's own storage, which must never be reported. The timeline and
   * its snapshots can land inside the tree being watched, and recording them
   * would make every change cause another one.
   */
  private excluded: readonly string[] = [];
  /**
   * The project's own ignore rules. A path the project disowns is not worth a
   * git call, a read, or a stored copy of its content, so it is dropped before
   * it costs any of them.
   */
  private isIgnored: ((filePath: string) => boolean) | undefined;
  /**
   * The last content hash this session saw per path, from either mechanism.
   * A candidate whose hash has not moved was touched, not edited.
   */
  private readonly contents = new Map<string, string>();
  readonly #onChanged: EditTrackerOptions['onChanged'];
  readonly #onCommitted: EditTrackerOptions['onCommitted'];
  readonly #now: () => number;
  private readonly invocation: EditTrackerOptions['invocation'];
  private readonly git: GitStatusPort | undefined;
  private readonly onScanFailed: (error: unknown) => void;
  /**
   * The scan deferred by the last bash call. Every bracket joins this chain, so
   * at most one comparison runs at a time and each one sees the baseline the
   * previous one left behind.
   */
  private scanning: Promise<void> = Promise.resolve();

  readonly #manifests: TreeManifestPort;
  readonly #timeline: ITimelineStore;
  constructor(
    private readonly path: Path.Path,
    timeline: ITimelineStore,
    private readonly snapshots: SnapshotStorePort,
    manifests: TreeManifestPort,
    options: EditTrackerOptions,
  ) {
    this.#manifests = manifests;
    this.#timeline = timeline;
    this.#onChanged = options.onChanged;
    this.#onCommitted = options.onCommitted;
    this.#now = options.now ?? Date.now;
    this.git = options.git;
    this.invocation = options.invocation;
    this.onScanFailed = options.onScanFailed;
  }

  /**
   * Forgets the previous session's tree so a new one does not inherit its
   * baseline, and takes the paths this session's own bookkeeping occupies.
   */
  reset(options: { exclude?: readonly string[]; isIgnored?: (filePath: string) => boolean } = {}): void {
    this.pending.clear();
    this.named.clear();
    this.bracketed.clear();
    this.contents.clear();
    this.#manifest = undefined;
    this.scanning = Promise.resolve();
    this.excluded = options.exclude ?? [];
    this.isIgnored = options.isIgnored;
  }

  /**
   * Awaits a scan still running in the background. A caller that is about to
   * clear the timeline needs this, or the scan appends after the clear.
   */
  async flush(): Promise<void> {
    await this.scanning;
  }
  async start(id: string, tool: string, args: unknown, cwd: string): Promise<boolean> {
    // A deferred scan still owns the baseline manifest, so it settles before
    // this bracket reads or replaces it.
    const previous = this.scanning;
    return runFileEdit(
      this.invocation,
      Effect.gen({ self: this }, function* () {
        yield* fileIo(() => previous);
        if (tool === EDIT_TOOL || tool === WRITE_TOOL) {
          const supplied = objectValue(args, 'path');
          if (!supplied) return false;
          this.pending.set(id, yield* this.#prepare(tool, this.path.resolve(cwd, supplied)));
          return true;
        }
        if (tool !== BASH_TOOL && tool !== EXEC_TOOL) return false;
        // Read before the baseline, which is the one thing here that can take long
        // enough to matter: a write that races it belongs to this call.
        const startedAt = this.#now();
        const command =
          tool === BASH_TOOL && args && typeof args === 'object' && 'command' in args ? args.command : undefined;
        let named: PendingEdit[] | undefined;
        if (typeof command === 'string' || Array.isArray(command)) {
          const commands = typeof command === 'string' ? [command] : command;
          const outputs = commands.flatMap((line) =>
            typeof line === 'string' ? bashTargets(this.path, line, cwd) : [],
          );
          const targets = [...new Set(outputs)].filter((filePath) => this.#watched(cwd, filePath));
          named = yield* Effect.forEach(targets, (filePath) => this.#prepare(BASH_TOOL, filePath), {
            concurrency: SNAPSHOT_CONCURRENCY,
          });
        }
        // The first bash call of a session has nothing to compare against, so it
        // pays for the baseline; every later call reuses the previous end.
        this.#manifest ??= yield* this.#takeManifest(cwd);
        this.bracketed.set(id, startedAt);
        if (named) this.named.set(id, named);
        return true;
      }),
    );
  }

  /**
   * Reads a named file before the call that may change it. The fingerprint is
   * the only thing that tells a file being created from one whose content could
   * not be captured, because a capture answers undefined for either.
   */
  readonly #prepare = Effect.fnUntraced({ self: this }, function* (tool: FileEditTool, filePath: string) {
    const [before, fingerprint] = yield* Effect.all(
      [fileIo(() => this.snapshots.capture(filePath)), fileIo(() => this.#manifests.fingerprint(filePath))],
      { concurrency: 2 },
    );
    return { tool, filePath, before, existed: fingerprint !== undefined };
  });

  async end(id: string, isError: boolean, cwd: string): Promise<void> {
    const pending = this.pending.get(id);
    this.pending.delete(id);
    const startedAt = this.bracketed.get(id);
    this.bracketed.delete(id);
    const named = this.named.get(id) ?? [];
    this.named.delete(id);
    if (pending) {
      // A failed edit or write never landed, and its arguments named the file,
      // so there is nothing left to look for.
      if (!isError)
        await runFileEdit(
          this.invocation,
          Effect.uninterruptible(
            Effect.flatMap(
              fileIo(() => this.snapshots.capture(pending.filePath)),
              (after) => this.recordTool(pending, after, id),
            ),
          ),
        );
      return;
    }
    // A failed command may still have written before it failed. Skipping the
    // comparison would leave the baseline stale and hand those writes to
    // whichever call closes next.
    if (startedAt === undefined) return;
    // Pi awaits this hook before it hands the tool result back to the model.
    // Deferring the work onto the chain moves its cost into the model's own
    // thinking time instead of the user's wait; start() joins the same chain,
    // so ordering still holds.
    const previous = this.scanning;
    const scan = Effect.gen({ self: this }, function* () {
      yield* fileIo(() => previous);
      // Capture independently but commit in command order. A failed capture must
      // not suppress the earlier successful prefix or let a later append pass it.
      for (let offset = 0; offset < named.length; offset += SNAPSHOT_CONCURRENCY) {
        const batch = named.slice(offset, offset + SNAPSHOT_CONCURRENCY);
        const results = yield* Effect.forEach(batch, (target) => Effect.result(this.#captureNamed(target)), {
          concurrency: SNAPSHOT_CONCURRENCY,
        });
        for (const result of results) {
          const captured = yield* Effect.fromResult(result);
          if (captured) yield* this.recordTool(captured.target, captured.after, id);
        }
      }
      yield* this.#recordScan(cwd, startedAt, id);
    });
    // flush owns the deferred scan, including every admitted timeline append.
    this.scanning = runFileEdit(this.invocation, Effect.uninterruptible(scan)).catch(async (error) => {
      // Retirement can deny admission before the scan even joins its predecessor.
      await previous;
      this.onScanFailed(error);
    });
  }

  readonly #captureNamed = Effect.fnUntraced({ self: this }, function* (target: PendingEdit) {
    // A guessed target without a readable baseline belongs to the git comparison
    // unless its appearance proves this command created it.
    const recordable = target.existed
      ? target.before !== undefined
      : (yield* fileIo(() => this.#manifests.fingerprint(target.filePath))) !== undefined;
    if (!recordable) return undefined;
    const after = yield* fileIo(() => this.snapshots.capture(target.filePath));
    return { target, after };
  });

  /** A file named before the call, by `edit`, `write` or a bash command's text, read on both sides of it. */
  private readonly recordTool = Effect.fnUntraced(
    { self: this },
    function* (pending: PendingEdit, after: string | undefined, toolCallId?: string) {
      const created = !pending.existed;
      const counts = yield* this.#countChanges(pending.before, after, created);
      if (after !== undefined) this.contents.set(pending.filePath, after);
      yield* this.#append({
        version: 2,
        path: pending.filePath,
        tool: pending.tool,
        at: this.#now(),
        origin: 'tool',
        ...(pending.before === undefined ? {} : { before: pending.before }),
        ...(after === undefined ? {} : { after }),
        ...(created ? { created: true } : {}),
        ...counts,
      });
      // The tool already accounted for this path, so the next bash comparison
      // must not report it a second time under its own name.
      yield* this.#remember(pending.filePath);
      const changed = created || after === undefined || pending.before !== after;
      if (changed && this.#onCommitted) {
        // Binary and oversized files also have no snapshot. A missing hash alone never proves deletion.
        const absent =
          after === undefined && (yield* fileIo(() => this.#manifests.fingerprint(pending.filePath))) === undefined;
        if (absent && (created || pending.tool !== BASH_TOOL)) return;
        if (!absent && !created && after === undefined && pending.before === undefined) return;
        const action = absent ? 'delete' : created ? 'create' : 'update';
        const onCommitted = this.#onCommitted;
        yield* fileIo(() =>
          Promise.resolve(
            onCommitted({
              path: pending.filePath,
              action,
              tool: pending.tool,
              ...(toolCallId ? { toolCallId } : {}),
              ...(after === undefined ? {} : { revisionRef: after }),
              verified: true,
            }),
          ).catch(() => undefined),
        );
      }
    },
  );

  /**
   * Whether a path is worth watching: inside the session's tree, outside this
   * package's own storage and the directories builds and tooling fill, and not
   * disowned by the project.
   */
  #watched(cwd: string, filePath: string): boolean {
    const relative = this.path.relative(cwd, filePath);
    if (relative === '' || relative.startsWith('..') || this.path.isAbsolute(relative)) return false;
    if (this.excluded.some((entry) => filePath === entry || filePath.startsWith(`${entry}${this.path.sep}`)))
      return false;
    if (relative.split(this.path.sep).some((segment) => IGNORED_DIRECTORIES.has(segment))) return false;
    return this.isIgnored === undefined || !this.isIgnored(filePath);
  }

  /**
   * Fingerprints what git calls dirty under `cwd`, plus the paths already being
   * followed, so a file reverted to clean still shows as moved. Outside a
   * repository it holds only what it carries.
   */
  readonly #takeManifest = Effect.fnUntraced({ self: this }, function* (cwd: string, carried: Iterable<string> = []) {
    const paths = new Set(carried);
    const git = this.git;
    const dirty = git ? yield* fileIo(() => git.dirty(cwd)) : undefined;
    for (const filePath of dirty ?? []) if (this.#watched(cwd, filePath)) paths.add(filePath);
    const entries = new Map<string, string>();
    const fingerprints = yield* Effect.forEach(
      paths,
      (filePath) =>
        Effect.map(
          fileIo(() => this.#manifests.fingerprint(filePath)),
          (value) => [filePath, value] as const,
        ),
      { concurrency: METADATA_CONCURRENCY },
    );
    for (const [filePath, fingerprint] of fingerprints)
      if (fingerprint !== undefined) entries.set(filePath, fingerprint);
    return { entries };
  });

  /** Whatever a bash call actually edited, however the command wrote it. */
  readonly #recordScan = Effect.fnUntraced(
    { self: this },
    function* (cwd: string, startedAt: number, toolCallId?: string) {
      const before = this.#manifest;
      if (before === undefined) return;
      const after = yield* this.#takeManifest(cwd, before.entries.keys());
      this.#manifest = after;
      const disowned = this.isIgnored;
      const named = this.#manifests
        .changed(before, after)
        .filter((filePath) => disowned === undefined || !disowned(filePath));
      const candidates = yield* this.#writtenDuring(named, startedAt);
      if (candidates.length === 0) return;
      const unchanged = yield* fileIo(() => this.#unchangedInGit(cwd, candidates));
      for (const filePath of candidates) {
        const known = this.contents.get(filePath);
        // Asked before the file is read: a path git vouches for is worth neither
        // the read nor the stored copy that reading it leaves behind.
        if (known === undefined && unchanged.has(filePath)) continue;
        const beforePrint = before.entries.get(filePath);
        const afterPrint = after.entries.get(filePath);
        // A path that is gone has nothing to read, and reading it back would only
        // confirm that.
        const captured = afterPrint === undefined ? undefined : yield* fileIo(() => this.snapshots.capture(filePath));
        if (captured !== undefined) this.contents.set(filePath, captured);
        // The bytes are the ones this session already recorded: the call moved the
        // modification time and nothing else.
        if (captured !== undefined && captured === known) continue;
        const proven =
          beforePrint === undefined ||
          afterPrint === undefined ||
          this.#manifests.sizeChanged(beforePrint, afterPrint) ||
          (known !== undefined && captured !== undefined && captured !== known);
        yield* this.#append({
          version: 2,
          path: filePath,
          tool: BASH_TOOL,
          at: this.#now(),
          origin: 'scan',
          ...(proven ? { verified: true } : {}),
          ...(captured === undefined ? {} : { after: captured }),
        });
        if (proven && this.#onCommitted) {
          const action: 'create' | 'update' | 'delete' =
            afterPrint === undefined ? 'delete' : beforePrint === undefined ? 'create' : 'update';
          const onCommitted = this.#onCommitted;
          yield* fileIo(() =>
            Promise.resolve(
              onCommitted({
                path: filePath,
                action,
                tool: BASH_TOOL,
                ...(toolCallId ? { toolCallId } : {}),
                ...(captured === undefined ? {} : { revisionRef: captured }),
                verified: true,
              }),
            ).catch(() => undefined),
          );
        }
      }
    },
  );

  /**
   * Narrows candidates to the ones that could have been written by the call
   * being closed.
   *
   * This is what keeps a working tree that was already dirty out of the list. A
   * file whose bytes were last written before the call began was differed by
   * something else, whatever moved its fingerprint. A file that is no longer
   * there has no time to read and a delete is a change the call may well have
   * made, so it stays a candidate.
   */
  readonly #writtenDuring = Effect.fnUntraced(
    { self: this },
    function* (candidates: readonly string[], startedAt: number) {
      const floor = startedAt - MODIFIED_TOLERANCE_MS;
      const times = yield* Effect.forEach(
        candidates,
        (filePath) => fileIo(() => this.#manifests.modifiedAt(filePath)),
        {
          concurrency: METADATA_CONCURRENCY,
        },
      );
      return candidates.filter((_, index) => {
        const time = times[index];
        return time === undefined || time >= floor;
      });
    },
  );

  /** Which candidates git tracks and reports as untouched; empty when it cannot say. */
  async #unchangedInGit(cwd: string, candidates: readonly string[]): Promise<ReadonlySet<string>> {
    const unseen = candidates.filter((filePath) => !this.contents.has(filePath));
    if (this.git === undefined || unseen.length === 0) return new Set();
    return this.git.unchanged(cwd, unseen);
  }

  /** How many lines moved, when there is enough captured content to say. */
  readonly #countChanges = Effect.fnUntraced(
    { self: this },
    function* (before: string | undefined, after: string | undefined, created: boolean) {
      if (after === undefined) return {};
      if (before === undefined) {
        // A file that did not exist has an empty baseline, so every line it now
        // holds is an addition. A file that existed but went uncaptured has no
        // baseline to count against at all.
        if (!created) return {};
        const createdText = yield* fileIo(() => this.snapshots.read(after));
        if (createdText === undefined) return {};
        const fresh = lineDiffFromEmpty(createdText);
        return { additions: fresh.additions, removals: fresh.removals };
      }
      if (before === after) return { additions: 0, removals: 0 };
      const [beforeText, afterText] = yield* Effect.all(
        [fileIo(() => this.snapshots.read(before)), fileIo(() => this.snapshots.read(after))],
        { concurrency: 2 },
      );
      if (beforeText === undefined || afterText === undefined) return {};
      const diff = lineDiff(beforeText, afterText);
      return { additions: diff.additions, removals: diff.removals };
    },
  );

  /** Records the change unless it turned out to be no change at all. */
  readonly #append = Effect.fnUntraced({ self: this }, function* (event: TimelineEvent) {
    if (event.before !== undefined && event.before === event.after) return;
    yield* this.#timeline.appendEffect(event);
    // A scan proves bytes changed, not which session wrote them. Only attributed targets feed lint.
    if (event.after !== undefined && event.origin === 'tool') {
      const notify = this.#onChanged;
      if (notify)
        yield* Effect.catch(
          fileIo(() => notify([event.path])),
          (error) => Effect.sync(() => this.onScanFailed(error.cause)),
        );
    }
  });

  /**
   * Folds a path the tool layer just handled into the tracked manifest, so the
   * next bash comparison sees it as already accounted for.
   *
   * The fingerprint has to be the one a comparison would read, not a stand-in, or the
   * next comparison reports the file again under bash and every tool edit is
   * recorded twice.
   */
  readonly #remember = Effect.fnUntraced({ self: this }, function* (filePath: string) {
    if (this.#manifest === undefined) return;
    const entries = new Map(this.#manifest.entries);
    const fingerprint = yield* fileIo(() => this.#manifests.fingerprint(filePath));
    if (fingerprint === undefined) entries.delete(filePath);
    else entries.set(filePath, fingerprint);
    this.#manifest = { entries };
  });
}

/** The tools this tracker knows how to attribute a change to. */
export const TRACKED_TOOLS: readonly FileEditTool[] = [EDIT_TOOL, WRITE_TOOL, BASH_TOOL];
