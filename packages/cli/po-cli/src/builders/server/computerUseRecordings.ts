import { BACKGROUND_CONTEXT, getOrThrow } from '@agimon-ai/po-core/platform';

import { cliHost, path } from '../../bin/hostBootstrap';

/** Matches maximumRecordingBytes in the Mac helper and COMPUTER_USE_RECORDING_MAX_BYTES in the computer use package. */
const MAX_RECORDING_BYTES = 1024 * 1024 * 1024;
const MAX_STORE_BYTES = 2 * MAX_RECORDING_BYTES;
const MAX_RECORDINGS = 8;
const RETENTION_MS = 24 * 60 * 60 * 1000;
const CHUNK_BYTES = 1024 * 1024;
const MAX_TRACE_BYTES = 4 * 1024 * 1024;
const MAX_TRACE_LINES = 20_000;
const MAX_TRACE_LINE_BYTES = 64 * 1024;
const MAX_WINDOW_BYTES = 8 * 1024 * 1024;
const MAX_WINDOWS = 32;
const MAX_WINDOW_SIDE = 16_384;
const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
// Raw element reference tables and page markup never leave the host, so a record carrying either is refused.
const FORBIDDEN_KEY = /^(ref_?maps?|refs|element_?refs?|html|outer_?html|inner_?html|dom|markup)$/iu;
const MARKUP = /<\s*\/?\s*[a-z!?][^>]*>/iu;
const SAFE_ID = /^[a-zA-Z0-9-]{1,128}$/u;

type Recording = {
  sessionId: string;
  grantId: string;
  artifactId: string;
  sizeBytes: number;
  completedAt: string;
  file: string;
  contentType: string;
  /** Trace extras belong to one recording and are pruned with it. */
  parent?: string;
};

export interface ComputerUseImportOptions {
  readonly liveRetention?: 'ephemeral' | 'record';
  /** Set only from the grant's recorded consent. Without it trace extras are discarded, never imported. */
  readonly trace?: boolean;
}

interface TraceReceipt {
  trace?: { kind?: unknown; path?: unknown; contentType?: unknown };
  windows?: unknown;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function scanTraceValue(value: unknown, depth: number): void {
  if (depth > 8) throw new Error('Trace record is too deep.');
  if (typeof value === 'string') {
    if (MARKUP.test(value)) throw new Error('Trace record carries markup.');
  } else if (Array.isArray(value)) {
    for (const entry of value) scanTraceValue(entry, depth + 1);
  } else if (value !== null && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      if (FORBIDDEN_KEY.test(key) || MARKUP.test(key)) throw new Error('Trace record carries a raw reference table.');
      scanTraceValue(entry, depth + 1);
    }
  }
}

/** Accepts only redacted JSON object lines, so the file is safe to show and to hand to a model. */
export function validateTraceJsonl(bytes: Uint8Array): void {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  let lines = 0;
  for (const line of text.split('\n')) {
    if (line.length === 0) continue;
    if (++lines > MAX_TRACE_LINES || new TextEncoder().encode(line).byteLength > MAX_TRACE_LINE_BYTES)
      throw new Error('Trace exceeds the permitted shape.');
    const record: unknown = JSON.parse(line);
    if (record === null || typeof record !== 'object' || Array.isArray(record))
      throw new Error('Trace line is not an object.');
    scanTraceValue(record, 0);
  }
}

/** The PNG must be a real image whose header matches the window size the native side reported. */
export function validateWindowPng(bytes: Uint8Array, width: number, height: number): void {
  if (bytes.byteLength < 33) throw new Error('Window image does not match its window.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    !PNG_SIGNATURE.every((byte, index) => bytes[index] === byte) ||
    view.getUint32(8, false) !== 13 ||
    bytes[12] !== 0x49 ||
    bytes[13] !== 0x48 ||
    bytes[14] !== 0x44 ||
    bytes[15] !== 0x52 ||
    view.getUint32(16, false) !== width ||
    view.getUint32(20, false) !== height
  )
    throw new Error('Window image does not match its window.');
}

