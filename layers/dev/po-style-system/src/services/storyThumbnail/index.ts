import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { PoWorkspaceCache, PoWorkspaceCacheKey } from '@agimon-ai/po-core/serverPlugin';
import {
  encodeStoryThumbnail,
  STORY_THUMBNAIL_HEIGHT,
  STORY_THUMBNAIL_WIDTH,
  STYLE_SYSTEM_VERSION,
  type DesignSystemConfig,
  type StyleSystemHost,
} from '@agimon-ai/po-style-system-tooling';
import { Effect, Exit, Scope, Semaphore } from 'effect';

import { StoryThumbnailError } from '../../dataTypes/StoryThumbnailError';
import type { StyleSystemCatalogProject, StyleSystemCatalogView } from '../../types/styleSystemCatalog';
import type { DesignCheckFileSystem } from '../designCheck/type';
import { collectStoryProvenanceDigests } from '../storyReviewContext';
import type { StyleSystemPath } from '../stylePath';
import { isNativeStory } from '../styleSystemCatalog';

export const STORY_THUMBNAIL_CACHE_NAMESPACE = 'story-thumbnails';
export const STORY_THUMBNAIL_CACHE_VERSION = 1;
export const STORY_THUMBNAIL_PIPELINE_VERSION = 1;

export type StoryThumbnailCacheStatus = 'hit' | 'miss' | 'bypass';

export interface StoryThumbnailRequest {
  readonly storyPath: string;
  readonly appPath: string;
  readonly exportName: string;
  readonly theme?: string;
}

export interface StoryThumbnailResult {
  readonly digest: string;
  readonly bytes: Uint8Array;
  readonly contentType: 'image/webp' | 'image/png';
  readonly byteLength: number;
  readonly cacheStatus: StoryThumbnailCacheStatus;
}

export interface StoryThumbnailFingerprintInput {
  readonly storyPath: string;
  readonly appPath: string;
  readonly exportName: string;
  readonly platform: 'web' | 'native';
  readonly colorScheme: 'light' | 'dark';
  readonly theme: string;
  readonly bundler?: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly fileDigests: Readonly<Record<string, string>>;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_, item: unknown) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const record = item as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(record)
          .sort((a, b) => a.localeCompare(b))
          .map((key) => [key, record[key]]),
      );
    }
    return item;
  });
}

export function buildStoryThumbnailFingerprint(input: StoryThumbnailFingerprintInput): string {
  return sha256(
    canonicalJson({
      pipelineVersion: STORY_THUMBNAIL_PIPELINE_VERSION,
      toolingVersion: STYLE_SYSTEM_VERSION,
      storyPath: input.storyPath,
      appPath: input.appPath,
      exportName: input.exportName,
      platform: input.platform,
      colorScheme: input.colorScheme,
      theme: input.theme,
      bundler: input.bundler ?? 'vite-react',
      viewport: { width: input.viewport.width, height: input.viewport.height },
      thumbnail: { width: STORY_THUMBNAIL_WIDTH, height: STORY_THUMBNAIL_HEIGHT, format: 'webp' },
      fileDigests: input.fileDigests,
    }),
  );
}

/**
 * Single-slot low-priority FIFO queue for background thumbnail renders.
 * Aborting removes a queued caller without consuming a slot.
 */
class ThumbnailQueue {
  private readonly semaphore = Semaphore.makeUnsafe(1);

  async run<T>(task: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const scope = Scope.makeUnsafe();
    try {
      await Effect.runPromise(Scope.provide(this.semaphore.takeScoped(1), scope), { signal });
    } catch (error) {
      Effect.runSync(Scope.close(scope, Exit.void));
      if (signal?.aborted) throw signal.reason;
      throw error;
    }
    if (signal?.aborted) {
      Effect.runSync(Scope.close(scope, Exit.void));
      throw signal.reason;
    }
    const controller = new AbortController();
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    try {
      return await task(combined);
    } finally {
      Effect.runSync(Scope.close(scope, Exit.void));
    }
  }
}

/** Process-wide single-slot queue so at most one thumbnail renders at a time across all sessions. */
const sharedThumbnailQueue = new ThumbnailQueue();

export interface StoryThumbnailServiceOptions {
  readonly workspaceRoot: string;
  readonly fs: DesignCheckFileSystem;
  readonly path: StyleSystemPath;
  readonly readCatalog: (signal?: AbortSignal) => Promise<StyleSystemCatalogView>;
  readonly renderFrame: (
    request: {
      readonly appPath: string;
      readonly storyPath: string;
      readonly storyExport: string;
      readonly theme?: string;
    },
    signal: AbortSignal,
  ) => Promise<Uint8Array>;
  readonly workspaceCache?: () => PoWorkspaceCache | undefined;
  readonly trusted?: () => boolean;
  readonly colorScheme?: () => 'light' | 'dark' | undefined;
  readonly encode?: typeof encodeStoryThumbnail;
  readonly host?: StyleSystemHost;
}

