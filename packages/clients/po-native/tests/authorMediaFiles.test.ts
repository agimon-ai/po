import { beforeEach, describe, expect, it, vi } from 'vitest';
const native = vi.hoisted(() => ({
  deleted: [] as string[],
  writes: [] as Uint8Array[],
  bytes: new Uint8Array([1, 2, 3]),
  size: 3,
  crop: vi.fn(),
  release: vi.fn(),
  save: vi.fn(),
  getSize: vi.fn(),
  render: vi.fn(),
}));
vi.mock('expo-file-system', () => ({
  Paths: { cache: 'cache' },
  Directory: class {
    exists = true;
    uri: string;
    constructor(_base: unknown, name: string) {
      this.uri = name;
    }
    create() {}
    delete() {
      this.exists = false;
      native.deleted.push(this.uri);
    }
  },
  File: class {
    exists = true;
    uri: string;
    constructor(base: string | { uri: string }, name?: string) {
      this.uri = typeof base === 'string' ? base : `${base.uri}/${name}`;
    }
    get size() {
      return native.size;
    }
    create() {}
    writeSync(bytes: Uint8Array) {
      native.writes.push(bytes);
    }
    bytes() {
      return Promise.resolve(native.bytes);
    }
    delete() {
      this.exists = false;
      native.deleted.push(this.uri);
    }
  },
}));
vi.mock('react-native', () => ({ Image: { getSize: native.getSize } }));
vi.mock('expo-image-manipulator', () => ({
  SaveFormat: { PNG: 'png', JPEG: 'jpeg' },
  ImageManipulator: { manipulate: () => ({ crop: native.crop, renderAsync: native.render, release: native.release }) },
}));
import { cropAuthorImage } from '../src/components/richActivity/authorMediaFiles';
const source = { sessionId: 's', mimeType: 'image/png', bytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]) };
const input = () => ({ expectedSessionId: 's', source, rect: { originX: 1, originY: 2, width: 3, height: 4 } });
beforeEach(() => {
  vi.clearAllMocks();
  native.deleted.length = 0;
  native.writes.length = 0;
  native.size = 3;
  native.getSize.mockImplementation((_uri, success) => success(100, 100));
  native.crop.mockImplementation(() => ({ renderAsync: native.render }));
  native.render.mockResolvedValue({ saveAsync: native.save, release: native.release });
  native.save.mockResolvedValue({ uri: 'output', width: 3, height: 4 });
});
describe('native crop encoding', () => {
  it('actually invokes crop and PNG encoding, returns detached bytes and removes both files', async () => {
    const result = await cropAuthorImage(input());
    expect(native.crop).toHaveBeenCalledWith(input().rect);
    expect(native.save).toHaveBeenCalledWith({ format: 'png', compress: 1 });
    expect(result).toEqual({ bytes: native.bytes, mimeType: 'image/png', width: 3, height: 4 });
    expect(result.bytes.buffer).not.toBe(native.bytes.buffer);
    expect(native.deleted).toEqual(['output', expect.stringMatching(/^po-author-/)]);
    expect(native.release).toHaveBeenCalledTimes(2);
  });
  it('encodes JPEG with requested quality', async () => {
    expect((await cropAuthorImage({ ...input(), format: 'jpeg', quality: 0.7 })).mimeType).toBe('image/jpeg');
    expect(native.save).toHaveBeenCalledWith({ format: 'jpeg', compress: 0.7 });
  });
  it('refuses another session before any native write', async () => {
    await expect(cropAuthorImage({ ...input(), expectedSessionId: 'other' })).rejects.toThrow('another session');
    expect(native.writes).toEqual([]);
  });
  it('rejects native decode failure and still removes staged input', async () => {
    native.getSize.mockImplementation((_uri, _success, failure) => failure(new Error('decode failed')));
    await expect(cropAuthorImage(input())).rejects.toThrow('decode failed');
    expect(native.deleted).toHaveLength(1);
    expect(native.crop).not.toHaveBeenCalled();
  });
  it('does not return an in-flight result after cancellation, cleans native output', async () => {
    const controller = new AbortController();
    let resolve!: (value: { uri: string; width: number; height: number }) => void;
    native.save.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const pending = cropAuthorImage({ ...input(), signal: controller.signal });
    await vi.waitFor(() => expect(native.save).toHaveBeenCalled());
    controller.abort();
    resolve({ uri: 'output', width: 3, height: 4 });
    await expect(pending).rejects.toThrow('cancelled');
    expect(native.deleted).toEqual(['output', expect.stringMatching(/^po-author-/)]);
  });
  it('bounds encoded output before reading and cleans up', async () => {
    native.size = 33 * 1024 * 1024;
    await expect(cropAuthorImage(input())).rejects.toThrow('too large');
    expect(native.deleted).toHaveLength(2);
  });
});
