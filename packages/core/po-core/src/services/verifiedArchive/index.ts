import { Effect } from 'effect';

import { DEFAULT_CLOUD_ORIGIN } from '../cloudOrigin';
import { runWithHostTelemetry } from '../hostTelemetry';

/** Bounded, host-neutral package acquisition. No archive bytes reach an installer before verification. */
export const npmPackageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u;
export const exactPackageVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/u;
export const sha512Integrity = /^sha512-[A-Za-z0-9+/]{86}==$/u;
export const DEFAULT_MARKETPLACE_ORIGIN = DEFAULT_CLOUD_ORIGIN;
const MAX_ARCHIVE = 32 * 1024 * 1024;
const MAX_EXPANDED = 64 * 1024 * 1024;
const MAX_FILE = 8 * 1024 * 1024;
const MAX_ENTRIES = 4096;
const BLOCK = 512;
const decoder = new TextDecoder('utf-8', { fatal: true });

/** Hosts can tighten defaults. Only explicitly listed compiled WASM assets may opt into a larger file ceiling. */
export interface VerifiedArchiveLimits {
  archiveBytes?: number;
  expandedBytes?: number;
  fileBytes?: number;
  entries?: number;
  /** Runtime-release opt-in only. Does not change archive or expanded byte limits. */
  compiledWasm?: { paths: readonly string[]; fileBytes: number };
}
function archiveLimits(requested: VerifiedArchiveLimits = {}) {
  const capped = (value: number | undefined, maximum: number): number => {
    if (value === undefined) return maximum;
    if (!Number.isSafeInteger(value) || value < 1) throw new Error('Invalid package archive limit.');
    return Math.min(value, maximum);
  };
  const wasm = requested.compiledWasm;
  if (
    wasm &&
    (wasm.paths.length > 32 ||
      new Set(wasm.paths).size !== wasm.paths.length ||
      wasm.paths.some(
        (path) =>
          !path.endsWith('.wasm') ||
          path.includes('\\') ||
          path.includes(':') ||
          path.includes('\0') ||
          path.split('/').some((part) => !part || part === '.' || part === '..'),
      ))
  )
    throw new Error('Invalid compiled WASM asset policy.');
  return {
    compiledWasm: wasm ? { paths: [...wasm.paths], fileBytes: capped(wasm.fileBytes, MAX_ARCHIVE) } : undefined,
    archiveBytes: capped(requested.archiveBytes, MAX_ARCHIVE),
    expandedBytes: capped(requested.expandedBytes, MAX_EXPANDED),
    fileBytes: capped(requested.fileBytes, MAX_FILE),
    entries: capped(requested.entries, MAX_ENTRIES),
  };
}

/** An authority selected by the host administrator, never by a catalog, repository or install request. */
export function marketplaceOrigin(value = DEFAULT_MARKETPLACE_ORIGIN): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw new Error('Marketplace URL must be an HTTPS origin without credentials, path, query or fragment.');
  return url.origin;
}

export async function readBoundedBody(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!body) throw new Error('Missing response body.');
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let finished = false;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) {
        finished = true;
        break;
      }
      size += next.value.byteLength;
      if (size > limit) throw new Error('Package response exceeds the size limit.');
      chunks.push(next.value);
    }
  } finally {
    if (!finished) {
      await reader.cancel().catch((error: unknown) => {
        runWithHostTelemetry(undefined, Effect.logWarning('Failed to cancel bounded archive response reader:', error));
      });
    }
    reader.releaseLock();
  }
  const result = new Uint8Array(size);
  let cursor = 0;
  for (const chunk of chunks) {
    result.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return result;
}

export async function archiveIntegrity(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-512', new Uint8Array(bytes)));
  return `sha512-${btoa(String.fromCharCode(...hash))}`;
}

const text = (bytes: Uint8Array, offset: number, size: number): string => {
  const field = bytes.subarray(offset, offset + size);
  const end = field.indexOf(0);
  return decoder.decode(end < 0 ? field : field.subarray(0, end));
};
const octal = (bytes: Uint8Array, offset: number, size: number): number => {
  const field = text(bytes, offset, size).trim();
  if (!/^[0-7]+$/u.test(field)) throw new Error('Invalid tar numeric field.');
  const value = Number.parseInt(field, 8);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid tar size.');
  return value;
};

function paxPath(body: Uint8Array): string | undefined {
  let offset = 0;
  let result: string | undefined;
  while (offset < body.length) {
    const space = body.indexOf(32, offset);
    if (space < 0) throw new Error('Invalid tar PAX record.');
    const lengthText = decoder.decode(body.subarray(offset, space));
    const size = Number(lengthText);
    if (
      !/^\d+$/u.test(lengthText) ||
      !Number.isSafeInteger(size) ||
      size <= space - offset + 1 ||
      offset + size > body.length
    )
      throw new Error('Invalid tar PAX size.');
    const record = decoder.decode(body.subarray(space + 1, offset + size));
    if (!record.endsWith('\n')) throw new Error('Invalid tar PAX terminator.');
    if (record.startsWith('path=')) result = record.slice(5, -1);
    // A size override or link would change how the next header is interpreted.
    if (record.startsWith('size=') || record.startsWith('linkpath=')) throw new Error('Unsupported tar PAX override.');
    offset += size;
  }
  return result;
}

