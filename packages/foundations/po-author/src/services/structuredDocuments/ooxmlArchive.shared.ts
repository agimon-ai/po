import { Uint8ArrayReader, Uint8ArrayWriter, ZipReader, ZipWriter } from '@zip.js/zip.js/lib/zip-core-native.js';
import { SaxesParser } from 'saxes';

import {
  documentTooLarge,
  MAX_ARCHIVE_ENTRIES,
  MAX_COMPRESSED_BYTES,
  MAX_COMPRESSION_RATIO,
  MAX_EXPANDED_BYTES,
  MAX_XML_ENTRY_BYTES,
} from './common';

export interface OoxmlArchiveEntry {
  name: string;
  data: Uint8Array;
  compressionMethod: number;
  sheetProtected?: true;
}

export interface OoxmlArchive {
  entries: OoxmlArchiveEntry[];
  byName: Map<string, OoxmlArchiveEntry>;
}

function validateXml(name: string, data: Uint8Array, kind?: 'xlsx'): boolean {
  const xml = new TextDecoder('utf-8', { fatal: true }).decode(data);
  const withoutDeclaration = xml.replace(/^\uFEFF?\s*<\?xml\s[^?]*\?>/i, '');
  if (/<!DOCTYPE|<!ENTITY|<\?/i.test(withoutDeclaration)) throw new Error(`Unsafe XML construct rejected: ${name}`);
  const parser = new SaxesParser({ xmlns: true });
  let parseError: Error | undefined;
  let sheetProtected = false;
  let rejectedProtection = false;
  parser.on('opentag', ({ local, uri, attributes }) => {
    for (const attribute of Object.values(attributes)) {
      if (attribute.local.toLowerCase() === 'targetmode' && attribute.value.trim().toLowerCase() === 'external')
        throw new Error('External OOXML relationship rejected.');
    }
    const tag = local.toLowerCase();
    if (tag === 'documentprotection' || tag === 'modifyverifier') rejectedProtection = true;
    if (tag !== 'sheetprotection' && tag !== 'workbookprotection') return;
    const spreadsheet =
      uri === 'http://schemas.openxmlformats.org/spreadsheetml/2006/main' ||
      uri === 'http://purl.oclc.org/ooxml/spreadsheetml/main';
    if (kind === 'xlsx' && spreadsheet) {
      if (tag === 'sheetprotection' && /^xl\/worksheets\/sheet\d+\.xml$/i.test(name)) {
        sheetProtected = true;
        return;
      }
      if (tag === 'workbookprotection' && name === 'xl/workbook.xml') return;
    }
    rejectedProtection = true;
  });
  parser.on('error', (error: Error) => {
    parseError = error;
  });
  parser.write(xml).close();
  if (parseError) throw new Error(`Malformed XML entry: ${name}`);
  if (/TargetMode\s*=\s*["']External["']/i.test(xml)) throw new Error('External OOXML relationship rejected.');
  if (rejectedProtection) throw new Error('Protected OOXML content rejected.');
  return sheetProtected;
}

export async function readOoxmlArchive(source: Uint8Array, kind?: 'xlsx'): Promise<OoxmlArchive> {
  if (source.byteLength > MAX_COMPRESSED_BYTES)
    throw documentTooLarge('OOXML archive exceeds the compressed size limit.');
  const zipFile = new ZipReader(new Uint8ArrayReader(new Uint8Array(source)), {
    useWebWorkers: false,
    checkSignature: true,
    filenameValidation: 'tolerant',
  });
  try {
    let entryCount = 0;
    const members = zipFile.getEntriesGenerator({
      onprogress: (_, total) => {
        entryCount = total;
      },
    });
    const entries: OoxmlArchiveEntry[] = [];
    const names = new Set<string>();
    let expanded = 0;
    for await (const entry of members) {
      if (entryCount > MAX_ARCHIVE_ENTRIES || entries.length >= MAX_ARCHIVE_ENTRIES)
        throw documentTooLarge('OOXML archive has too many entries.');
      if (entry.encrypted) throw new Error('Encrypted OOXML archive rejected.');
      const name = entry.filename;
      const directory = name.endsWith('/');
      const relative = directory ? name.slice(0, -1) : name;
      if (
        relative.includes('\\') ||
        relative.includes(':') ||
        relative.includes('\0') ||
        relative.split('/').some((part) => !part || part === '.' || part === '..')
      )
        throw new Error('Unsafe ZIP path.');
      const type = (entry.externalFileAttributes >>> 16) & 0xf000;
      if (type && type !== (directory ? 0x4000 : 0x8000)) throw new Error('Archive link or special file rejected.');
      if (directory && entry.uncompressedSize) throw new Error('ZIP directory contains data.');
      if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8)
        throw new Error('Unsupported ZIP compression method.');

      if (names.has(relative)) throw new Error('Duplicate normalized archive entry rejected.');
      names.add(relative);
      expanded += entry.uncompressedSize;
      if (expanded > MAX_EXPANDED_BYTES) throw documentTooLarge('OOXML archive exceeds the expanded size limit.');
      if (entry.uncompressedSize > Math.max(1, entry.compressedSize) * MAX_COMPRESSION_RATIO) {
        throw documentTooLarge('OOXML archive compression ratio exceeds the limit.');
      }
      const lower = name.toLowerCase();
      if (
        lower === 'encryptedpackage' ||
        lower === 'encryptioninfo' ||
        lower.includes('vbaproject') ||
        lower.includes('_xmlsignatures') ||
        lower.endsWith('.bin')
      ) {
        throw new Error('Encrypted, signed, or macro-enabled OOXML content rejected.');
      }
      const xml = /\.xml$|\.rels$/i.test(name);
      if (xml && entry.uncompressedSize > MAX_XML_ENTRY_BYTES)
        throw documentTooLarge('XML entry exceeds its size limit: ' + name);
      if (directory !== entry.directory) throw new Error('Inconsistent ZIP directory metadata.');
      // zip.js enforces the declared size during decode, after the limits above bound allocation.
      const data = entry.directory ? new Uint8Array() : await entry.getData(new Uint8ArrayWriter());
      const sheetProtected = xml && validateXml(name, data, kind);
      entries.push({
        name,
        data,
        compressionMethod: entry.compressionMethod,
        ...(sheetProtected && { sheetProtected }),
      });
    }
    const byName = new Map(entries.map((entry) => [entry.name, entry]));
    if (!byName.has('[Content_Types].xml')) throw new Error('Unsupported OOXML archive: missing content types.');
    return { entries, byName };
  } finally {
    await zipFile.close();
  }
}

export function assertOoxmlKind(archive: OoxmlArchive, kind: 'pptx' | 'xlsx' | 'docx'): void {
  const contentTypes = new TextDecoder().decode(archive.byName.get('[Content_Types].xml')?.data);
  const required = {
    pptx: 'presentationml.presentation.main+xml',
    xlsx: 'spreadsheetml.sheet.main+xml',
    docx: 'wordprocessingml.document.main+xml',
  }[kind];
  if (!contentTypes.includes(required) || (kind === 'docx' && !archive.byName.has('word/document.xml')))
    throw new Error(`Unsupported OOXML archive: not a ${kind.toUpperCase()} document.`);
  if (/macroEnabled|vnd\.ms-office\.vbaProject/i.test(contentTypes))
    throw new Error('Macro-enabled OOXML content rejected.');
}

export async function writeOoxmlArchive(
  archive: OoxmlArchive,
  replacements: ReadonlyMap<string, Uint8Array | string>,
): Promise<Uint8Array> {
  const zipFile = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  for (const entry of archive.entries) {
    if (entry.name.endsWith('/')) await zipFile.add(entry.name, undefined, { directory: true });
    else {
      const data = replacements.get(entry.name) ?? entry.data;
      await zipFile.add(
        entry.name,
        new Uint8ArrayReader(typeof data === 'string' ? new TextEncoder().encode(data) : data),
        {
          level: entry.compressionMethod === 8 ? 6 : 0,
        },
      );
    }
  }
  return await zipFile.close();
}
