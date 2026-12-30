import type { PO_HOST_RUNTIME_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import type { Context } from 'effect';

import type { ITurnSpool, TurnSnapshot, TurnSpoolIdentity, TurnSpoolManifest } from '../../types/turnSpool';
import { encodePcm16Wav, PCM_BYTES_PER_SAMPLE } from '../pcm';
import type { WhisperRuntime } from '../whisper';

export type TurnSpoolFiles = NonNullable<Context.Service.Shape<typeof PO_HOST_RUNTIME_CONTRACT>['privateSpoolFiles']>;

export function whisperRuntimeFromSpool(files: TurnSpoolFiles): WhisperRuntime {
  return {
    fs: {
      existsSync: (filePath) => files.exists(filePath),
      readFileSync: (filePath) => files.readUtf8(filePath),
    },
    path: {
      join: (...paths) => files.join(...paths),
      parse: (filePath) => ({ name: files.parseName(filePath) }),
    },
  };
}

const MANIFEST_VERSION = 1 as const;
const MANIFEST_FILE = 'manifest.json';
const PCM_FILE = 'turn.pcm';
const SNAPSHOT_DIRECTORY = 'snapshots';

function assertIdentifier(value: string, label: string): void {
  if (!/^[A-Za-z0-9._-]{1,128}$/u.test(value)) throw new Error(`Invalid voice spool ${label}.`);
}

function nonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error(`Voice spool manifest ${label} must be a non-negative integer.`);
  return value;
}

function parseManifest(value: unknown): TurnSpoolManifest {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('Voice spool manifest must be an object.');
  const record = value as Record<string, unknown>;
  if (record.version !== MANIFEST_VERSION) throw new Error('Unsupported voice spool manifest version.');
  for (const key of ['sessionId', 'captureId', 'turnId'] as const) {
    if (typeof record[key] !== 'string') throw new Error(`Voice spool manifest ${key} must be a string.`);
    assertIdentifier(record[key], key);
  }
  const committedBytes = nonNegativeInteger(record.committedBytes, 'committedBytes');
  if (committedBytes % PCM_BYTES_PER_SAMPLE !== 0)
    throw new Error('Voice spool committed length must contain complete samples.');
  const utteranceStartByte =
    record.utteranceStartByte === undefined
      ? undefined
      : nonNegativeInteger(record.utteranceStartByte, 'utteranceStartByte');
  if (utteranceStartByte !== undefined) {
    if (utteranceStartByte % PCM_BYTES_PER_SAMPLE !== 0)
      throw new Error('Voice spool utterance start must contain complete samples.');
    if (utteranceStartByte > committedBytes) throw new Error('Voice spool utterance start exceeds committed length.');
  }
  const captureGeneration = nonNegativeInteger(record.captureGeneration, 'captureGeneration');
  const revision = nonNegativeInteger(record.revision, 'revision');
  const gapCount = nonNegativeInteger(record.gapCount, 'gapCount');
  const acknowledgedRevision = record.acknowledgedRevision;
  if (
    acknowledgedRevision !== undefined &&
    nonNegativeInteger(acknowledgedRevision, 'acknowledgedRevision') !== revision
  )
    throw new Error('Voice spool acknowledged revision must match the frozen revision.');
  const acknowledgedOutcome = record.acknowledgedOutcome;
  if (acknowledgedOutcome !== undefined && acknowledgedOutcome !== 'committed' && acknowledgedOutcome !== 'discarded')
    throw new Error('Voice spool acknowledged outcome is invalid.');
  if ((acknowledgedRevision === undefined) !== (acknowledgedOutcome === undefined))
    throw new Error('Voice spool acknowledgement state is incomplete.');
  return {
    version: MANIFEST_VERSION,
    sessionId: record.sessionId as string,
    captureId: record.captureId as string,
    turnId: record.turnId as string,
    committedBytes,
    ...(utteranceStartByte === undefined ? {} : { utteranceStartByte }),
    captureGeneration,
    revision,
    gapCount,
    ...(acknowledgedRevision === undefined ? {} : { acknowledgedRevision: acknowledgedRevision as number }),
    ...(acknowledgedOutcome === undefined ? {} : { acknowledgedOutcome }),
  };
}

function requireSpoolFiles(files: TurnSpoolFiles | undefined): TurnSpoolFiles {
  if (!files) throw new Error('Voice spool requires host privateSpoolFiles.');
  return files;
}

export class NodeTurnSpool implements ITurnSpool {
  public readonly directory: string;
  private readonly pcmPath: string;
  private readonly manifestPath: string;
  private readonly files: TurnSpoolFiles;
  private manifest: TurnSpoolManifest;
  private closed = false;

  private constructor(directory: string, manifest: TurnSpoolManifest, files: TurnSpoolFiles) {
    this.directory = directory;
    this.files = files;
    this.pcmPath = files.join(directory, PCM_FILE);
    this.manifestPath = files.join(directory, MANIFEST_FILE);
    this.manifest = manifest;
  }

  public static create(rootDirectory: string, identity: TurnSpoolIdentity, files: TurnSpoolFiles): NodeTurnSpool {
    const spoolFiles = requireSpoolFiles(files);
    assertIdentifier(identity.sessionId, 'sessionId');
    assertIdentifier(identity.captureId, 'captureId');
    assertIdentifier(identity.turnId, 'turnId');
    spoolFiles.ensurePrivateDirectory(rootDirectory);
    const directory = spoolFiles.createPrivateTempDirectory('turn-', rootDirectory);
    spoolFiles.ensurePrivateDirectory(spoolFiles.join(directory, SNAPSHOT_DIRECTORY));
    spoolFiles.writePrivateFile(spoolFiles.join(directory, PCM_FILE), new Uint8Array(0));
    const spool = new NodeTurnSpool(
      directory,
      {
        version: MANIFEST_VERSION,
        ...identity,
        committedBytes: 0,
        captureGeneration: 0,
        revision: 0,
        gapCount: 0,
      },
      spoolFiles,
    );
    spool.publishManifest();
    return spool;
  }

