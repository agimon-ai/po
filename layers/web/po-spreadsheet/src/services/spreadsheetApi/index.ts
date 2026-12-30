import { validateArtifactRead } from '@agimon-ai/po-artifact/artifactFiles';
import { type PoApiCaller, poApiCallerFrom } from '@agimon-ai/po-core/packageApi';
import { Cause, Deferred, Effect, Exit, Result, Scope, Semaphore } from 'effect';
import { Base64, Hex } from 'effect/encoding';
import { Hono } from 'hono';

import { InflateLimitExceeded } from '../../dataTypes/inflateErrors';
import { RequestError } from '../../dataTypes/spreadsheetApiErrors';
import { SpreadsheetEngineStopped } from '../../dataTypes/spreadsheetEngineErrors';
import { routes } from '../../types/apiRoutes';
import type {
  SpreadsheetDownload,
  SpreadsheetEdit,
  SpreadsheetFileState,
  SpreadsheetView,
} from '../../types/spreadsheetApi';
// The type module, not the engine: importing the engine would bundle its WASM into every edge session.
import type { EngineBook } from '../spreadsheetEngine/type';
import { inflatedLength } from './host';
import type { SpreadsheetApiOptions } from './type';

/** Author's own document ceiling. */
// safety-cap: 25 MiB workbook input cap
const WORKBOOK_SAFETY_BYTES = 25 * 1024 * 1024;
const OPEN_WORKBOOKS = 4;
const VIEW_PAD = 20;
const VIEW_ROWS = 500;
const VIEW_COLUMNS = 52;
const CELL = /^[A-Z]{1,3}[1-9]\d{0,6}$/;
const SHEET_NAME = /^[^[\]:*?/\\]{1,31}$/;
/** Author's spelling for a file in the session artifact folder. */
const ARTIFACT_PREFIX = 'artifact:';
/** Parts GridCraft reads and writes back; anything else may come back simplified, so saving asks first. */
const PLAIN_PART =
  /^(?:\[Content_Types\]\.xml|_rels\/\.rels|docProps\/[^/]+\.xml|xl\/workbook\.xml|xl\/_rels\/workbook\.xml\.rels|xl\/worksheets\/sheet\d+\.xml|xl\/styles\.xml|xl\/sharedStrings\.xml|xl\/theme\/theme\d+\.xml|xl\/calcChain\.xml)$/;
// Author's OOXML limits (po-author structuredDocuments/common.ts), applied before GridCraft parses the archive.
const MAX_ENTRIES = 4096;
const MAX_EXPANDED_BYTES = 100 * 1024 * 1024;
const MAX_RATIO = 100;

interface OpenWorkbook {
  book: EngineBook;
  revision: number;
  /** Where saves go; undefined for an artifact, which Author never overwrites. */
  target?: { root: string; relative: string };
  /** SHA-256 of the file as last read or written, so a save never overwrites someone else's change. */
  sha256: string;
  lossyParts: string[];
  consented: boolean;
}

type Failure = RequestError | SpreadsheetEngineStopped;
interface Slot {
  real: string;
  ready: Deferred.Deferred<OpenWorkbook, Failure>;
  lock: Semaphore.Semaphore;
  users: number;
  entry?: OpenWorkbook;
  invalid?: Failure;
}
const asError = (cause: unknown): Failure =>
  cause instanceof SpreadsheetEngineStopped || cause instanceof RequestError
    ? cause
    : new RequestError({ message: cause instanceof Error ? cause.message : String(cause), status: 400 });
const attempt = <A>(task: () => Promise<A>) => Effect.tryPromise({ try: task, catch: asError });

const columnName = (index: number): string =>
  (index >= 26 ? columnName(Math.floor(index / 26) - 1) : '') + String.fromCodePoint(65 + (index % 26));

const sha256 = (bytes: Uint8Array) =>
  attempt(() => crypto.subtle.digest('SHA-256', bytes.slice())).pipe(
    Effect.map((hash) => Hex.encode(new Uint8Array(hash))),
  );

const unreadable = (why: string) =>
  new RequestError({ message: `Po could not read this workbook's archive: ${why}.`, status: 400 });
const tooLarge = (why: string) =>
  new RequestError({ message: `The workbook is too large to open: ${why}.`, status: 413 });

/**
 * Checks the ZIP before GridCraft sees it, and answers the part names outside the plain-workbook set.
 * Every entry is inflated with an output cap, so a header that understates its size is caught here,
 * not inside the engine. ZIP64, encryption and methods other than stored and deflate are refused.
 */
