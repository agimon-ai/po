import { Effect } from 'effect';

import { COMPUTER_MAX_FILE_BYTES } from './computerFileStore';
import { sessionArtifactPrefix } from './r2FileStore';
import { hostedSessionKeys, r2WriteMetadata } from './r2Keys';
import type { SessionObjectMutations } from './sessionObjectMutations';

export interface CloudImageRequest {
  prompt: string;
  correlationId: string;
  transparentBackground?: boolean;
  images?: readonly { data: string; mimeType: string }[];
}

export interface CloudImageDependencies {
  bucket: R2Bucket | undefined;
  ownerId: string;
  hostedWorkspace?: string;
  sessionId: string;
  /** Recheck the current caller's access to this exact owner/session. */
  authorized: () => Promise<boolean>;
  sessionQuotaBytes: number;
  mutations?: Pick<SessionObjectMutations, 'ensureReady' | 'artifactBytes' | 'hidden' | 'put' | 'delete'>;
  maxBytes?: number;
  generatePng: (request: CloudImageRequest, maxBytes: number) => Effect.Effect<Uint8Array, Error>;
  validateImagePng: (bytes: Uint8Array, maxBytes: number) => { width: number; height: number };
}

const imageName = /^image-[a-f0-9-]{36}[.]png$/;
// Session DO is the single writer for generated originals, including across binding refreshes.
const generating = new Set<string>();

export function cloudImageArtifacts(deps: CloudImageDependencies) {
  const { bucket, ownerId, sessionId, sessionQuotaBytes, maxBytes = COMPUTER_MAX_FILE_BYTES } = deps;
  if (!/^(?:orgs[/])?[a-zA-Z0-9_-]+$/.test(ownerId) || !/^[a-zA-Z0-9_-]+$/.test(sessionId))
    throw new Error('Invalid image scope.');
  const prefix =
    deps.hostedWorkspace === undefined
      ? sessionArtifactPrefix(ownerId, sessionId)
      : hostedSessionKeys(ownerId, deps.hostedWorkspace, sessionId).artifacts;
  const limit = Math.min(COMPUTER_MAX_FILE_BYTES, maxBytes);
  if (!Number.isSafeInteger(maxBytes) || limit < 1 || !Number.isSafeInteger(sessionQuotaBytes) || sessionQuotaBytes < 0)
    throw new Error('Invalid image limits.');

  async function access() {
    if (!(await deps.authorized())) throw new Error('Image access denied.');
    if (!bucket) throw new Error('PO_ARTIFACTS is required.');
    return bucket;
  }

  async function remaining(store: R2Bucket, signal: AbortSignal) {
    if (deps.mutations) {
      signal.throwIfAborted();
      await deps.mutations.ensureReady();
      const available = sessionQuotaBytes - deps.mutations.artifactBytes();
      if (available <= 0) throw new Error('Session artifact quota exhausted.');
      return Math.min(limit, available);
    }
    let available = sessionQuotaBytes;
    let cursor: string | undefined;
    do {
      signal.throwIfAborted();
      const page = await store.list({ prefix, ...(cursor ? { cursor } : {}) });
      for (const object of page.objects) available -= object.size;
      if (available <= 0) throw new Error('Session artifact quota exhausted.');
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return Math.min(limit, available);
  }

  return {
    async list() {
      const store = await access();
      const images = [];
      let pages = 0;
      let cursor: string | undefined;
      do {
        const page = await store.list({
          prefix: prefix + 'image-',
          limit: 500,
          include: ['customMetadata', 'httpMetadata'],
          ...(cursor ? { cursor } : {}),
        });
        for (const object of page.objects) {
          if (deps.mutations?.hidden(object.key)) continue;
          const name = object.key.slice(prefix.length);
          const metadata = object.customMetadata;
          if (
            !imageName.test(name) ||
            metadata?.imageId !== name.slice(6, -4) ||
            object.httpMetadata?.contentType !== 'image/png' ||
            object.size > limit
          )
            continue;
          const width = Number(metadata.width);
          const height = Number(metadata.height);
          if (![width, height].every((n) => Number.isInteger(n) && n > 0 && n <= 8192) || width * height > 16777216)
            continue;
          images.push({
            name,
            width,
            height,
            size: object.size,
            mimeType: 'image/png' as const,
            createdAt: object.uploaded.toISOString(),
            ...(metadata.toolCallId ? { toolCallId: metadata.toolCallId } : {}),
          });
        }
        cursor = page.truncated ? page.cursor : undefined;
        images.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        if (images.length > 100) images.length = 100;
        if (cursor && ++pages >= 20) throw new Error('Image listing limit exceeded.');
      } while (cursor);
      await access();
      return images;
    },
    async generate(request: CloudImageRequest, cancellation?: AbortSignal) {
      const timeout = AbortSignal.timeout(120_000);
      const signal = cancellation ? AbortSignal.any([timeout, cancellation]) : timeout;
      signal.throwIfAborted();
      const store = await access();
      if (generating.has(prefix)) throw new Error('Image generation already running.');
      generating.add(prefix);
      try {
        const cap = await remaining(store, signal);
        signal.throwIfAborted();
        const bytes = await Effect.runPromise(deps.generatePng(request, cap), { signal });
        signal.throwIfAborted();
        if (!bytes.length || bytes.length > cap) throw new Error('Image exceeds storage limit.');
        const { width, height } = deps.validateImagePng(bytes, cap);
        if (bytes.length > (await remaining(store, signal))) throw new Error('Session artifact quota exhausted.');
        await access();
        signal.throwIfAborted();
        const id = crypto.randomUUID();
        const name = 'image-' + id + '.png';
        const key = prefix + name;
        let written;
        try {
          const options: R2PutOptions = {
            onlyIf: { etagDoesNotMatch: '*' },
            httpMetadata: { contentType: 'image/png' },
            customMetadata: {
              ...(await r2WriteMetadata(key, bytes)),
              imageId: id,
              width: String(width),
              height: String(height),
              ...(/^[a-zA-Z0-9_.:-]{1,256}$/.test(request.correlationId) ? { toolCallId: request.correlationId } : {}),
            },
          };
          written = deps.mutations
            ? await deps.mutations.put(key, bytes, bytes.length, options)
            : await store.put(key, bytes, options);
          if (written) {
            await access();
            signal.throwIfAborted();
          }
        } catch (error) {
          // A failed response can arrive after R2 committed. Never remove a colliding file.
          if (deps.mutations) {
            // A lost reply stays in mutation recovery. Only remove our own confirmed version.
            if (written?.version) await deps.mutations.delete(key, written.version);
          } else if (written || (await store.head(key))?.customMetadata?.imageId === id) await store.delete(key);
          throw error;
        }
        if (!written) throw new Error('Image destination taken.');
        return { name, width, height, size: bytes.length, mimeType: 'image/png' as const };
      } finally {
        generating.delete(prefix);
      }
    },
    async download(name: string) {
      const store = await access();
      if (!imageName.test(name)) throw new Error('Invalid image name.');
      if (deps.mutations?.hidden(prefix + name)) throw new Error('Image unavailable.');
      const object = await store.get(prefix + name);
      if (
        !object ||
        object.size > limit ||
        object.customMetadata?.imageId !== name.slice(6, -4) ||
        object.httpMetadata?.contentType !== 'image/png'
      )
        throw new Error('Image unavailable.');
      const bytes = new Uint8Array(await object.arrayBuffer());
      deps.validateImagePng(bytes, limit);
      await access();
      return bytes;
    },
  };
}