  public static recover(directory: string, files: TurnSpoolFiles): NodeTurnSpool {
    const spoolFiles = requireSpoolFiles(files);
    const manifest = parseManifest(JSON.parse(spoolFiles.readUtf8(spoolFiles.join(directory, MANIFEST_FILE))));
    const pcmPath = spoolFiles.join(directory, PCM_FILE);
    const availableBytes = spoolFiles.statFile(pcmPath).size;
    if (availableBytes < manifest.committedBytes)
      throw new Error('Voice spool PCM is shorter than its committed length.');
    if (availableBytes !== manifest.committedBytes) spoolFiles.truncate(pcmPath, manifest.committedBytes);
    spoolFiles.chmodPrivateDirectory(directory);
    spoolFiles.chmodPrivateFile(pcmPath);
    return new NodeTurnSpool(directory, manifest, spoolFiles);
  }

  public snapshotManifest(): TurnSpoolManifest {
    return { ...this.manifest };
  }

  public setCaptureGeneration(generation: number): void {
    this.assertOpen();
    if (!Number.isSafeInteger(generation) || generation < this.manifest.captureGeneration)
      throw new Error('Voice spool capture generation must be monotonic.');
    this.manifest.captureGeneration = generation;
    this.publishManifest();
  }

  public markUtteranceStart(byteOffset: number): void {
    this.assertOpen();
    if (!Number.isSafeInteger(byteOffset) || byteOffset < 0)
      throw new Error('Voice spool utterance start must be a non-negative integer.');
    if (byteOffset % PCM_BYTES_PER_SAMPLE !== 0)
      throw new Error('Voice spool utterance start must contain complete samples.');
    if (byteOffset > this.manifest.committedBytes)
      throw new Error('Voice spool utterance start exceeds committed length.');
    if (this.manifest.utteranceStartByte !== undefined) {
      if (this.manifest.utteranceStartByte !== byteOffset)
        throw new Error('Voice spool utterance start is already set.');
      return;
    }
    this.manifest.utteranceStartByte = byteOffset;
    this.publishManifest();
  }

  public append(pcm: Uint8Array): void {
    this.assertOpen();
    if (pcm.length === 0) return;
    if (pcm.length % PCM_BYTES_PER_SAMPLE !== 0)
      throw new Error('Voice spool PCM must contain complete 16-bit samples.');
    this.files.appendPrivateDurable(this.pcmPath, pcm);
    this.manifest.committedBytes += pcm.length;
    this.publishManifest();
  }

  public recordGap(): void {
    this.assertOpen();
    this.manifest.gapCount += 1;
    this.publishManifest();
  }

  public createSnapshot(): TurnSnapshot {
    this.assertOpen();
    this.manifest.revision += 1;
    const pcm = this.readCommittedPcm();
    const utterancePcm = pcm.subarray(this.manifest.utteranceStartByte ?? 0);
    const wavPath = this.files.join(this.directory, SNAPSHOT_DIRECTORY, `revision-${this.manifest.revision}.wav`);
    this.files.writePrivateFile(wavPath, encodePcm16Wav(utterancePcm));
    this.publishManifest();
    return { revision: this.manifest.revision, wavPath, pcmBytes: utterancePcm.length };
  }

  public getSnapshot(revision: number): TurnSnapshot {
    this.assertOpen();
    if (!Number.isSafeInteger(revision) || revision <= 0 || revision !== this.manifest.revision)
      throw new Error('Voice spool snapshot revision is invalid.');
    const wavPath = this.files.join(this.directory, SNAPSHOT_DIRECTORY, `revision-${revision}.wav`);
    if (!this.files.statFile(wavPath).isFile) throw new Error('Voice spool snapshot is unavailable.');
    return {
      revision,
      wavPath,
      pcmBytes: this.manifest.committedBytes - (this.manifest.utteranceStartByte ?? 0),
    };
  }

  public acknowledge(revision: number, outcome: 'committed' | 'discarded'): void {
    this.assertOpen();
    if (!Number.isSafeInteger(revision) || revision <= 0 || revision !== this.manifest.revision)
      throw new Error('Voice spool acknowledgement revision is invalid.');
    if (this.manifest.acknowledgedRevision !== undefined) {
      if (this.manifest.acknowledgedRevision !== revision || this.manifest.acknowledgedOutcome !== outcome)
        throw new Error('Voice spool acknowledgement conflicts with the durable outcome.');
      return;
    }
    this.manifest.acknowledgedRevision = revision;
    this.manifest.acknowledgedOutcome = outcome;
    this.publishManifest();
  }

  public readCommittedPcm(): Uint8Array {
    this.assertOpen();
    const pcm = this.files.readBytes(this.pcmPath);
    if (pcm.length < this.manifest.committedBytes) throw new Error('Voice spool PCM lost committed bytes.');
    return pcm.subarray(0, this.manifest.committedBytes);
  }

  public close(): void {
    this.closed = true;
  }

  public remove(): void {
    this.closed = true;
    this.files.removeDirectory(this.directory);
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('Voice spool is closed.');
  }

  private publishManifest(): void {
    this.files.writePrivateAtomic(this.manifestPath, `${JSON.stringify(this.manifest)}\n`);
  }
}