export const archiveParts = Effect.fnUntraced(function* (bytes: Uint8Array) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let at = bytes.byteLength - 22; at >= Math.max(0, bytes.byteLength - 65_557); at -= 1)
    if (data.getUint32(at, true) === 0x06054b50) {
      end = at;
      break;
    }
  if (end < 0) return yield* Effect.fail(unreadable('it is not a ZIP file'));
  const count = data.getUint16(end + 10, true);
  if (count === 0xffff || data.getUint32(end + 16, true) === 0xffffffff)
    return yield* Effect.fail(unreadable('ZIP64 is not supported'));
  if (count > MAX_ENTRIES) return yield* Effect.fail(tooLarge(`more than ${MAX_ENTRIES} parts`));
  let at = data.getUint32(end + 16, true);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const names = new Set<string>();
  const parts: string[] = [];
  let expanded = 0;
  for (let entry = 0; entry < count; entry += 1) {
    if (at + 46 > end || data.getUint32(at, true) !== 0x02014b50)
      return yield* Effect.fail(unreadable('its directory is damaged'));
    const flags = data.getUint16(at + 8, true);
    const method = data.getUint16(at + 10, true);
    const compressed = data.getUint32(at + 20, true);
    const size = data.getUint32(at + 24, true);
    const nameLength = data.getUint16(at + 28, true);
    const local = data.getUint32(at + 42, true);
    const name = yield* Effect.try({
      try: () => decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength)),
      catch: () => unreadable('a part name is not valid UTF-8'),
    });
    at += 46 + nameLength + data.getUint16(at + 30, true) + data.getUint16(at + 32, true);
    if (
      name === '' ||
      name.startsWith('/') ||
      /[\\\0]|^[A-Za-z]:/.test(name) ||
      name.split('/').some((segment) => segment === '..' || segment === '.')
    )
      return yield* Effect.fail(unreadable(`unsafe part name ${JSON.stringify(name)}`));
    if (names.has(name.toLowerCase())) return yield* Effect.fail(unreadable(`duplicate part ${JSON.stringify(name)}`));
    names.add(name.toLowerCase());
    if (flags & 1) return yield* Effect.fail(unreadable('it is encrypted'));
    if (method !== 0 && method !== 8)
      return yield* Effect.fail(unreadable(`part ${JSON.stringify(name)} uses an unsupported compression`));
    if (size > Math.max(1, compressed) * MAX_RATIO)
      return yield* Effect.fail(tooLarge(`part ${JSON.stringify(name)} expands too far`));
    expanded += size;
    if (expanded > MAX_EXPANDED_BYTES) return yield* Effect.fail(tooLarge('its parts expand past 100 MiB'));
    // The declared sizes must be true: inflate with a cap one byte past the claim.
    if (local + 30 > bytes.byteLength || data.getUint32(local, true) !== 0x04034b50)
      return yield* Effect.fail(unreadable('a part header is damaged'));
    const start = local + 30 + data.getUint16(local + 26, true) + data.getUint16(local + 28, true);
    if (start + compressed > bytes.byteLength) return yield* Effect.fail(unreadable('a part is cut short'));
    const body = bytes.subarray(start, start + compressed);
    let actual = compressed;
    if (method === 8) {
      actual = yield* inflatedLength(body, size + 1).pipe(
        Effect.mapError((error) =>
          error instanceof InflateLimitExceeded
            ? tooLarge(`part ${JSON.stringify(name)} is larger than its header says`)
            : unreadable(`part ${JSON.stringify(name)} is damaged`),
        ),
      );
    }
    if (actual !== size)
      return yield* Effect.fail(unreadable(`part ${JSON.stringify(name)} does not match its header`));
    if (!name.endsWith('/') && !PLAIN_PART.test(name)) parts.push(name);
  }
  return parts;
});

const fileState = (entry: OpenWorkbook): SpreadsheetFileState => ({
  state:
    entry.target === undefined ? 'readOnly' : entry.lossyParts.length > 0 && !entry.consented ? 'consent' : 'saved',
  lossyParts: entry.lossyParts,
});

