import { crc32, deflateRawSync } from 'node:zlib';

import { concatBytes } from './archiveBytes';

export interface ZipFileSpec {
  name: string;
  data?: string;
  /** Unix mode in the high external attribute bits; 0o120777 marks a symbolic link. */
  mode?: number;
  encrypted?: boolean;
  deflate?: boolean;
  declaredSize?: number;
}

/** Independent ZIP fixture supporting malformed headers and native raw deflate. */
export function storedZip(files: readonly ZipFileSpec[]): Uint8Array {
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const name = encoder.encode(file.name);
    const data = encoder.encode(file.data ?? '');
    const compressed = file.deflate ? deflateRawSync(data) : data;
    const crc = crc32(data);
    const local = new Uint8Array(30);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, file.encrypted ? 1 : 0, true);
    localView.setUint16(8, file.deflate ? 8 : 0, true);
    localView.setUint32(14, crc, true);
    localView.setUint32(18, compressed.length, true);
    localView.setUint32(22, file.declaredSize ?? data.length, true);
    localView.setUint16(26, name.length, true);
    const entry = new Uint8Array(46);
    const entryView = new DataView(entry.buffer);
    entryView.setUint32(0, 0x02014b50, true);
    entryView.setUint16(4, 0x031e, true);
    entryView.setUint16(6, 20, true);
    entryView.setUint16(8, file.encrypted ? 1 : 0, true);
    entryView.setUint16(10, file.deflate ? 8 : 0, true);
    entryView.setUint32(16, crc, true);
    entryView.setUint32(20, compressed.length, true);
    entryView.setUint32(24, file.declaredSize ?? data.length, true);
    entryView.setUint16(28, name.length, true);
    entryView.setUint32(38, ((file.mode ?? 0o100644) << 16) >>> 0, true);
    entryView.setUint32(42, offset, true);
    parts.push(local, name, compressed);
    central.push(entry, name);
    offset += local.length + name.length + compressed.length;
  }
  const directory = concatBytes(central);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, files.length, true);
  endView.setUint16(10, files.length, true);
  endView.setUint32(12, directory.length, true);
  endView.setUint32(16, offset, true);
  return concatBytes([...parts, directory, end]);
}