function projectConfig(project: StyleSystemCatalogProject | undefined): Partial<DesignSystemConfig> {
  return (project?.settings ?? {}) as Partial<DesignSystemConfig>;
}

function copyBytes(source: Uint8Array): Uint8Array {
  const copy = new Uint8Array(source.byteLength);
  copy.set(source);
  return copy;
}

export class StoryThumbnailService {
  private readonly encode: typeof encodeStoryThumbnail;

  constructor(private readonly options: StoryThumbnailServiceOptions) {
    this.encode =
      options.encode ??
      ((input, encodeOptions) => encodeStoryThumbnail(input, { ...encodeOptions, host: options.host }));
  }

  async getThumbnail(request: StoryThumbnailRequest, signal?: AbortSignal): Promise<StoryThumbnailResult> {
    signal?.throwIfAborted();
    if (this.options.trusted && !this.options.trusted()) {
      throw new StoryThumbnailError({
        message: 'Thumbnail rendering is disabled in untrusted workspaces.',
        status: 503,
      });
    }

    const catalog = await this.options.readCatalog(signal);
    const component = catalog.components.find((candidate) => candidate.storyPath === request.storyPath);
    if (!component) {
      throw new StoryThumbnailError({ message: 'Story was not found in the workspace catalog.', status: 404 });
    }
    if (!component.exports.some((entry) => entry.exportName === request.exportName)) {
      throw new StoryThumbnailError({ message: 'Story export was not found in the workspace catalog.', status: 404 });
    }
    const project = catalog.projects.find((candidate) => candidate.appPath === request.appPath);
    if (!project || project.error) {
      throw new StoryThumbnailError({ message: 'Render project was not found in the workspace catalog.', status: 404 });
    }

    const settings = projectConfig(project);
    const native =
      component.platform === 'native' || project.bundler === 'vite-react-native' || isNativeStory(component.storyPath);
    const requestedScheme = this.options.colorScheme?.();
    const colorScheme: 'light' | 'dark' =
      settings.colorScheme === 'dark'
        ? 'dark'
        : settings.colorScheme === 'light'
          ? 'light'
          : requestedScheme === 'dark'
            ? 'dark'
            : 'light';
    const viewport = {
      width: settings.viewport?.width ?? (native ? 393 : 1280),
      height: settings.viewport?.height ?? (native ? 852 : 800),
    };
    const theme = request.theme ?? '';

    const provenance = await collectStoryProvenanceDigests({
      workspaceRoot: this.options.workspaceRoot,
      fs: this.options.fs,
      path: this.options.path,
      catalog,
      storyPath: component.storyPath,
      appPath: project.appPath,
    });
    signal?.throwIfAborted();

    const fingerprint = buildStoryThumbnailFingerprint({
      storyPath: component.storyPath,
      appPath: project.appPath,
      exportName: request.exportName,
      platform: native ? 'native' : 'web',
      colorScheme,
      theme,
      bundler: project.bundler,
      viewport,
      fileDigests: provenance.fileDigests,
    });

    const produceEncoded = async (produceSignal: AbortSignal) => {
      const pngBytes = await sharedThumbnailQueue.run(
        (queueSignal) =>
          this.options.renderFrame(
            {
              appPath: project.appPath,
              storyPath: component.storyPath,
              storyExport: request.exportName,
              ...(theme ? { theme } : {}),
            },
            queueSignal,
          ),
        produceSignal,
      );
      produceSignal.throwIfAborted();
      const encoded = await this.encode(pngBytes);
      return {
        bytes: copyBytes(encoded.bytes),
        contentType: encoded.contentType,
        digest: sha256(encoded.bytes),
      };
    };

    const cache = provenance.verified ? this.options.workspaceCache?.() : undefined;
    if (!cache) {
      const computed = await produceEncoded(signal ?? new AbortController().signal);
      return {
        digest: computed.digest,
        bytes: computed.bytes,
        contentType: computed.contentType,
        byteLength: computed.bytes.byteLength,
        cacheStatus: 'bypass',
      };
    }

    const key: PoWorkspaceCacheKey = {
      namespace: STORY_THUMBNAIL_CACHE_NAMESPACE,
      version: STORY_THUMBNAIL_CACHE_VERSION,
      fingerprint,
    };
    const entry = await cache.getOrCompute(
      key,
      async (produceSignal) => {
        const computed = await produceEncoded(produceSignal);
        return {
          bytes: computed.bytes,
          contentType: computed.contentType,
          cacheable: true,
        };
      },
      { signal },
    );
    const contentType = entry.contentType === 'image/png' ? 'image/png' : 'image/webp';
    return {
      digest: entry.digest,
      bytes: copyBytes(entry.bytes),
      contentType,
      byteLength: entry.byteLength,
      cacheStatus: entry.hit ? 'hit' : 'miss',
    };
  }
}
