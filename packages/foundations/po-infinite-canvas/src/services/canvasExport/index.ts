import {
  ArtifactAccessError,
  artifactRoot,
  openArtifact,
  readArtifactBytes,
} from '@agimon-ai/po-artifact/artifactFiles';
import { resolveDocument } from '@agimon-ai/po-author';
import {
  BACKGROUND_CONTEXT,
  FileTooLargeError,
  PO_SESSION_TEMP_DIR,
  type PoElectronService,
  type PoPageCaptureService,
  readBoundedFile,
  withAbortSignal,
} from '@agimon-ai/po-core/platform';
import { BUILTIN_THEMES, builtinTheme, DEFAULT_THEME_NAME, themeCssText } from '@agimon-ai/po-theme';
import { Context, Effect, References, Schema } from 'effect';

import { CANVAS_ARTIFACT_PREFIX, CANVAS_SPACE_PREFIX, CANVAS_TEMPORARY_PREFIX } from '../../constants/infiniteCanvas';
import { CanvasFileError } from '../../dataTypes/CanvasFileError';
import type { CanvasBoardBox, CanvasBoardNode } from '../../types/canvasBoard';
import { readCanvasFile } from '../canvasFiles';
import type { CanvasFileContext } from '../canvasFiles/type';
import { fitScale, isHtmlCard, renderBoardHtml, resolveExportSelection } from './renderBoardHtml';
import type { CanvasExportContent } from './type';

const CAPTURE_TIMEOUT_MS = 60_000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_IMAGES = 50;
const MIN_SCALE = 0.25;
const MAX_SCALE = 2;
const DEFAULT_PADDING = 40;
const MAX_PADDING = 1000;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const RASTER_EXTENSION = /\.(?:png|jpe?g|gif|webp)$/iu;
const NO_CAPTURE = 'Canvas image export needs Po Desktop or a host with po/page-capture (such as the dev layer).';

export interface CanvasExportRequest {
  path: string;
  area?: CanvasBoardBox;
  nodeIds?: readonly string[];
  padding?: number;
  scale?: number;
  theme?: string;
}

export interface CanvasExportImage {
  /** Base64 PNG. */
  png: string;
  width: number;
  height: number;
  /** The scale actually drawn: the request, lowered to fit the size limits. */
  scale: number;
  /** The board rectangle in the image. */
  bounds: CanvasBoardBox;
  nodes: number;
  warnings: string[];
}

const startsWith = (bytes: Uint8Array, prefix: readonly number[], offset = 0): boolean =>
  prefix.every((byte, index) => bytes[offset + index] === byte);

/** The raster type the bytes really are, whatever the file name says; other files are never inlined. */
function rasterMime(bytes: Uint8Array): string | undefined {
  if (startsWith(bytes, PNG_SIGNATURE)) return 'image/png';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) return 'image/gif';
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8))
    return 'image/webp';
  return undefined;
}