function lines(edit: Extract<SpreadsheetEdit, { at: number }>): string {
  const rows = edit.kind.endsWith('Rows') || edit.kind === 'rowHeight';
  const count = edit.count ?? 1;
  const limit = rows ? 1_048_576 : 16_384;
  if (!Number.isInteger(edit.at) || !Number.isInteger(count) || edit.at < 1 || count < 1 || edit.at + count - 1 > limit)
    throw new RequestError({ message: 'Choose rows or columns inside the sheet.', status: 400 });
  const last = edit.at + count - 1;
  return rows ? `${edit.at}:${last}` : `${columnName(edit.at - 1)}:${columnName(last - 1)}`;
}

/** Applies one validated edit. Protected-sheet refusals come from the engine wrapper. */
const apply = Effect.fnUntraced(function* (workbook: EngineBook, sheet: string, edit: SpreadsheetEdit) {
  switch (edit.kind) {
    case 'setCell':
      if (!CELL.test(edit.cell) || typeof edit.input !== 'string' || edit.input.length > 32_767)
        return yield* Effect.fail(
          new RequestError({ message: 'Enter a cell such as B5 and up to 32,767 characters.', status: 400 }),
        );
      yield* attempt(() => workbook.call('set_cell', sheet, edit.cell, edit.input));
      return sheet;
    case 'insertRows':
      yield* attempt(() => workbook.call('insert_rows', sheet, lines(edit)));
      return sheet;
    case 'deleteRows':
      yield* attempt(() => workbook.call('delete_rows', sheet, lines(edit)));
      return sheet;
    case 'insertColumns':
      yield* attempt(() => workbook.call('insert_columns', sheet, lines(edit)));
      return sheet;
    case 'deleteColumns':
      yield* attempt(() => workbook.call('delete_columns', sheet, lines(edit)));
      return sheet;
    case 'columnWidth':
    case 'rowHeight': {
      const max = edit.kind === 'columnWidth' ? 1800 : 546;
      if (typeof edit.size !== 'number' || !Number.isFinite(edit.size) || edit.size < 0 || edit.size > max)
        return yield* Effect.fail(new RequestError({ message: `Choose a size from 0 to ${max} pixels.`, status: 400 }));
      if (edit.kind === 'columnWidth')
        yield* attempt(() => workbook.call('column_width', sheet, lines(edit), Math.round(edit.size)));
      else yield* attempt(() => workbook.call('row_height', sheet, lines(edit), Math.round(edit.size)));
      return sheet;
    }
    case 'addSheet':
      if (typeof edit.name !== 'string' || !SHEET_NAME.test(edit.name))
        return yield* Effect.fail(
          new RequestError({
            message: 'Name the sheet with up to 31 characters, without [ ] : * ? / \\.',
            status: 400,
          }),
        );
      yield* attempt(() => workbook.call('add_sheet', edit.name));
      return edit.name;
    case 'undo':
      yield* attempt(() => workbook.call('undo'));
      return sheet;
    default:
      return yield* Effect.fail(new RequestError({ message: 'Unknown edit.', status: 400 }));
  }
});

