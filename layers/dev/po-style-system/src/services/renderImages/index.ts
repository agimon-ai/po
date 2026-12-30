import {
  BACKGROUND_CONTEXT,
  createSerialRunner,
  getOrThrow,
  withAbortSignal,
  writeFileAtomic,
} from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { MAX_STYLE_SYSTEM_VIEWPORT_DIMENSION } from '@agimon-ai/po-style-system-tooling';
import { Effect, Exit, Schema, type Context } from 'effect';

import { MAX_RENDER_IMAGE_BYTES, RENDER_IMAGE_CHUNK_BYTES } from '../../constants/renderImages';
import { RenderImageError } from '../../dataTypes/RenderImageError';
import type { RenderImageChunkRequest } from '../../types/renderImages';
import type { RenderImage, RenderImageMetadata, RenderImagesPage, RenderImageSource } from '../../types/renderImages';
import type { RenderProvenance } from '../../types/renderProvenance';
import type { RenderImagesOptions, SavedRender } from './type';

const MAX_IMAGE_BYTES = MAX_RENDER_IMAGE_BYTES;
const MAX_METADATA_BYTES = 8192;
const MAX_ENTRIES = 10000;
const ID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

const encodeImage = Schema.encodeSync(Schema.Uint8ArrayFromBase64);
const decodeBase64 = Schema.decodeOption(Schema.Uint8ArrayFromBase64);
async function imageDigest(data: Uint8Array) {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(data));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
function decodeImage(value: string): Uint8Array {
  const decoded = decodeBase64(value);
  if (decoded._tag === 'None' || encodeImage(decoded.value) !== value)
    throw new RenderImageError({ message: 'Invalid screenshot encoding.', status: 400 });
  return decoded.value;
}

const slug = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 40)
    .replace(/-+$/u, '');

/** Readable artifact filename; the id prefix keeps captures of the same story distinct. */
export function renderArtifactName(source: RenderImageSource, id: string): string {
  const parts = [slug(source.componentName), slug(source.storyName ?? ''), source.darkMode ? 'dark' : ''].filter(
    Boolean,
  );
  return `${[...(parts.length ? parts : ['render']), id.slice(0, 8)].join('-')}.png`;
}

function dimensions(bytes: Uint8Array): { width: number; height: number } {
  if (
    bytes.length < 24 ||
    bytes.length > MAX_IMAGE_BYTES ||
    PNG_SIGNATURE.some((byte, i) => bytes[i] !== byte) ||
    new TextDecoder().decode(bytes.subarray(12, 16)) !== 'IHDR'
  ) {
    throw new RenderImageError({ message: 'The rendered image is not a supported PNG.', status: 400 });
  }
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = header.getUint32(16);
  const height = header.getUint32(20);
  if (
    width < 1 ||
    height < 1 ||
    width > MAX_STYLE_SYSTEM_VIEWPORT_DIMENSION ||
    height > MAX_STYLE_SYSTEM_VIEWPORT_DIMENSION
  ) {
    throw new RenderImageError({
      message: `Rendered image dimensions must be between 1 and ${MAX_STYLE_SYSTEM_VIEWPORT_DIMENSION}.`,
      status: 400,
    });
  }
  return { width, height };
}

function missingCapture(error: unknown): never {
  if (error instanceof Error && 'code' in error && error.code === 'not_found')
    throw new RenderImageError({ message: 'Screenshot not found.', status: 404 });
  throw error;
}

function sourceIsValid(value: RenderImageSource): boolean {
  return (
    typeof value.componentName === 'string' &&
    value.componentName.length > 0 &&
    value.componentName.length <= 512 &&
    typeof value.appPath === 'string' &&
    value.appPath.length > 0 &&
    value.appPath.length <= 4096 &&
    (value.storyName === undefined || (typeof value.storyName === 'string' && value.storyName.length <= 256)) &&
    (value.darkMode === undefined || typeof value.darkMode === 'boolean')
  );
}