async function readBoundedExportImage(
  files: CanvasFileContext,
  ref: string,
  remainingBytes: number,
): Promise<{ bytes: Uint8Array } | { tooLarge: true }> {
  const ctx = files.signal ? withAbortSignal(files.signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
  if (ref.startsWith(CANVAS_TEMPORARY_PREFIX)) {
    const tempRoot = files.environment?.[PO_SESSION_TEMP_DIR];
    if (typeof tempRoot !== 'string' || !tempRoot.startsWith('/'))
      throw new Error('Temporary files are not available on this host.');
    const relative = ref.slice(CANVAS_TEMPORARY_PREFIX.length);
    const file = await openArtifact(files.path, tempRoot, relative, () => true, files.fileSystem);
    try {
      files.signal?.throwIfAborted();
      if (file.stat.size > remainingBytes) return { tooLarge: true };
      const bytes = await readArtifactBytes(file.handle, Math.min(file.stat.size, remainingBytes + 1));
      return bytes.byteLength > remainingBytes ? { tooLarge: true } : { bytes };
    } finally {
      await file.handle.close();
    }
  }
  if (ref.startsWith(CANVAS_ARTIFACT_PREFIX)) {
    if (files.sessionId === undefined || files.environment === undefined) throw new Error('Artifacts need a session.');
    const relative = ref.slice(CANVAS_ARTIFACT_PREFIX.length);
    const root = artifactRoot(files.path, files.sessionId, files.environment);
    const file = await openArtifact(files.path, root, relative, files.workflowVisible, files.fileSystem);
    try {
      files.signal?.throwIfAborted();
      if (file.stat.size > remainingBytes) return { tooLarge: true };
      const bytes = await readArtifactBytes(file.handle, Math.min(file.stat.size, remainingBytes + 1));
      return bytes.byteLength > remainingBytes ? { tooLarge: true } : { bytes };
    } finally {
      await file.handle.close();
    }
  }
  const source = await resolveDocument(files.cwd, ref, files.sessionId, files.environment, files.fileSystem, {
    path: files.path,
    guardedFiles: files.guardedFiles,
  });
  files.signal?.throwIfAborted();
  const info = await files.fileSystem.fileInfo(source.realPath, ctx);
  files.signal?.throwIfAborted();
  if (!info.ok) throw info.error;
  if (info.value.size > remainingBytes) return { tooLarge: true };
  try {
    const bytes = await readBoundedFile(files.fileSystem, source.realPath, remainingBytes, ctx);
    return { bytes };
  } catch (error) {
    if (error instanceof FileTooLargeError) return { tooLarge: true };
    throw error instanceof Error ? error : new Error(String(error), { cause: error });
  }
}

/** Card images inlined as data: URIs, read with bounded caps before allocating full buffers. */
async function cardContent(
  files: CanvasFileContext,
  nodes: readonly CanvasBoardNode[],
  warnings: string[],
): Promise<Map<string, CanvasExportContent>> {
  const content = new Map<string, CanvasExportContent>();
  let total = 0;
  let warnedLimit = false;
  for (const node of nodes) {
    if (node.type === 'note') continue;
    const html = isHtmlCard(node);
    const ref = html || node.type === 'story' ? node.ref?.capture : node.ref?.path;
    const label = html ? 'HTML capture' : 'image';
    if (ref === undefined || !RASTER_EXTENSION.test(ref)) {
      if (html) warnings.push(`${node.id}: HTML capture missing or unsupported. Set ref.capture to a raster image.`);
      continue;
    }
    if (ref.startsWith(CANVAS_SPACE_PREFIX)) {
      if (html) warnings.push(`${node.id}: HTML capture unavailable. Space images are not exported yet.`);
      else content.set(node.id, { text: 'Space images are not exported yet.' });
      continue;
    }
    if (content.size >= MAX_IMAGES) {
      if (!warnedLimit) warnings.push(`Only the first ${MAX_IMAGES} images are drawn.`);
      warnedLimit = true;
      if (html) warnings.push(`${node.id}: HTML capture skipped (image count limit).`);
      continue;
    }
    files.signal?.throwIfAborted();
    const remaining = Math.min(MAX_IMAGE_BYTES, MAX_TOTAL_IMAGE_BYTES - total);
    if (remaining <= 0) {
      warnings.push(`${node.id}: ${label} skipped (not a raster image, or over the size limit).`);
      continue;
    }
    try {
      const read = await readBoundedExportImage(files, ref, remaining);
      if ('tooLarge' in read) {
        warnings.push(`${node.id}: ${label} skipped (not a raster image, or over the size limit).`);
        continue;
      }
      const mime = rasterMime(read.bytes);
      if (mime === undefined) {
        warnings.push(`${node.id}: ${label} skipped (not a raster image, or over the size limit).`);
        continue;
      }
      total += read.bytes.byteLength;
      content.set(node.id, {
        image: `data:${mime};base64,${Schema.encodeSync(Schema.Uint8ArrayFromBase64)(read.bytes)}`,
      });
    } catch (error) {
      files.signal?.throwIfAborted();
      const message =
        error instanceof ArtifactAccessError && ref.startsWith(CANVAS_TEMPORARY_PREFIX)
          ? error.status === 503 || error.message === 'Artifacts are unavailable on this host.'
            ? 'Temporary files are not available on this host.'
            : error.status === 404
              ? 'Temporary file is no longer available.'
              : error.status === 403
                ? 'Temporary file cannot be read.'
                : error.message
          : error instanceof Error
            ? error.message
            : String(error);
      warnings.push(`${node.id}: ${label} unavailable (${message}).`);
    }
  }
  return content;
}

/** Desktop's Electron as a page capturer: the page goes to a session temp file, since Electron loads only file: URLs. */
export function electronPageCapture(
  electron: PoElectronService,
  files: Pick<CanvasFileContext, 'fileSystem'>,
  temporaryDirectory: string,
): PoPageCaptureService {
  return {
    abiVersion: 1,
    async captureHtml(request, signal) {
      const directory = `${temporaryDirectory.replace(/\/+$/u, '')}/canvas-export`;
      const file = `${directory}/${crypto.randomUUID()}.html`;
      const context = signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
      const made = await files.fileSystem.createDir(directory, { recursive: true }, context);
      if (!made.ok) throw made.error;
      const written = await files.fileSystem.writeFile(file, request.html, context);
      if (!written.ok) throw written.error;
      try {
        return await electron.capturePage(
          {
            url: `file://${encodeURI(file)}`,
            width: request.width,
            height: request.height,
            fullPage: false,
            darkMode: request.darkMode,
            mobile: false,
            waitTime: 0,
          },
          signal,
        );
      } finally {
        // Cleanup must run even after an abort, so it uses the background context.
        await files.fileSystem.remove(file, { force: true }, BACKGROUND_CONTEXT);
      }
    },
  };
}

/** Render a board, a node set, or an area to PNG through the host's page capturer; the board need not be open. */
export async function exportBoardImage(
  files: CanvasFileContext,
  capture: PoPageCaptureService | undefined,
  request: CanvasExportRequest,
): Promise<CanvasExportImage> {
  const scale = request.scale ?? 1;
  if (!(scale >= MIN_SCALE && scale <= MAX_SCALE))
    throw new CanvasFileError({ message: `scale must be between ${MIN_SCALE} and ${MAX_SCALE}.`, status: 400 });
  const padding = request.padding ?? DEFAULT_PADDING;
  if (!(padding >= 0 && padding <= MAX_PADDING))
    throw new CanvasFileError({ message: `padding must be between 0 and ${MAX_PADDING}.`, status: 400 });
  const theme = builtinTheme(request.theme ?? DEFAULT_THEME_NAME);
  if (theme === undefined)
    throw new CanvasFileError({
      message: `Unknown theme. Use one of: ${BUILTIN_THEMES.map((entry) => entry.name).join(', ')}.`,
      status: 400,
    });
  if (capture === undefined) throw new CanvasFileError({ message: NO_CAPTURE, status: 503 });

  const { document } = await readCanvasFile(files, request.path);
  const selection = resolveExportSelection(document, {
    padding,
    ...(request.area ? { area: request.area } : {}),
    ...(request.nodeIds ? { nodeIds: request.nodeIds } : {}),
  });
  const drawn = fitScale(selection.bounds, scale);
  const warnings: string[] = [];
  if (drawn < scale) warnings.push(`Scaled down to ${drawn.toFixed(3)} to fit the image size limit.`);
  const content = await cardContent(files, selection.nodes, warnings);
  const page = renderBoardHtml({ document, selection, scale: drawn, themeCss: themeCssText(theme, '#root'), content });

  const timeout = AbortSignal.timeout(CAPTURE_TIMEOUT_MS);
  const signal = files.signal ? AbortSignal.any([files.signal, timeout]) : timeout;
  let png: string;
  try {
    signal.throwIfAborted();
    const aborted = Effect.callback<never, unknown>((resume) => {
      const onAbort = () => resume(Effect.fail(signal.reason));
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      return Effect.sync(() => signal.removeEventListener('abort', onAbort));
    });
    const captured = Effect.callback<Awaited<ReturnType<typeof capture.captureHtml>>, unknown>((resume) => {
      void capture
        .captureHtml(
          { html: page.html, width: page.width, height: page.height, darkMode: theme.scheme === 'dark' },
          signal,
        )
        .then(
          (value) => resume(Effect.succeed(value)),
          (error: unknown) => resume(Effect.fail(error)),
        );
    });
    ({ png } = await Effect.runPromiseWith(Context.make(References.MinimumLogLevel, 'Info'))(
      Effect.raceFirst(aborted, captured),
    ));
  } catch (error) {
    if (!files.signal?.aborted && timeout.aborted)
      throw new CanvasFileError({ message: 'The board image took too long to render.', status: 503 });
    const reason: unknown = files.signal?.aborted ? files.signal.reason : error;
    throw reason instanceof Error ? reason : new Error(String(reason), { cause: reason });
  }
  const prefix = Schema.decodeUnknownOption(Schema.Uint8ArrayFromBase64)(png.slice(0, 12));
  if (prefix._tag === 'None' || !startsWith(prefix.value, PNG_SIGNATURE))
    throw new CanvasFileError({ message: 'The page capturer did not answer a PNG.', status: 503 });
  return {
    png,
    width: page.width,
    height: page.height,
    scale: drawn,
    bounds: selection.bounds,
    nodes: selection.nodes.length,
    warnings,
  };
}