/** Imports only grant-bound native IPC receipts, never browser-provided paths. */
export class ComputerUseRecordingStore {
  private readonly recordings = new Map<string, Recording>();
  private readonly imports = new Map<string, Promise<unknown>>();
  private readonly files = cliHost.files();
  private closed = false;
  constructor(
    private readonly directory: string,
    private readonly stagingRoot = path.join(
      (() => {
        if (!cliHost.runtime.temporaryDirectory) throw new Error('A host temporary directory is required.');
        return cliHost.runtime.temporaryDirectory;
      })(),
      'po-computer-use',
    ),
  ) {}

  private async prune(): Promise<void> {
    const mains = () => [...this.recordings.values()].filter((item) => item.parent === undefined);
    let bytes = [...this.recordings.values()].reduce((total, item) => total + item.sizeBytes, 0);
    for (const item of mains()) {
      if (
        Date.now() - Date.parse(item.completedAt) < RETENTION_MS &&
        mains().length <= MAX_RECORDINGS &&
        bytes <= MAX_STORE_BYTES
      )
        break;
      this.imports.delete(`${item.sessionId}\0${item.grantId}`);
      for (const [id, entry] of this.recordings) {
        if (id !== item.artifactId && entry.parent !== item.artifactId) continue;
        this.recordings.delete(id);
        bytes -= entry.sizeBytes;
        getOrThrow(await this.files.remove(entry.file, { force: true }, BACKGROUND_CONTEXT));
      }
    }
  }

  async importStop(
    sessionId: string,
    grantId: string,
    value: unknown,
    options: ComputerUseImportOptions = {},
  ): Promise<unknown> {
    if (this.closed) throw new Error('Recording storage is closed.');
    const key = `${sessionId}\0${grantId}`;
    const previous = this.imports.get(key);
    if (previous) return previous;
    // The import itself owns this generation, even if both IDs are reused after forgetSession.
    const alive = (): boolean => !this.closed && this.imports.get(key) === pending;
    const pending: Promise<unknown> = this.importReceipt(sessionId, grantId, value, options, alive);
    this.imports.set(key, pending);
    try {
      const result = await pending;
      if (alive() && !(result as { artifact?: unknown } | undefined)?.artifact) this.imports.delete(key);
      return result;
    } catch {
      if (alive()) this.imports.delete(key);
      throw new Error('Native recording import failed.');
    }
  }

