import { BACKGROUND_CONTEXT, type FileSystem, withAbortSignal } from '@agimon-ai/po-core/platform';
import { Effect, type Path, Result } from 'effect';
import { Digest } from 'effect/crypto';
import { Base64 } from 'effect/encoding';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';

import { HelpSourceError } from '../../dataTypes/helpSourceError';
import type { PoHelpContribution } from '../../schemas/helpService';
import type { HelpFetch, HelpFetchResponse, HelpIndexResolver, ResolvedHelpIndex } from '../../types/help';
import { helpError, helpIo, readHelpBody, runStandaloneHelp } from '../helpEffects';
import { helpFileError, type HelpIndexCache, packageIdentity, sha256Hex } from '../helpStorage';
import { MAX_LLMS_BYTES, validateLlmsBytes } from '../llmsContent';

const HELP_INDEX_PATH = 'llms.txt';
const UNPKG_ORIGIN = 'https://unpkg.com';
const DEFAULT_FETCH_TIMEOUT_MS = 5_000;
const MAX_METADATA_BYTES = 512 * 1024;
const MAX_REDIRECTS = 3;
const SRI_PATTERN = /^sha256-([A-Za-z0-9+/]+={0,2})$/u;

interface UnpkgMetadataFile {
  path: string;
  size?: number;
  integrity: string;
}

export interface DefaultHelpIndexResolverOptions {
  cache: HelpIndexCache;
  fileSystem?: FileSystem;
  path?: Path.Path;
  fetch?: HelpFetch;
  timeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unpkgPackagePath(source: string, version: string): string {
  const encoded = source
    .split('/')
    .map((segment) =>
      segment.startsWith('@') ? `@${encodeURIComponent(segment.slice(1))}` : encodeURIComponent(segment),
    )
    .join('/');
  return `${encoded}@${encodeURIComponent(version)}`;
}

function exactUnpkgBase(source: string, version: string): string {
  return `${UNPKG_ORIGIN}/${unpkgPackagePath(source, version)}/`;
}

function contentLength(response: HelpFetchResponse): number | undefined {
  const raw = response.headers.get('content-length');
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

const download = Effect.fnUntraced(function* (
  fetcher: HelpFetch | undefined,
  initialUrl: string,
  limit: number,
  label: string,
) {
  let url = initialUrl;
  const expected = new URL(initialUrl);
  const tooLarge = new HelpSourceError({ message: label + ' exceeds ' + limit + ' bytes.' });
  const signal = yield* Effect.abortSignal;
  const fetchImpl = fetcher ?? (yield* FetchHttpClient.Fetch);
  for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect++) {
    const response = yield* helpIo(() => fetchImpl(url, { signal, redirect: 'manual' }));
    if (response.status >= 300 && response.status < 400) {
      if (response.body) yield* Effect.ignore(helpIo(() => response.body!.cancel()));
      const location = response.headers.get('location');
      if (!location)
        return yield* Effect.fail(new HelpSourceError({ message: 'Unpkg redirected ' + url + ' without a location.' }));
      const next = yield* Effect.try({ try: () => new URL(location, url), catch: helpError });
      if (next.origin !== UNPKG_ORIGIN || next.pathname !== expected.pathname || next.search !== expected.search)
        return yield* Effect.fail(
          new HelpSourceError({ message: 'Unpkg redirect escaped the exact package/version path: ' + next.href }),
        );
      url = next.href;
      continue;
    }
    const oversized = (contentLength(response) ?? 0) > limit;
    if (oversized || !response.ok) {
      if (response.body) yield* Effect.ignore(helpIo(() => response.body!.cancel()));
      return yield* Effect.fail(
        oversized
          ? tooLarge
          : new HelpSourceError({ message: label + ' request failed with HTTP ' + response.status + '.' }),
      );
    }
    const body = response.body;
    if (!body) {
      // Legacy injected HelpFetch adapters supply only buffered accessors.
      const bytes = new Uint8Array(yield* helpIo(() => response.arrayBuffer()));
      if (bytes.byteLength > limit) return yield* Effect.fail(tooLarge);
      return bytes;
    }
    const bytes = yield* readHelpBody(body, limit);
    if (!bytes) return yield* Effect.fail(tooLarge);
    return bytes;
  }
  return yield* Effect.fail(new HelpSourceError({ message: 'Unpkg exceeded ' + MAX_REDIRECTS + ' redirects.' }));
}, Effect.scoped);

function parseMetadata(text: string): UnpkgMetadataFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new HelpSourceError({ message: 'Unpkg metadata is not valid JSON.' });
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.files))
    throw new HelpSourceError({ message: 'Unpkg metadata has no files list.' });
  const match = parsed.files.find((entry) => isRecord(entry) && entry.path === `/${HELP_INDEX_PATH}`);
  if (!isRecord(match) || typeof match.integrity !== 'string') {
    throw new HelpSourceError({ message: `Unpkg package does not publish /${HELP_INDEX_PATH}.` });
  }
  const size = typeof match.size === 'number' ? match.size : undefined;
  if (size !== undefined && (!Number.isSafeInteger(size) || size < 0 || size > MAX_LLMS_BYTES)) {
    throw new HelpSourceError({ message: `Unpkg /${HELP_INDEX_PATH} exceeds the Help size limit.` });
  }
  if (!SRI_PATTERN.test(match.integrity))
    throw new HelpSourceError({ message: 'Unpkg llms.txt metadata does not contain SHA-256 SRI.' });
  return { path: match.path as string, ...(size === undefined ? {} : { size }), integrity: match.integrity };
}

