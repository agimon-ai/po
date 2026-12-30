import { Uint8ArrayReader, Uint8ArrayWriter, ZipReader } from '@zip.js/zip.js/lib/zip-core-native.js';

import type { ZipLimits, ZipMember } from './type';

const MAX_ARCHIVE_BYTES = 6 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 64 * 1024 * 1024;
const MAX_ENTRIES = 5_000;
const FILE_TYPE_MASK = 0o170000;

/** The single ZIP reader shared by local uploads and cloud normalization. Never executes archive content. */
export async function* readBoundedZip(bytes: Uint8Array, requested: ZipLimits = {}): AsyncGenerator<ZipMember> {
  const cap = (value: number | undefined, maximum: number): number => {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new Error('Invalid ZIP limit.');
    return Math.min(value ?? maximum, maximum);
  };
  const archiveBytes = cap(requested.archiveBytes, MAX_ARCHIVE_BYTES);
  const expandedBytes = cap(requested.expandedBytes, MAX_EXPANDED_BYTES);
  const fileBytes = cap(requested.fileBytes, MAX_EXPANDED_BYTES);
  const entries = cap(requested.entries, MAX_ENTRIES);
  if (bytes.byteLength > archiveBytes) throw new Error('The archive is larger than 6 MB.');
  const zip = new ZipReader(new Uint8ArrayReader(new Uint8Array(bytes)), {
    useWebWorkers: false,
    checkSignature: true,
  });
  try {
    let entryCount = 0;
    const members = zip.getEntriesGenerator({
      onprogress: (_, total) => {
        entryCount = total;
      },
    });
    const seen = new Map<string, boolean>();
    let declared = 0;
    let count = 0;
    for await (const entry of members) {
      if (entryCount > entries || ++count > entries) throw new Error('Too many ZIP entries.');
      const directory = entry.filename.endsWith('/');
      const relative = directory ? entry.filename.slice(0, -1) : entry.filename;
      if (
        !relative ||
        relative.includes('\\') ||
        relative.includes(':') ||
        relative.includes('\0') ||
        relative.split('/').some((part) => !part || part === '.' || part === '..')
      ) {
        throw new Error(`Unsafe ZIP path: ${entry.filename}`);
      }
      if (entry.encrypted) throw new Error(`Encrypted ZIP file: ${relative}`);
      const type = (entry.externalFileAttributes >>> 16) & FILE_TYPE_MASK;
      if (type !== 0 && type !== (directory ? 0o040000 : 0o100000)) {
        throw new Error(`ZIP contains a link or special file: ${relative}`);
      }
      if (seen.has(relative)) throw new Error(`Duplicate ZIP entry: ${relative}`);
      const parts = relative.split('/');
      for (let i = 1; i < parts.length; i++) {
        if (seen.get(parts.slice(0, i).join('/')) === false) throw new Error('Conflicting ZIP paths.');
      }
      if (!directory && [...seen.keys()].some((name) => name.startsWith(`${relative}/`))) {
        throw new Error('Conflicting ZIP paths.');
      }
      seen.set(relative, directory);
      declared += entry.uncompressedSize;
      if (entry.uncompressedSize > fileBytes || declared > expandedBytes)
        throw new Error('ZIP expanded size limit exceeded.');
      if (directory && entry.uncompressedSize !== 0) throw new Error('ZIP directory contains data.');
      if (directory !== entry.directory) throw new Error('Inconsistent ZIP directory metadata.');
      if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8)
        throw new Error('Unsupported ZIP compression method.');
      // zip.js bounds each streamed decode by uncompressedSize and rejects short output too.
      const contents = entry.directory ? new Uint8Array() : await entry.getData(new Uint8ArrayWriter());
      // Finder metadata is omitted from both local installation and normalized releases.
      if (relative.startsWith('__MACOSX/') || parts.at(-1) === '.DS_Store') continue;
      yield { path: relative, directory, bytes: contents };
    }
  } finally {
    await zip.close();
  }
}
