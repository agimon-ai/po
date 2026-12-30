import { expect, it, onTestFinished, vi } from 'vitest';

import { TransferOps, type TransferIO, type TransferPin } from '../src/composition/transferOps';
import { fileFixture } from './support/fileFixture';

const pin: TransferPin = {
  srcAuthority: 'session',
  srcStoreKind: 'r2',
  srcKey: 'original',
  srcMutationGen: 'gen-1',
  srcVersion: 'v1',
  srcEtag: 'etag',
  srcSize: 12,
  srcSha256: 'digest',
  dstAuthority: 'workspace',
  dstKey: 'copy',
};

function setup() {
  const { storage, database } = fileFixture();
  onTestFinished(() => database.close());
  const stream = new ReadableStream<Uint8Array>();
  const io = {
    openPinned: vi.fn<TransferIO['openPinned']>().mockResolvedValue(stream),
    publishExclusive: vi.fn<TransferIO['publishExclusive']>().mockRejectedValue(new Error('lost acknowledgement')),
    probe: vi.fn<TransferIO['probe']>().mockResolvedValue(null),
    deletePinned: vi.fn<TransferIO['deletePinned']>().mockResolvedValue(undefined),
    proveSettled: vi.fn<NonNullable<TransferIO['proveSettled']>>().mockResolvedValue(false),
  };
  const restart = () => new TransferOps(storage, io);
  const ops = restart();
  return { ops, restart, io, database, stream };
}

it.each(['r2', 'do_fs', 'computer_vfs'] as const)(
  'recovers published %s with original identity, not a same-byte replacement',
  async (srcStoreKind) => {
    const { ops, restart, io, stream } = setup();
    const source = srcStoreKind === 'r2' ? pin : { ...pin, srcStoreKind, srcMutationGen: 4, srcVersion: null };
    await expect(ops.move(source)).rejects.toThrow('lost acknowledgement');
    const [op, body] = io.publishExclusive.mock.calls[0];
    expect(body).toBe(stream);
    expect(op).toMatchObject(source);
    io.probe.mockResolvedValue({ customMetadata: { opId: op.opId } });
    const replacement = { ...source, ...(srcStoreKind === 'r2' ? { srcVersion: 'v2' } : { srcMutationGen: 5 }) };
    const remove = vi.fn();
    io.deletePinned.mockImplementation(async (input) => {
      if (input.srcMutationGen === replacement.srcMutationGen && input.srcVersion === replacement.srcVersion) remove();
    });
    expect(await restart().recover()).toBe(false);
    expect(io.probe).toHaveBeenCalledWith(op);
    expect(io.proveSettled).not.toHaveBeenCalled();
    expect(io.deletePinned).toHaveBeenCalledWith(op);
    expect(remove).not.toHaveBeenCalled();
    expect(io.openPinned).toHaveBeenCalledTimes(1);
    expect(io.publishExclusive).toHaveBeenCalledTimes(1);
  },
);

it('keeps absent or unrelated destinations pending past expiry until fenced and absent', async () => {
  const { ops, restart, io, database } = setup();
  await expect(ops.move(pin)).rejects.toThrow('lost acknowledgement');
  database.exec('UPDATE transfer_ops SET expires_ms=0');
  expect(await restart().recover()).toBe(true);
  expect(io.probe.mock.invocationCallOrder[0]).toBeLessThan(io.proveSettled.mock.invocationCallOrder[0]);
  io.proveSettled.mockResolvedValue(true);
  io.probe.mockResolvedValueOnce({ customMetadata: { opId: 'another' } });
  expect(await restart().recover()).toBe(true);
  expect(await restart().recover()).toBe(false);
  expect(io.deletePinned).not.toHaveBeenCalled();
});

it('checks again when publication completes during settlement', async () => {
  const { ops, restart, io } = setup();
  await expect(ops.move(pin)).rejects.toThrow('lost acknowledgement');
  io.proveSettled.mockResolvedValue(true);
  io.probe.mockResolvedValueOnce(null).mockImplementation(async ({ opId }) => ({ customMetadata: { opId } }));
  expect(await restart().recover()).toBe(false);
  expect(io.deletePinned).toHaveBeenCalledTimes(1);
});

it('persists destination commit before retrying only pinned deletion', async () => {
  const { ops, restart, io } = setup();
  io.publishExclusive.mockResolvedValue(true);
  io.deletePinned.mockRejectedValueOnce(new Error('interrupted'));
  await expect(ops.move(pin)).rejects.toThrow('interrupted');
  expect(await restart().recover()).toBe(false);
  expect(io.deletePinned.mock.calls[1]).toEqual(io.deletePinned.mock.calls[0]);
  expect(io.probe).not.toHaveBeenCalled();
  expect(io.publishExclusive).toHaveBeenCalledTimes(1);
});

it('rejects unpinned sources and definitive conflicts without deleting', async () => {
  const { ops, io } = setup();
  await expect(ops.move({ ...pin, srcVersion: null })).rejects.toThrow('pin');
  await expect(ops.move({ ...pin, srcMutationGen: '' })).rejects.toThrow('pin');
  expect(io.openPinned).not.toHaveBeenCalled();
  io.publishExclusive.mockImplementation(async () => {
    expect(await ops.recover()).toBe(true);
    expect(io.probe).not.toHaveBeenCalled();
    return false;
  });
  await expect(ops.move(pin)).rejects.toThrow('already exists');
  expect(await ops.recover()).toBe(false);
  expect(io.deletePinned).not.toHaveBeenCalled();
});
