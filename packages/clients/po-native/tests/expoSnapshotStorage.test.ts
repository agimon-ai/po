import { describe, expect, it, vi } from 'vitest';

const files = vi.hoisted(() => new Map<string, string>());
vi.mock('expo-file-system', () => {
  const join = (parts: unknown[]) => parts.map((part) => (typeof part === 'string' ? part : String(part))).join('/');
  class File {
    readonly uri: string;
    constructor(...parts: unknown[]) {
      this.uri = join(parts);
    }
    get name() {
      return this.uri.split('/').at(-1)!;
    }
    get exists() {
      return files.has(this.uri);
    }
    textSync() {
      return files.get(this.uri)!;
    }
    writeSync(value: unknown) {
      // The native writer only accepts a string or typed array, as on iOS.
      if (typeof value !== 'string')
        throw new Error('The 1st argument cannot be cast to type Either<String, TypedArray>');
      if (this.name.length > 255) throw new Error(`The file name “${this.name}” is invalid.`);
      files.set(this.uri, value);
    }
    delete() {
      files.delete(this.uri);
    }
    toString() {
      return this.uri;
    }
  }
  class Directory {
    readonly uri: string;
    constructor(...parts: unknown[]) {
      this.uri = join(parts);
    }
    get exists() {
      return [...files.keys()].some((uri) => uri.startsWith(`${this.uri}/`));
    }
    create() {}
    list() {
      return [...files.keys()].filter((uri) => uri.startsWith(`${this.uri}/`)).map((uri) => new File(uri));
    }
    toString() {
      return this.uri;
    }
  }
  return { File, Directory, Paths: { document: '/documents' } };
});
import { expoSnapshotStorage, snapshotFileName } from '../src/services/hostSnapshots';

// The calendar key that failed on the simulator: issuer, account, host public key and the query.
const longKey = `["https://localhost:7735","xWlqTU3VMcgchEkpmJDSOQ7y59G0c2lz","${'M'.repeat(124)}","[{\\"level\\":\\"global\\"},{\\"from\\":1792846800000,\\"to\\":1792933200000,\\"status\\":\\"open\\"}]"`;

describe('expo snapshot storage', () => {
  it('stores keys longer than a file name allows and reads them back', () => {
    files.clear();
    expect(snapshotFileName(longKey).length).toBeLessThan(40);
    expoSnapshotStorage.write(longKey, '[{"id":"a/1","homeHostId":"a"}]');
    expect(expoSnapshotStorage.read(longKey)).toBe('[{"id":"a/1","homeHostId":"a"}]');
  });

  it('removes by key prefix, and a purge also clears unreadable or older files', () => {
    files.clear();
    expoSnapshotStorage.write('["qr"]/host-a/', 'a');
    expoSnapshotStorage.write('["qr"]/host-b/', 'b');
    files.set('/documents/po-host-snapshots/%5B%22qr%22%5D.json', 'older format');
    expoSnapshotStorage.remove('["qr"]/host-a/');
    expect(expoSnapshotStorage.read('["qr"]/host-a/')).toBeUndefined();
    expect(expoSnapshotStorage.read('["qr"]/host-b/')).toBe('b');
    expoSnapshotStorage.remove('');
    expect(files.size).toBe(0);
  });

  it('reads a file holding another key, or corrupt text, as no snapshot', () => {
    files.clear();
    const path = `/documents/po-host-snapshots/${snapshotFileName('mine')}`;
    files.set(path, JSON.stringify({ key: 'someone-else', value: 'theirs' }));
    expect(expoSnapshotStorage.read('mine')).toBeUndefined();
    files.set(path, '{corrupt');
    expect(expoSnapshotStorage.read('mine')).toBeUndefined();
  });
});