const verifySri = Effect.fnUntraced(function* (bytes: Uint8Array, integrity: string) {
  const expected = SRI_PATTERN.exec(integrity)?.[1];
  if (!expected) return yield* Effect.fail(new HelpSourceError({ message: 'Invalid llms.txt SRI metadata.' }));
  const actual = yield* Digest.Digest.use((service) => service.digest(Digest.sha256, bytes)).pipe(
    Effect.provide(Digest.layerWebCrypto),
    Effect.map(Base64.encode),
  );
  if (actual !== expected)
    return yield* Effect.fail(new HelpSourceError({ message: 'Downloaded llms.txt failed SRI verification.' }));
});

export class DefaultHelpIndexResolver implements HelpIndexResolver {
  private readonly cache: HelpIndexCache;
  private readonly fileSystem: FileSystem;
  private readonly path: Path.Path;
  private readonly fetcher: HelpFetch | undefined;
  private readonly timeoutMs: number;

  constructor(options: DefaultHelpIndexResolverOptions) {
    this.cache = options.cache;
    this.fileSystem = options.fileSystem ?? options.cache.fileSystem;
    this.path = options.path ?? options.cache.path;
    this.fetcher = options.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  }

  async resolve(contribution: PoHelpContribution, signal: AbortSignal): Promise<ResolvedHelpIndex> {
    try {
      return await runStandaloneHelp(this.resolveEffect(contribution, signal), { signal });
    } catch (error) {
      if (signal.aborted) throw new HelpSourceError({ message: 'Help activation was cancelled.' });
      throw helpError(error);
    }
  }
  resolveEffect(contribution: PoHelpContribution, signal: AbortSignal): Effect.Effect<ResolvedHelpIndex, Error> {
    const { cache, fileSystem, path, fetcher, timeoutMs } = this;
    return Effect.gen(function* () {
      if (signal.aborted) return yield* Effect.fail(new HelpSourceError({ message: 'Help activation was cancelled.' }));
      const identity = yield* packageIdentity(contribution.moduleUrl, contribution.source, { fileSystem, path });
      const localPath = path.join(identity.packageRoot, HELP_INDEX_PATH);
      const statResult = yield* helpIo(() => fileSystem.fileInfo(localPath, BACKGROUND_CONTEXT));
      const stat = statResult.ok
        ? statResult.value
        : statResult.error.code === 'not_found'
          ? undefined
          : yield* Effect.fail(helpFileError(statResult.error));
      if (stat) {
        if (stat.kind !== 'file')
          return yield* Effect.fail(new HelpSourceError({ message: 'Bundled llms.txt must be a regular file.' }));
        if (stat.size > MAX_LLMS_BYTES)
          return yield* Effect.fail(new HelpSourceError({ message: 'Bundled llms.txt exceeds the Help size limit.' }));
        const readResult = yield* helpIo(() =>
          fileSystem.readBinaryFile(localPath, withAbortSignal(signal, BACKGROUND_CONTEXT)),
        );
        if (!readResult.ok) return yield* Effect.fail(helpFileError(readResult.error));
        const bytes = readResult.value;
        yield* Effect.try({ try: () => validateLlmsBytes(bytes), catch: helpError });
        return {
          identity,
          location: 'local' as const,
          filePath: localPath,
          referenceBase: identity.packageRoot,
          byteLength: bytes.byteLength,
          digest: sha256Hex(bytes),
        };
      }
      const cached = yield* cache.readEffect(identity);
      if (cached) {
        const valid = yield* Effect.result(
          Effect.try({
            try: () => validateLlmsBytes(cached.bytes),
            catch: (cause) => new HelpSourceError({ message: 'Invalid cached llms.txt.', cause }),
          }),
        );
        if (Result.isSuccess(valid))
          return {
            identity,
            location: 'cache' as const,
            filePath: cached.filePath,
            referenceBase: cached.referenceBase,
            byteLength: cached.bytes.byteLength,
            digest: cached.digest,
          };
        yield* cache.discardEffect(identity, cached.digest);
      }
      const referenceBase = exactUnpkgBase(identity.source, identity.version);
      const verified = yield* Effect.gen(function* () {
        const raw = yield* download(fetcher, referenceBase + '?meta', MAX_METADATA_BYTES, 'Unpkg metadata');
        const metadata = yield* Effect.try({
          try: () => parseMetadata(new TextDecoder().decode(raw)),
          catch: helpError,
        });
        const bytes = yield* download(fetcher, referenceBase + HELP_INDEX_PATH, MAX_LLMS_BYTES, 'Unpkg llms.txt');
        yield* Effect.try({ try: () => validateLlmsBytes(bytes), catch: helpError });
        yield* verifySri(bytes, metadata.integrity);
        return { bytes, metadata };
      }).pipe(
        Effect.timeoutOrElse({
          duration: timeoutMs,
          orElse: () => Effect.fail(new HelpSourceError({ message: 'Help download timed out.' })),
        }),
      );
      const published = yield* cache.publishEffect(
        identity,
        verified.bytes,
        verified.metadata.integrity,
        referenceBase,
        signal,
      );
      return {
        identity,
        location: 'remote' as const,
        filePath: published.filePath,
        referenceBase: published.referenceBase,
        byteLength: published.bytes.byteLength,
        digest: published.digest,
      };
    });
  }
}