  private async importReceipt(
    sessionId: string,
    grantId: string,
    value: unknown,
    options: ComputerUseImportOptions,
    alive: () => boolean,
  ): Promise<unknown> {
    const receipt = value as
      | ({
          stopped?: unknown;
          artifact?: {
            kind?: unknown;
            path?: unknown;
            contentType?: unknown;
            audioScope?: unknown;
          };
        } & TraceReceipt)
      | null;
    if (options.liveRetention === 'ephemeral') {
      if (receipt?.stopped !== true || Object.keys(receipt).length !== 1)
        throw new Error('Invalid ephemeral stop receipt.');
      return { stopped: true };
    }
    if (options.liveRetention === 'record' && (receipt?.stopped !== true || !receipt.artifact))
      throw new Error('Missing Live recording.');
    if (receipt?.stopped !== true || receipt.artifact === undefined) return { stopped: receipt?.stopped === true };
    const artifact = receipt.artifact;
    if (
      !SAFE_ID.test(grantId) ||
      artifact.kind !== 'screen_recording' ||
      artifact.contentType !== 'video/mp4' ||
      (options.liveRetention === 'record'
        ? artifact.audioScope !== 'none'
        : artifact.audioScope !== 'target_application' && artifact.audioScope !== 'target_application_and_microphone')
    )
      throw new Error('Invalid native recording receipt.');
    const grantDirectory = path.join(this.stagingRoot, grantId);
    const source = path.join(grantDirectory, 'recording.mp4');
    if (artifact.path !== source) throw new Error('Invalid native recording location.');
    for (const directory of [this.stagingRoot, grantDirectory]) {
      const stat = await cliHost.hostControlFiles.lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0)
        throw new Error('Recording staging is not private.');
    }
    const artifactId = crypto.randomUUID();
    const destination = path.join(this.directory, `${artifactId}.mp4`);
    const created: string[] = [];
    const ids: string[] = [];
    try {
      await cliHost.hostControlFiles.mkdir(this.directory, { recursive: true, mode: 0o700 });
      const root = await cliHost.hostControlFiles.lstat(this.directory);
      if (!root.isDirectory() || root.isSymbolicLink() || (root.mode & 0o077) !== 0)
        throw new Error('Recording storage is not private.');
      const store = async (
        from: string,
        id: string,
        extension: string,
        contentType: string,
        maxBytes: number,
        parent?: string,
        validate?: (bytes: Uint8Array) => void,
      ): Promise<Recording> => {
        const file = path.join(this.directory, `${id}.${extension}`);
        created.push(file);
        const sizeBytes = await this.copyPrivate(from, file, maxBytes, validate);
        if (!alive()) throw new Error('Recording storage is closed.');
        const item: Recording = {
          sessionId,
          grantId,
          artifactId: id,
          sizeBytes,
          completedAt: new Date().toISOString(),
          file,
          contentType,
          ...(parent === undefined ? {} : { parent }),
        };
        this.recordings.set(id, item);
        ids.push(id);
        return item;
      };
      created.push(destination);
      const item = await store(source, artifactId, 'mp4', 'video/mp4', MAX_RECORDING_BYTES);
      const extras: { trace?: unknown; windows?: unknown } = {};
      if (options.trace === true) {
        if (receipt.trace !== undefined) {
          const trace = receipt.trace;
          if (
            trace.kind !== 'trace_jsonl' ||
            trace.contentType !== 'application/x-ndjson' ||
            trace.path !== path.join(grantDirectory, 'trace.jsonl')
          )
            throw new Error('Invalid native trace receipt.');
          const saved = await store(
            trace.path,
            crypto.randomUUID(),
            'jsonl',
            'application/x-ndjson',
            MAX_TRACE_BYTES,
            artifactId,
            validateTraceJsonl,
          );
          extras.trace = {
            artifactId: saved.artifactId,
            sizeBytes: saved.sizeBytes,
          };
        }
        if (receipt.windows !== undefined) {
          if (!Array.isArray(receipt.windows) || receipt.windows.length > MAX_WINDOWS)
            throw new Error('Invalid native window receipt.');
          const seen = new Set<number>();
          const windows: unknown[] = [];
          for (const entry of receipt.windows as Record<string, unknown>[]) {
            const { sequence, width, height } = entry ?? {};
            if (
              entry === null ||
              typeof entry !== 'object' ||
              entry.kind !== 'window_png' ||
              entry.contentType !== 'image/png' ||
              !Number.isSafeInteger(sequence) ||
              (sequence as number) < 0 ||
              seen.has(sequence as number) ||
              !Number.isSafeInteger(width) ||
              !Number.isSafeInteger(height) ||
              (width as number) < 1 ||
              (height as number) < 1 ||
              (width as number) > MAX_WINDOW_SIDE ||
              (height as number) > MAX_WINDOW_SIDE ||
              entry.path !== path.join(grantDirectory, `window-${sequence as number}.png`)
            )
              throw new Error('Invalid native window receipt.');
            seen.add(sequence as number);
            const saved = await store(
              entry.path as string,
              crypto.randomUUID(),
              'png',
              'image/png',
              MAX_WINDOW_BYTES,
              artifactId,
              (bytes) => validateWindowPng(bytes, width as number, height as number),
            );
            windows.push({
              artifactId: saved.artifactId,
              sizeBytes: saved.sizeBytes,
              sequence,
            });
          }
          extras.windows = windows;
        }
      }
      await this.prune();
      if (!alive()) throw new Error('Recording storage is closed.');
      // The staging folder held every native file; none of it outlives the import.
      getOrThrow(await this.files.remove(grantDirectory, { recursive: true, force: true }, BACKGROUND_CONTEXT));
      if (!alive()) throw new Error('Recording storage is closed.');
      return {
        stopped: true,
        artifact: {
          artifactId,
          status: 'ready',
          sizeBytes: item.sizeBytes,
          completedAt: item.completedAt,
          ...extras,
        },
      };
    } catch {
      for (const id of ids) this.recordings.delete(id);
      await Promise.all(
        created.map((file) => this.files.remove(file, { force: true }, BACKGROUND_CONTEXT).then(getOrThrow)),
      );
      throw new Error('Native recording import failed.');
    }
  }

  /** Copies one private staged file in bounded chunks, optionally validating it before it becomes visible. */
  private async copyPrivate(
    source: string,
    destination: string,
    maxBytes: number,
    validate?: (bytes: Uint8Array) => void,
  ): Promise<number> {
    const input = getOrThrow(await this.files.openBinaryReader(source, { noFollow: true }, BACKGROUND_CONTEXT));
    const temporary = `${destination}.tmp`;
    let output: Awaited<ReturnType<typeof cliHost.hostControlFiles.open>> | undefined;
    let created = false;
    let renamed = false;
    try {
      const stat = getOrThrow(await input.info(BACKGROUND_CONTEXT));
      if (stat.kind !== 'file' || stat.size < 1 || stat.size > maxBytes)
        throw new Error('Recording exceeds the permitted size.');
      output = await cliHost.hostControlFiles.open(temporary, 'wx', 0o600);
      created = true;
      const kept: Uint8Array[] = [];
      let copied = 0;
      while (true) {
        const chunk = getOrThrow(await input.read(copied, CHUNK_BYTES, BACKGROUND_CONTEXT));
        if (chunk.byteLength === 0) break;
        const nextCopied = copied + chunk.byteLength;
        if (nextCopied > maxBytes || nextCopied > stat.size) throw new Error('Recording changed during import.');
        let written = 0;
        while (written < chunk.byteLength) {
          const result = await output.write(chunk, written, chunk.byteLength - written, copied + written);
          if (result.bytesWritten <= 0) throw new Error('Recording write made no progress.');
          written += result.bytesWritten;
        }
        copied = nextCopied;
        if (validate) kept.push(chunk.slice());
      }
      if (copied !== stat.size) throw new Error('Recording changed during import.');
      validate?.(concatBytes(kept));
      await output.sync();
      const handle = output;
      output = undefined;
      await handle.close();
      await cliHost.hostControlFiles.rename(temporary, destination);
      renamed = true;
      return copied;
    } finally {
      try {
        await output?.close();
      } finally {
        try {
          await input.close(BACKGROUND_CONTEXT);
        } finally {
          if (created && !renamed) {
            getOrThrow(await this.files.remove(temporary, { force: true }, BACKGROUND_CONTEXT));
          }
        }
      }
    }
  }

  async forgetSession(sessionId: string): Promise<void> {
    const files: string[] = [];
    for (const [id, item] of this.recordings) {
      if (item.sessionId !== sessionId) continue;
      this.recordings.delete(id);
      files.push(item.file);
    }
    for (const key of this.imports.keys()) if (key.startsWith(`${sessionId}\0`)) this.imports.delete(key);
    await Promise.all(
      files.map((file) => this.files.remove(file, { force: true }, BACKGROUND_CONTEXT).then(getOrThrow)),
    );
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled(this.imports.values());
    this.imports.clear();
    this.recordings.clear();
    getOrThrow(await this.files.remove(this.directory, { recursive: true, force: true }, BACKGROUND_CONTEXT));
  }

  async read(sessionId: string, artifactId: string, range: string | undefined): Promise<Response> {
    if (this.closed) return new Response(null, { status: 404 });
    await this.prune();
    const item = this.recordings.get(artifactId);
    if (!item || item.sessionId !== sessionId) return new Response(null, { status: 404 });
    const match = /^bytes=(\d+)-(\d+)$/u.exec(range ?? '');
    const start = Number(match?.[1]);
    const requestedEnd = Number(match?.[2]);
    if (
      !match ||
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(requestedEnd) ||
      start < 0 ||
      start >= item.sizeBytes ||
      requestedEnd < start ||
      requestedEnd - start >= CHUNK_BYTES
    )
      return new Response(null, { status: 416 });
    const end = Math.min(requestedEnd, item.sizeBytes - 1);
    const opened = await this.files.openBinaryReader(item.file, { noFollow: true }, BACKGROUND_CONTEXT);
    if (!opened.ok) return new Response(null, { status: 410 });
    const input = opened.value;
    try {
      const read = await input.read(start, end - start + 1, BACKGROUND_CONTEXT);
      if (!read.ok || read.value.byteLength !== end - start + 1) return new Response(null, { status: 410 });
      const bytes = new Uint8Array(read.value);
      return new Response(bytes, {
        status: 206,
        headers: {
          'content-type': item.contentType,
          'content-range': `bytes ${start}-${end}/${item.sizeBytes}`,
          'accept-ranges': 'bytes',
          'cache-control': 'no-store',
          'content-length': String(bytes.length),
        },
      });
    } finally {
      await input.close(BACKGROUND_CONTEXT);
    }
  }
}