/** Only ordinary files and directories under package/ are admitted. Links and special files fail closed. */
export async function verifiedArchiveFiles(
  bytes: Uint8Array,
  integrity: string,
  requestedLimits?: VerifiedArchiveLimits,
): Promise<ReadonlyMap<string, Uint8Array>> {
  const limits = archiveLimits(requestedLimits);
  if (
    bytes.byteLength > limits.archiveBytes ||
    !sha512Integrity.test(integrity) ||
    (await archiveIntegrity(bytes)) !== integrity
  )
    throw new Error('Package integrity mismatch or invalid release pin.');
  const inflated = await readBoundedBody(
    new Blob([new Uint8Array(bytes)]).stream().pipeThrough(new DecompressionStream('gzip')),
    limits.expandedBytes,
  );
  const files = new Map<string, Uint8Array>();
  let offset = 0;
  let count = 0;
  let nextPath: string | undefined;
  let terminated = false;
  while (offset + BLOCK <= inflated.length) {
    const header = inflated.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) {
      if (nextPath !== undefined || inflated.subarray(offset).some((byte) => byte !== 0))
        throw new Error('Unexpected data after tar terminator.');
      terminated = true;
      break;
    }
    if (++count > limits.entries) throw new Error('Too many package archive entries.');
    const checksum = octal(header, 148, 8);
    const actual = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
    if (actual !== checksum) throw new Error('Invalid tar checksum.');
    const size = octal(header, 124, 12);
    if (
      (header[156] !== 0 && header[156] !== 48 && size > limits.fileBytes) ||
      size > Math.max(limits.fileBytes, limits.compiledWasm?.fileBytes ?? 0) ||
      offset + BLOCK + size > inflated.length
    )
      throw new Error('Invalid or oversized archive entry.');
    const body = inflated.subarray(offset + BLOCK, offset + BLOCK + size);
    offset += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    const type = header[156];
    if (type === 120 || type === 76) {
      if (nextPath !== undefined) throw new Error('Duplicate tar path override.');
      nextPath = type === 120 ? paxPath(body) : text(body, 0, body.length);
      continue;
    }
    if (type !== 0 && type !== 48 && type !== 53)
      throw new Error('Package archive contains a link or unsupported entry.');
    const prefix = text(header, 345, 155);
    const name = nextPath ?? `${prefix ? `${prefix}/` : ''}${text(header, 0, 100)}`;
    nextPath = undefined;
    if (!name.startsWith('package/')) throw new Error('Package archive must be rooted at package/.');
    const relative = name.slice(8).replace(/\/$/u, '');
    if (!relative && type === 53) continue;
    if (
      !relative ||
      relative.includes('\\') ||
      relative.includes(':') ||
      relative.includes('\0') ||
      relative.split('/').some((part) => !part || part === '.' || part === '..')
    )
      throw new Error('Unsafe package archive path.');
    const fileLimit =
      limits.compiledWasm?.paths.includes(relative) && (type === 0 || type === 48)
        ? limits.compiledWasm.fileBytes
        : limits.fileBytes;
    if (size > fileLimit) throw new Error('Invalid or oversized archive entry.');
    if (type === 53) {
      if (size !== 0) throw new Error('Tar directory contains data.');
      continue;
    }
    if (files.has(relative)) throw new Error('Duplicate package archive file.');
    files.set(relative, new Uint8Array(body));
  }
  if (!terminated || !files.has('package.json')) throw new Error('Incomplete package archive.');
  return files;
}

export async function fetchVerifiedPluginArchive(options: {
  registry: string;
  name: string;
  version: string;
  integrity: string;
  fetch: typeof fetch;
  signal?: AbortSignal;
  limits?: VerifiedArchiveLimits;
}): Promise<{ bytes: Uint8Array; files: ReadonlyMap<string, Uint8Array> }> {
  if (
    !npmPackageName.test(options.name) ||
    options.name.length > 214 ||
    !exactPackageVersion.test(options.version) ||
    !sha512Integrity.test(options.integrity)
  )
    throw new Error('Invalid pinned package target.');
  const limits = archiveLimits(options.limits);
  const registry = new URL(options.registry);
  if (registry.protocol !== 'https:' || registry.username || registry.password || registry.search || registry.hash)
    throw new Error('Package registry must use HTTPS without credentials.');
  const signal = AbortSignal.any([AbortSignal.timeout(30_000), ...(options.signal ? [options.signal] : [])]);
  const basename = options.name.split('/').at(-1)!;
  const url = `${registry.href.replace(/\/$/u, '')}/${options.name}/-/${basename}-${options.version}.tgz`;
  const response = await options.fetch(url, { signal, redirect: 'error', credentials: 'omit', cache: 'no-store' });
  if (!response.ok) throw new Error(`Could not download ${options.name}@${options.version}: ${response.status}`);
  const bytes = await readBoundedBody(response.body, limits.archiveBytes);
  const files = await verifiedArchiveFiles(bytes, options.integrity, limits);
  const manifest = JSON.parse(decoder.decode(files.get('package.json')!)) as {
    name?: unknown;
    version?: unknown;
  } | null;
  if (!manifest || manifest.name !== options.name || manifest.version !== options.version)
    throw new Error(`Catalog target mismatch for ${options.name}@${options.version}.`);
  signal.throwIfAborted();
  return { bytes, files };
}