function metadata(value: unknown, id: string): RenderImageMetadata {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new RenderImageError({ message: 'Invalid screenshot metadata.', status: 400 });
  const item = value as RenderImageMetadata;
  if (
    item.id !== id ||
    !sourceIsValid(item) ||
    typeof item.label !== 'string' ||
    item.label.length > 1024 ||
    typeof item.createdAt !== 'string' ||
    !Number.isFinite(Date.parse(item.createdAt)) ||
    !Number.isInteger(item.byteLength) ||
    item.byteLength < 24 ||
    item.byteLength > MAX_IMAGE_BYTES ||
    !Number.isInteger(item.width) ||
    item.width < 1 ||
    item.width > MAX_STYLE_SYSTEM_VIEWPORT_DIMENSION ||
    !Number.isInteger(item.height) ||
    item.height < 1 ||
    item.height > MAX_STYLE_SYSTEM_VIEWPORT_DIMENSION
  ) {
    throw new RenderImageError({ message: 'Invalid screenshot metadata.', status: 400 });
  }
  return {
    id,
    label: item.label,
    createdAt: item.createdAt,
    byteLength: item.byteLength,
    width: item.width,
    height: item.height,
    componentName: item.componentName,
    appPath: item.appPath,
    ...(item.storyName === undefined ? {} : { storyName: item.storyName }),
    ...(item.darkMode === undefined ? {} : { darkMode: item.darkMode }),
  };
}

/** Saved render bytes, independent of renderer scratch files and current story source. */
export class RenderImagesStore {
  private readonly promotions = createSerialRunner();
  constructor(
    private readonly options: RenderImagesOptions,
    private readonly invocation?: Context.Service.Shape<typeof PoInvocation>,
  ) {
    if (!/^[A-Za-z0-9_-]+$/u.test(options.sessionId))
      throw new RenderImageError({ message: 'Invalid screenshot session.', status: 400 });
    if (options.temporaryDirectory !== undefined && !options.path.isAbsolute(options.temporaryDirectory)) {
      throw new RenderImageError({
        message: 'Screenshot output requires an admitted absolute directory.',
        status: 400,
      });
    }
  }

  private async directory(signal: AbortSignal, create = false): Promise<string | undefined> {
    signal.throwIfAborted();
    const { fs, path, temporaryDirectory } = this.options;
    if (temporaryDirectory === undefined) return undefined;
    const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
    const baseInfo = await fs.fileInfo(temporaryDirectory, context);
    if (!baseInfo.ok && baseInfo.error.code === 'not_found') return undefined;
    if (getOrThrow(baseInfo).kind !== 'directory')
      throw new RenderImageError({ message: 'Unsafe screenshot output directory.', status: 400 });
    const base = getOrThrow(await fs.canonicalPath(temporaryDirectory, context));
    const directory = path.join(base, 'style-system-renders');
    if (create) getOrThrow(await fs.createDir(directory, { recursive: true }, context));
    const info = await fs.fileInfo(directory, context);
    if (!info.ok && info.error.code === 'not_found') return undefined;
    if (getOrThrow(info).kind !== 'directory' || getOrThrow(await fs.canonicalPath(directory, context)) !== directory) {
      throw new RenderImageError({ message: 'Unsafe screenshot directory.', status: 400 });
    }
    return directory;
  }

  private async open(directory: string, name: string, limit: number, signal: AbortSignal) {
    const { fs, path } = this.options;
    const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
    const location = path.join(directory, name);
    const info = getOrThrow(await fs.fileInfo(location, context));
    if (info.kind !== 'file' || getOrThrow(await fs.canonicalPath(location, context)) !== location) {
      throw new RenderImageError({ message: 'Unsafe screenshot file.', status: 400 });
    }
    const reader = getOrThrow(await fs.openBinaryReader(location, { noFollow: true }, context));
    const read = async () => {
      const before = getOrThrow(await reader.info(context));
      if (before.size > limit)
        throw new RenderImageError({ message: 'Screenshot file exceeds its size limit.', status: 413 });
      const data = getOrThrow(await reader.read(0, before.size + 1, context));
      const after = getOrThrow(await reader.info(context));
      if (
        data.length !== before.size ||
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        getOrThrow(await fs.canonicalPath(location, context)) !== location
      ) {
        throw new RenderImageError({ message: 'Screenshot changed while being read.', status: 400 });
      }
      signal.throwIfAborted();
      return data;
    };
    return { read, close: () => reader.close(BACKGROUND_CONTEXT) };
  }