export function createSpreadsheetApi({
  invocation,
  path,
  cwd,
  artifactRoot,
  files,
  save,
  engine,
  onNotice,
  auditTrail,
}: SpreadsheetApiOptions) {
  const app = new Hono();
  // Marks in-process requests from the codemode namespace so edits attribute to the assistant rather than unknown HTTP.
  const internalCallers = new WeakMap<Request, PoApiCaller | null | undefined>();
  const callerOf = (request: Request): PoApiCaller | null | undefined =>
    internalCallers.has(request) ? internalCallers.get(request) : (poApiCallerFrom(request.headers) ?? null);
  const recordAudit = async (
    filePath: string,
    revisionRef: string,
    caller: PoApiCaller | null | undefined,
  ): Promise<void> => {
    const audit = auditTrail?.();
    if (audit === undefined) return;
    try {
      await audit.recordCommitted({
        resource: { kind: 'file', path: filePath },
        action: 'update',
        producer: 'po-spreadsheet',
        mutationKey: crypto.randomUUID(),
        revisionRef,
        ...(caller === undefined ? {} : { caller }),
      });
    } catch (error) {
      // The save already committed; never fail or repeat it because audit recording failed.
      const message = `Spreadsheet audit trail recording failed: ${error instanceof Error ? error.message : String(error)}`;
      if (onNotice) onNotice(message);
      else void invocation.runExit(Effect.logWarning(message));
    }
  };
  // ponytail: at most OPEN_WORKBOOKS stay in memory; evicting a saved one loses nothing, an artifact's
  // or an unconsented workbook's unsaved edits go with it.
  // `revision` counts applied edits, so a reader can fence its writes against edits it has not seen.
  const workbooks = new Map<string, Slot>();
  // Busy evictees keep their handle and permit until the last queued operation leaves.
  const active = new Map<string, Slot>();
  const opens = Scope.makeUnsafe();
  const drained = Deferred.makeUnsafe<void>();
  let closed = false;

  function free(slot: Slot) {
    try {
      slot.entry?.book.free();
    } catch {
      const message = 'Spreadsheet workbook cleanup failed.';
      if (onNotice) onNotice(message);
      else void invocation.runExit(Effect.logWarning(message));
    }
  }
  function release(slot: Slot) {
    if (--slot.users !== 0) return;
    active.delete(slot.real);
    if (workbooks.get(slot.real) !== slot) free(slot);
    if (closed && !active.size) Deferred.doneUnsafe(drained, Exit.void);
  }

  const resolve = Effect.fnUntraced(function* (requested: string | undefined) {
    if (
      typeof requested !== 'string' ||
      requested === '' ||
      requested.includes('\0') ||
      path.isAbsolute(requested) ||
      !requested.toLowerCase().endsWith('.xlsx')
    )
      return yield* Effect.fail(
        new RequestError({ message: 'Open an .xlsx file inside the session workspace or its artifacts.', status: 400 }),
      );
    const artifact = requested.startsWith(ARTIFACT_PREFIX);
    const base = artifact ? artifactRoot : cwd;
    if (base === undefined)
      return yield* Effect.fail(new RequestError({ message: 'This session has no artifact folder.', status: 400 }));
    const relative = artifact ? requested.slice(ARTIFACT_PREFIX.length) : requested;
    // po-artifact's own read policy, so private workflow files stay private here too.
    if (artifact)
      yield* Effect.try({
        try: () => validateArtifactRead(relative),
        catch: (error) =>
          new RequestError({ message: error instanceof Error ? error.message : 'Invalid artifact path.', status: 403 }),
      });
    const canonical = (name: string) =>
      attempt(() => files.canonical(name)).pipe(
        Effect.mapError(() => new RequestError({ message: 'The workbook was not found.', status: 404 })),
      );
    const root = yield* canonical(base);
    const real = yield* canonical(path.resolve(root, relative));
    if (!real.startsWith(`${root}${path.sep}`))
      return yield* Effect.fail(
        new RequestError({ message: 'The workbook is outside the session workspace.', status: 403 }),
      );
    return { real, root, artifact };
  });

  const acquire = Effect.fnUntraced(function* ({
    real,
    root,
    artifact,
  }: {
    real: string;
    root: string;
    artifact: boolean;
  }) {
    if (closed)
      return yield* Effect.fail(new SpreadsheetEngineStopped({ message: 'Spreadsheet session is unavailable.' }));
    const found = active.get(real) ?? workbooks.get(real);
    if (found) {
      found.users++;
      active.set(real, found);
      return found;
    }
    // One lease for the shared open, one for its first caller. Cancelling a waiter must not
    // interrupt the open or leave a late handle outside the session's cleanup.
    const slot: Slot = { real, ready: Deferred.makeUnsafe(), lock: Semaphore.makeUnsafe(1), users: 2 };
    active.set(real, slot);
    workbooks.set(real, slot);
    if (workbooks.size > OPEN_WORKBOOKS) {
      const oldest = workbooks.values().next().value!;
      workbooks.delete(oldest.real);
      if (!oldest.users) free(oldest);
    }
    const load = Effect.gen(function* () {
      if ((yield* attempt(() => files.size(real))) > WORKBOOK_SAFETY_BYTES)
        return yield* Effect.fail(new RequestError({ message: 'The workbook is larger than 25 MiB.', status: 413 }));
      const bytes = yield* attempt(() => files.read(real));
      const lossyParts = yield* archiveParts(bytes);
      const digest = yield* sha256(bytes);
      const target = artifact
        ? {}
        : { target: { root, relative: path.relative(root, real).split(path.sep).join('/') } };
      const book = yield* Effect.uninterruptible(attempt(() => engine.open(bytes)));
      slot.entry = { book, revision: 0, ...target, sha256: digest, lossyParts, consented: false };
      return slot.entry;
    });
    yield* load.pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (Exit.isFailure(exit) && workbooks.get(real) === slot) workbooks.delete(real);
          Deferred.doneUnsafe(slot.ready, exit);
          release(slot);
        }),
      ),
      Effect.forkIn(opens, { startImmediately: true }),
    );
    return slot;
  });

  const persist = Effect.fnUntraced(function* (
    entry: OpenWorkbook,
    realPath: string,
    caller: PoApiCaller | null | undefined,
  ) {
    const target = entry.target;
    if (!target || fileState(entry).state !== 'saved') return;
    const bytes = yield* attempt(() => entry.book.call('save'));
    entry.sha256 = yield* Effect.tryPromise({
      try: () => save({ ...target, bytes, expectedSha256: entry.sha256 }),
      catch: (error) =>
        (error as { status?: unknown }).status === 409
          ? new RequestError({
              message:
                'STALE_DOCUMENT: the file changed on disk, so Po did not overwrite it and reopened it. Read it again.',
              status: 409,
            })
          : new RequestError({
              message: 'Po could not save the workbook, so it reopened the file: ' + asError(error).message,
              status: 400,
            }),
    });
    yield* Effect.promise(() => recordAudit(realPath, entry.sha256, caller));
  });

  const view = Effect.fnUntraced(function* (entry: OpenWorkbook, sheet: string) {
    const json = yield* attempt(() => entry.book.call('view', sheet, VIEW_PAD, VIEW_ROWS, VIEW_COLUMNS));
    const data = yield* Effect.try({
      try: () => JSON.parse(json) as Pick<SpreadsheetView, 'sheets' | 'sheet'>,
      catch: asError,
    });
    return { ...data, revision: entry.revision, file: fileState(entry) };
  });

  app.onError((error, context) => {
    if (error instanceof RequestError && error.status !== 400)
      return context.json({ error: error.message }, error.status);
    if (error instanceof SpreadsheetEngineStopped) {
      return context.json({ error: error.message }, 503);
    }
    // Engine refusals explain themselves; the protected-sheet one gets the code the guide names.
    const text = (error.message || 'The spreadsheet engine failed.').replace(
      'Protected sheet is read-only',
      'PROTECTED_SHEET: this sheet is protected in the workbook, so Po keeps it read-only.',
    );
    return context.json({ error: text }, 400);
  });
  app.use(async (context, next) => {
    await next();
    context.header('Cache-Control', 'no-store');
  });

  function invalidate(slot: Slot, error: Failure) {
    slot.invalid = error;
    workbooks.delete(slot.real);
  }
  const write = (slot: Slot, entry: OpenWorkbook, caller: PoApiCaller | null | undefined) =>
    persist(entry, slot.real, caller).pipe(Effect.tapError((error) => Effect.sync(() => invalidate(slot, error))));

  // The permit wait is cancellable. Once admitted keep the handle through the engine reply
  // and guarded write even if the requester disconnects. Never retry mutations or timeouts.
  function operate<A>(
    requested: string | undefined,
    read: boolean,
    work: (entry: OpenWorkbook, slot: Slot) => Effect.Effect<A, Failure>,
  ): Effect.Effect<A, Failure> {
    const once = (retry: boolean): Effect.Effect<A, Failure> =>
      Effect.gen(function* () {
        const location = yield* resolve(requested);
        let reopen = false;
        const result = yield* Effect.acquireUseRelease(
          acquire(location),
          (slot) =>
            Effect.gen(function* () {
              const entry = yield* Deferred.await(slot.ready);
              return yield* slot.lock.withPermits(1)(
                Effect.uninterruptible(
                  Effect.suspend(() => {
                    if (slot.invalid) return Effect.fail(slot.invalid);
                    return work(entry, slot).pipe(
                      Effect.tapError((error) =>
                        Effect.sync(() => {
                          if (error instanceof SpreadsheetEngineStopped) {
                            reopen =
                              retry &&
                              error.message.startsWith('ENGINE_STOPPED:') &&
                              (!entry.revision || fileState(entry).state === 'saved');
                            invalidate(slot, error);
                          }
                        }),
                      ),
                    );
                  }),
                ),
              );
            }),
          (slot) => Effect.sync(() => release(slot)),
        ).pipe(Effect.result);
        if (Result.isSuccess(result)) return result.success;
        if (reopen) return yield* once(false);
        return yield* Effect.fail(result.failure);
      });
    return once(read);
  }

  async function run<A>(signal: AbortSignal, program: Effect.Effect<A, Failure>) {
    const exit = await invocation.runExit(
      program.pipe(Effect.withSpan('po_spreadsheet.request', {}, { captureStackTrace: false })),
      { signal },
    );
    if (Exit.isSuccess(exit)) return exit.value;
    const failure = Cause.findError(exit.cause);
    if (Result.isSuccess(failure)) throw failure.success;
    signal.throwIfAborted();
    throw new Error('Spreadsheet request failed.', { cause: exit.cause });
  }

  app.get(routes.view.path, async (context) =>
    context.json(
      await run(
        context.req.raw.signal,
        operate(context.req.query('path'), true, (entry) => view(entry, context.req.query('sheet') ?? '')),
      ),
    ),
  );

  app.post(routes.edit.path, async (context) => {
    const body = (await context.req.json().catch(() => undefined)) as
      | { path?: string; sheet?: unknown; revision?: unknown; edits?: unknown }
      | undefined;
    const edits = body?.edits;
    if (
      typeof body?.sheet !== 'string' ||
      (body.revision !== undefined && !Number.isInteger(body.revision)) ||
      !Array.isArray(edits) ||
      edits.length === 0 ||
      edits.length > 500 ||
      !edits.every((edit) => typeof edit === 'object' && edit !== null)
    )
      throw new RequestError({ message: 'Send a path, a sheet and 1 to 500 edits.', status: 400 });
    const caller = callerOf(context.req.raw);
    const result = await run(
      context.req.raw.signal,
      operate(body.path, false, (workbook, slot) =>
        Effect.gen(function* () {
          if (body.revision !== undefined && body.revision !== workbook.revision)
            return yield* Effect.fail(
              new RequestError({
                message: 'STALE_DOCUMENT: the workbook changed since it was read. Read it again.',
                status: 409,
              }),
            );
          let sheet = body.sheet as string;
          let failure: Failure | undefined;
          let applied = 0;
          for (const [index, edit] of (edits as SpreadsheetEdit[]).entries()) {
            const outcome = yield* Effect.result(apply(workbook.book, sheet, edit));
            if (Result.isSuccess(outcome)) {
              sheet = outcome.success;
              workbook.revision += 1;
              applied += 1;
            } else {
              const error = outcome.failure;
              if (error instanceof SpreadsheetEngineStopped) return yield* Effect.fail(error);
              // Earlier edits stay applied and saved; say which one stopped the batch.
              // Keep the caught Error itself, so a RequestError keeps its status.
              failure = error;
              if (edits.length > 1) failure.message = `Edit ${index + 1} of ${edits.length}: ${failure.message}`;
              break;
            }
          }
          if (applied > 0) yield* write(slot, workbook, caller);
          if (failure !== undefined) return yield* Effect.fail(failure);
          return yield* view(workbook, sheet);
        }),
      ),
    );
    return context.json(result);
  });

  app.post(routes.consent.path, async (context) => {
    const body = (await context.req.json().catch(() => undefined)) as { path?: string; sheet?: unknown } | undefined;
    if (typeof body?.sheet !== 'string') throw new RequestError({ message: 'Send a path and a sheet.', status: 400 });
    const caller = callerOf(context.req.raw);
    const result = await run(
      context.req.raw.signal,
      operate(body.path, false, (workbook, slot) =>
        Effect.gen(function* () {
          if (workbook.target === undefined)
            return yield* Effect.fail(new RequestError({ message: 'Artifacts are read-only.', status: 403 }));
          workbook.consented = true;
          if (workbook.revision > 0) yield* write(slot, workbook, caller);
          return yield* view(workbook, body.sheet as string);
        }),
      ),
    );
    return context.json(result);
  });

  app.get(routes.download.path, async (context) => {
    const requested = context.req.query('path');
    const xlsx = await run(
      context.req.raw.signal,
      operate(requested, true, (workbook) => attempt(() => workbook.book.call('save')).pipe(Effect.map(Base64.encode))),
    );
    // `artifact:` is Author's path spelling, not part of the file name.
    const file = requested!.startsWith(ARTIFACT_PREFIX) ? requested!.slice(ARTIFACT_PREFIX.length) : requested!;
    const name = `${path.basename(file, path.extname(file))} (edited).xlsx`;
    return context.json({ name, xlsx } satisfies SpreadsheetDownload);
  });

  return {
    app,
    /** Runs an in-process assistant request so committed saves attribute to the assistant rather than unknown HTTP. */
    fetchAsAssistant: (request: Request) => {
      internalCallers.set(request, undefined);
      return app.fetch(request);
    },
    close: Effect.gen(function* () {
      closed = true;
      yield* Scope.close(opens, Exit.void);
      if (active.size) yield* Deferred.await(drained);
      workbooks.clear();
      yield* Effect.promise(() => engine.close());
    }),
  };
}