  private async bytes(directory: string, name: string, limit: number, signal: AbortSignal) {
    const file = await this.open(directory, name, limit, signal);
    try {
      return await file.read();
    } finally {
      await file.close();
    }
  }

  async save(
    source: RenderImageSource,
    images: readonly { data: string; mimeType: string }[],
    signal: AbortSignal,
    staged = false,
  ): Promise<RenderImageMetadata[]> {
    if (!sourceIsValid(source) || images.length > 24)
      throw new RenderImageError({ message: 'Invalid screenshot source.', status: 400 });
    const directory = await this.directory(signal, true);
    if (!directory)
      throw new RenderImageError({ message: 'Activity screenshots require session output storage.', status: 503 });
    const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
    const result: RenderImageMetadata[] = [];
    for (const image of images) {
      signal.throwIfAborted();
      if (
        image.mimeType !== 'image/png' ||
        typeof image.data !== 'string' ||
        image.data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4
      ) {
        throw new RenderImageError({ message: 'The rendered image exceeds its limit or is not a PNG.', status: 413 });
      }
      const data = decodeImage(image.data);
      const id = crypto.randomUUID();
      const item = metadata(
        {
          ...source,
          id,
          label: `${source.componentName}${source.storyName ? ` / ${source.storyName}` : ''}`,
          createdAt: new Date().toISOString(),
          byteLength: data.length,
          ...dimensions(data),
        },
        id,
      );
      const { path } = this.options;
      const imagePath = path.join(directory, `${item.id}.png`);
      try {
        await writeFileAtomic(this.options.fs, imagePath, data, context, path);
        signal.throwIfAborted();
        await writeFileAtomic(
          this.options.fs,
          path.join(directory, (staged ? '.' : '') + item.id + '.json'),
          JSON.stringify(item),
          context,
          path,
        );
        signal.throwIfAborted();
        result.push(item);
      } catch (error) {
        await this.options.fs.remove(imagePath, { force: true }, BACKGROUND_CONTEXT);
        await this.options.fs.remove(
          path.join(directory, (staged ? '.' : '') + item.id + '.json'),
          { force: true },
          BACKGROUND_CONTEXT,
        );
        throw error;
      }
    }
    return result;
  }

  /** Copy only a validated, owning-session capture to durable artifact storage. */
  promote(id: string, signal: AbortSignal) {
    return this.promotions(() => this.promoteCapture(id, signal));
  }

  async readFrame(location: string, signal: AbortSignal) {
    const { path } = this.options;
    const match = /^(?:artifact:)?style-system-renders\/([a-z0-9-]+\.png)$/u.exec(location);
    const root = await this.options.artifactRoot?.();
    if (!root || !match || !path.isAbsolute(root))
      throw new RenderImageError({ message: 'Invalid frame path.', status: 400 });
    const dir = path.join(root, 'style-system-renders');
    const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
    if (getOrThrow(await this.options.fs.canonicalPath(dir, context)) !== dir)
      throw new RenderImageError({ message: 'Unsafe frame path.', status: 400 });
    const data = await this.bytes(dir, match[1]!, MAX_IMAGE_BYTES, signal);
    dimensions(data);
    return data;
  }
  /** Only the parent metadata is visible to Activity. Publish after every child has durable bytes. */
  async saveEvidence(
    source: RenderImageSource,
    images: readonly { data: string; mimeType: string }[],
    provenance: RenderProvenance,
    signal: AbortSignal,
  ) {
    if (!images.length || images.length !== provenance.frameManifest.length || images.length > 8)
      throw new RenderImageError({ message: 'Invalid Story manifest.', status: 400 });
    const items = await this.save(source, images, signal, true);
    const parent = items[0]!;
    const dir = (await this.directory(signal))!;
    const copies = await this.promotions(async () => {
      const paths: string[] = [];
      for (const item of items) paths.push((await this.promoteCapture(item.id, signal, true)).path);
      return paths;
    }).catch(() => undefined);
    signal.throwIfAborted();
    const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
    getOrThrow(
      await this.options.fs.renameFile(
        this.options.path.join(dir, '.' + parent.id + '.json'),
        this.options.path.join(dir, parent.id + '.json'),
        context,
      ),
    );
    const evidenceState = copies ? ('durable' as const) : ('ephemeral-only' as const);
    return {
      artifact: { ...parent, path: copies?.[0], evidenceState },
      provenance: copies
        ? { ...provenance, frameManifest: provenance.frameManifest.map((frame, i) => ({ ...frame, path: copies[i]! })) }
        : undefined,
    };
  }
  // Retain foreign IDs so shared temp storage cannot bypass the checkout boundary.
  private async ledger(signal: AbortSignal) {
    signal.throwIfAborted();
    const rows = new Map<string, SavedRender | null>();
    const session = this.options.reviewSession?.();
    if (!session) return rows;
    if (session.sessionId !== this.options.sessionId || session.root !== this.options.checkoutRoot)
      throw new RenderImageError({ message: 'Screenshot not found.', status: 404 });
    for (const row of await session.state.list()) {
      const id = row.artifactId;
      if (!ID_PATTERN.test(id)) continue;
      if (row.provenance.checkoutRoot !== session.root) rows.set(id, null);
      else if (!rows.has(id)) rows.set(id, row);
    }
    signal.throwIfAborted();
    return rows;
  }

  private async durable(row: SavedRender, signal: AbortSignal) {
    const { artifactId: id, provenance: p } = row;
    const frame = p.frameManifest[0];
    if (!frame?.path.startsWith('artifact:'))
      throw new RenderImageError({ message: 'Screenshot not found.', status: 404 });
    const data = await this.readFrame(frame.path, signal).catch(missingCapture);
    if ((await imageDigest(data)) !== frame.sha256)
      throw new RenderImageError({ message: 'Screenshot does not match its manifest.', status: 400 });
    signal.throwIfAborted();
    const item = metadata(
      {
        id,
        componentName: p.componentTitle,
        storyName: p.storyExport,
        appPath: p.renderHostPath,
        darkMode: p.resolvedColorScheme === 'dark',
        label: p.componentTitle + ' / ' + p.storyExport,
        createdAt: new Date(row.capturedAt).toISOString(),
        byteLength: data.length,
        ...dimensions(data),
      },
      id,
    );
    item.evidenceState = 'durable';
    return { item, data, path: frame.path };
  }

  private async promoteCapture(id: string, signal: AbortSignal, staged = false) {
    if (!ID_PATTERN.test(id)) throw new RenderImageError({ message: 'Invalid screenshot identity.', status: 400 });
    const row = staged ? undefined : (await this.ledger(signal)).get(id);
    if (row === null) throw new RenderImageError({ message: 'Screenshot not found.', status: 404 });
    if (row) return { sessionId: this.options.sessionId, path: (await this.durable(row, signal)).path };
    const image = await this.liveCapture(id, signal, staged).catch(missingCapture);
    const root = await this.options.artifactRoot?.();
    signal.throwIfAborted();
    const { fs, path } = this.options;
    if (!root || !path.isAbsolute(root))
      throw new RenderImageError({ message: 'Session artifacts are unavailable.', status: 503 });
    const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
    const base = getOrThrow(await fs.canonicalPath(root, context));
    if (base !== path.resolve(root) || getOrThrow(await fs.fileInfo(root, context)).kind !== 'directory')
      throw new RenderImageError({ message: 'Unsafe artifact root.', status: 400 });
    const directory = path.join(base, 'style-system-renders');
    const assertDirectory = async () => {
      signal.throwIfAborted();
      const info = getOrThrow(await fs.fileInfo(directory, context));
      if (info.kind !== 'directory' || getOrThrow(await fs.canonicalPath(directory, context)) !== directory)
        throw new RenderImageError({ message: 'Unsafe artifact screenshot directory.', status: 400 });
      signal.throwIfAborted();
    };
    const existing = await fs.fileInfo(directory, context);
    signal.throwIfAborted();
    if (!existing.ok && existing.error.code === 'not_found')
      getOrThrow(await fs.createDir(directory, { recursive: false }, context));
    else getOrThrow(existing);
    await assertDirectory();
    const name = renderArtifactName(image.item, id);
    const destination = path.join(directory, name);
    const data = image.data;
    const current = await fs.fileInfo(destination, context);
    if (current.ok) {
      const saved = await this.bytes(directory, name, MAX_IMAGE_BYTES, signal);
      if (saved.length !== data.length || saved.some((byte, index) => byte !== data[index]))
        throw new RenderImageError({ message: 'Artifact screenshot does not match capture.', status: 400 });
    } else {
      if (current.error.code !== 'not_found') getOrThrow(current);
      // Dot-prefixed so the artifact listing never shows a copy in flight.
      const temporary = path.join(directory, `.${id}.${crypto.randomUUID()}.tmp`);
      try {
        await assertDirectory();
        getOrThrow(await fs.writeFile(temporary, data, context));
        await assertDirectory();
        // The public FS has no no-replace rename. Per-mount serialization and canonical
        // checks protect untrusted HTTP inputs, not concurrent trusted host writers.
        // Upgrade to a no-replace FS capability if that threat boundary changes.
        getOrThrow(await fs.renameFile(temporary, destination, context));
      } finally {
        getOrThrow(await fs.remove(temporary, { force: true }, BACKGROUND_CONTEXT));
      }
    }
    signal.throwIfAborted();
    return { sessionId: this.options.sessionId, path: `artifact:style-system-renders/${name}` };
  }

  async list(limit = 6, cursor = '0', signal: AbortSignal): Promise<RenderImagesPage> {
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 24 ||
      !/^(?:0|[1-9][0-9]{0,4})$/u.test(cursor) ||
      Number(cursor) > MAX_ENTRIES
    ) {
      throw new RenderImageError({ message: 'Invalid screenshot page.', status: 400 });
    }
    const page: RenderImagesPage = { sessionId: this.options.sessionId, items: [], nextCursor: null };
    const ledger = await this.ledger(signal);
    const items: (RenderImageMetadata | { id: string; createdAt: string; row: SavedRender })[] = (
      await this.liveItems(signal)
    ).filter((item) => !ledger.has(item.id));
    for (const [id, row] of ledger) {
      if (row && Number.isFinite(new Date(row.capturedAt).getTime()))
        items.push({ id, createdAt: new Date(row.capturedAt).toISOString(), row });
    }
    if (items.length > MAX_ENTRIES)
      throw new RenderImageError({ message: 'Screenshot history exceeds its listing limit.', status: 413 });
    items.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
    // Verify durable bytes only for the requested page.
    let offset = Number(cursor);
    const end = Math.min(items.length, offset + limit);
    while (offset < end) {
      const entry = items[offset++]!;
      try {
        page.items.push('row' in entry ? (await this.durable(entry.row, signal)).item : entry);
      } catch {
        signal.throwIfAborted();
      }
    }
    page.nextCursor = offset < items.length ? String(offset) : null;
    return page;
  }

  private async liveItems(signal: AbortSignal): Promise<RenderImageMetadata[]> {
    const directory = await this.directory(signal);
    if (!directory) return [];
    const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
    const reader = getOrThrow(await this.options.fs.openDirReader(directory, context));
    const items: RenderImageMetadata[] = [];
    let count = 0;
    try {
      let done = false;
      while (!done) {
        const batch = getOrThrow(await reader.next(128, context));
        done = batch.done;
        const candidates: string[] = [];
        for (const entry of batch.entries) {
          if (++count > MAX_ENTRIES)
            throw new RenderImageError({ message: 'Screenshot history exceeds its listing limit.', status: 413 });
          const id = entry.name.endsWith('.json') ? entry.name.slice(0, -5) : '';
          if (entry.kind !== 'file' || !ID_PATTERN.test(id)) continue;
          candidates.push(id);
        }
        const validate = async (id: string, bytes: Uint8Array) => {
          const item = metadata(JSON.parse(new TextDecoder().decode(bytes)), id);
          const image = await this.options.fs.fileInfo(this.options.path.join(directory, `${id}.png`), context);
          return image.ok && image.value.kind === 'file' && image.value.size === item.byteLength ? item : undefined;
        };
        // Skip incomplete captures, but never turn cancellation into a partial page.
        // Single-batch histories cost less without scheduling fibers.
        if (this.invocation && !(done && count === batch.entries.length)) {
          const program = Effect.forEach(
            candidates,
            (id) =>
              Effect.acquireUseRelease(
                Effect.tryPromise({
                  try: () => this.open(directory, `${id}.json`, MAX_METADATA_BYTES, signal),
                  catch: (cause) =>
                    new RenderImageError({
                      message: cause instanceof Error ? cause.message : String(cause),
                      status: 503,
                    }),
                }),
                (file) =>
                  Effect.uninterruptible(
                    Effect.tryPromise({
                      try: async () => validate(id, await file.read()),
                      catch: (cause) =>
                        new RenderImageError({
                          message: cause instanceof Error ? cause.message : String(cause),
                          status: 503,
                        }),
                    }),
                  ),
                (file) => Effect.promise(file.close),
              ).pipe(Effect.orElseSucceed(() => undefined)),
            { concurrency: 4 },
          );
          const exit = await this.invocation.runExit(program, { signal });
          signal.throwIfAborted();
          if (Exit.isFailure(exit))
            throw new RenderImageError({ message: 'Unable to validate screenshots.', status: 503 });
          for (const item of exit.value) if (item) items.push(item);
        } else {
          for (const id of candidates) {
            try {
              const item = await validate(id, await this.bytes(directory, id + '.json', MAX_METADATA_BYTES, signal));
              if (item) items.push(item);
            } catch {
              signal.throwIfAborted();
            }
          }
        }
        signal.throwIfAborted();
      }
    } finally {
      await reader.close(BACKGROUND_CONTEXT);
    }
    return items;
  }

  private async liveCapture(id: string, signal: AbortSignal, staged: boolean) {
    const directory = await this.directory(signal);
    if (!directory) throw new RenderImageError({ message: 'Screenshot not found.', status: 404 });
    const item = metadata(
      JSON.parse(
        new TextDecoder().decode(
          await this.bytes(directory, (staged ? '.' : '') + id + '.json', MAX_METADATA_BYTES, signal),
        ),
      ),
      id,
    );
    const data = await this.bytes(directory, `${id}.png`, MAX_IMAGE_BYTES, signal);
    const size = dimensions(data);
    if (data.length !== item.byteLength || size.width !== item.width || size.height !== item.height) {
      throw new RenderImageError({ message: 'Screenshot does not match its metadata.', status: 400 });
    }
    return { item, data };
  }

  async read(id: string, signal: AbortSignal, chunk?: RenderImageChunkRequest): Promise<RenderImage> {
    if (!ID_PATTERN.test(id)) throw new RenderImageError({ message: 'Invalid screenshot identity.', status: 400 });
    const row = (await this.ledger(signal)).get(id);
    if (row === null) throw new RenderImageError({ message: 'Screenshot not found.', status: 404 });
    try {
      const capture = row ? await this.durable(row, signal) : await this.liveCapture(id, signal, false);
      const { item, data } = capture;
      const sourceSha256 = row?.provenance.frameManifest[0]?.sha256 ?? (await imageDigest(data));
      if (
        chunk &&
        (!Number.isSafeInteger(chunk.offset) ||
          chunk.offset < 0 ||
          chunk.offset >= data.length ||
          chunk.offset % 3 !== 0 ||
          !Number.isSafeInteger(chunk.count) ||
          chunk.count < 3 ||
          chunk.count > RENDER_IMAGE_CHUNK_BYTES ||
          chunk.count % 3 !== 0 ||
          (chunk.offset > 0 && !chunk.sourceSha256) ||
          (chunk.sourceSha256 !== undefined && chunk.sourceSha256 !== sourceSha256))
      )
        throw new RenderImageError({ message: 'Invalid screenshot chunk or changed image version.', status: 400 });
      signal.throwIfAborted();
      // ponytail: each chunk re-verifies the entire admitted <=20 MiB capture.
      // Upgrade to descriptor-backed ranges if this bounded verification becomes costly.
      const bytes = chunk ? data.subarray(chunk.offset, chunk.offset + chunk.count) : data;
      return {
        ...item,
        sessionId: this.options.sessionId,
        ...(chunk ? { offset: chunk.offset, sourceSha256 } : {}),
        data: encodeImage(bytes),
        mimeType: 'image/png',
      };
    } catch (error) {
      signal.throwIfAborted();
      return missingCapture(error);
    }
  }
}
