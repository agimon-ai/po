import { MAX_OUTPUT_BYTES } from '../../constants/runnerLogApi';
import type { OutputPart } from '../../types/logTail';
import { fileGeneration, type SealedOutput } from '../logFile';
import {
  emitRunnerWarning,
  requireRunnerHostPlatform,
  type RunnerHostPlatform,
  type RunnerLocalFileHandle as PoLocalFileHandle,
} from '../runnerPlatform';
/** LF is a byte boundary even when UTF-8 code points span reads. */
export function createLineFramer(from: number, limit = MAX_OUTPUT_BYTES) {
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let offset = from;
  let pending = '';
  let retained = 0;
  let discarding = false;
  return {
    push(bytes: Uint8Array, start: number, ended: boolean) {
      const lines: string[] = [];
      let truncated = false;
      const emit = (through: number): void => {
        // When cutting a byte prefix, discard the decoder's incomplete code point.
        const remaining = decoder.decode();
        lines.push(pending + (discarding ? '' : remaining));
        truncated ||= discarding;
        pending = '';
        retained = 0;
        discarding = false;
        offset = through;
      };
      let position = 0;
      while (position < bytes.length) {
        const newline = bytes.indexOf(0x0a, position);
        const end = newline < 0 ? bytes.length : newline;
        const keep = Math.min(end - position, limit - retained);
        if (keep > 0) pending += decoder.decode(bytes.subarray(position, position + keep), { stream: true });
        retained += keep;
        discarding ||= keep < end - position;
        if (newline < 0) break;
        position = newline + 1;
        emit(start + position);
      }
      if (ended && (retained > 0 || discarding)) emit(start + bytes.length);
      return { lines, offset, ...(truncated ? { truncated: true } : {}) };
    },
  };
}

export function isMissing(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === 'ENOENT';
}

async function canonicalOutput(file: string, logsDir: string, host: RunnerHostPlatform): Promise<string> {
  const localFiles = host.hostRuntime.localFiles;
  if (!localFiles) throw new Error('canonicalOutput requires hostRuntime.localFiles.');
  const [root, output] = await Promise.all([localFiles.realpath(logsDir), localFiles.realpath(file)]);
  if (!output.startsWith(`${root}${host.path.sep}`)) throw new Error('Output left its session directory.');
  return output;
}

/** Open only regular files, never following a final symlink or waiting on a special file. */
export async function openOutput(
  file: string,
  logsDir?: string,
  platform?: RunnerHostPlatform,
): Promise<PoLocalFileHandle> {
  const host = requireRunnerHostPlatform(platform, 'openOutput');
  const localFiles = host.hostRuntime.localFiles;
  if (!localFiles?.openNoFollow || !localFiles.lstatBigInt) {
    throw new Error('openOutput requires hostRuntime.localFiles.openNoFollow and lstatBigInt.');
  }
  const target = logsDir === undefined ? file : await canonicalOutput(file, logsDir, host);
  const handle = await localFiles.openNoFollow(target);
  try {
    if (!handle.statBigInt) throw new Error('openOutput requires handle.statBigInt.');
    const stat = await handle.statBigInt();
    if (!stat.isFile()) throw new Error('Runner output is not a regular file.');
    if (logsDir !== undefined) {
      const named = await localFiles.lstatBigInt(file);
      if ((await canonicalOutput(file, logsDir, host)) !== target || fileGeneration(named) !== fileGeneration(stat)) {
        // The path changed during open; retry the new generation on the next pull.
        if (!named.isFile()) throw new Error('Runner output is not a regular file.');
        throw Object.assign(new Error('Runner output changed during open.'), { code: 'ENOENT' });
      }
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** One descriptor, one stat and a bounded positional read of that descriptor per pull. */
export class OutputCursor {
  private handle: PoLocalFileHandle | undefined;
  private size = 0;
  constructor(
    private readonly file: string,
    private readonly logsDir: string,
    private offset: number,
    private generation?: string,
    private readonly platform?: RunnerHostPlatform,
  ) {}

  async read(): Promise<OutputPart> {
    const host = requireRunnerHostPlatform(this.platform, 'OutputCursor');
    const localFiles = host.hostRuntime.localFiles;
    if (!localFiles?.lstatBigInt) throw new Error('OutputCursor requires hostRuntime.localFiles.lstatBigInt.');
    try {
      const named = await localFiles.lstatBigInt(this.file);
      if (!named.isFile()) throw new Error('Runner output is not a regular file.');
      if (this.handle === undefined || fileGeneration(named) !== this.generation) {
        await this.close();
        this.handle = await openOutput(this.file, this.logsDir, host);
      }
      if (!this.handle.statBigInt) throw new Error('OutputCursor requires handle.statBigInt.');
      const stat = await this.handle.statBigInt();
      const generation = fileGeneration(stat);
      const size = Number(stat.size);
      const reset =
        this.offset > size || size < this.size || (this.generation !== undefined && generation !== this.generation);
      const start = reset ? 0 : this.offset;
      const buffer = new Uint8Array(Math.min(size - start, MAX_OUTPUT_BYTES));
      const count = buffer.length === 0 ? 0 : (await this.handle.read(buffer, 0, buffer.length, start)).bytesRead;
      const offset = start + count;
      this.offset = offset;
      this.generation = generation;
      this.size = size;
      return {
        bytes: buffer.subarray(0, count),
        start,
        offset,
        generation,
        reset,
        exists: true,
        hasMore: offset < size,
        size,
      };
    } catch (error) {
      if (!isMissing(error)) throw error;
      await this.close();
      return {
        bytes: new Uint8Array(0),
        start: this.offset,
        offset: this.offset,
        generation: this.generation,
        reset: false,
        exists: false,
        hasMore: false,
        size: 0,
      };
    }
  }

  async close(): Promise<void> {
    const handle = this.handle;
    this.handle = undefined;
    await handle?.close();
  }
}

export function isSealed(
  part: Pick<OutputPart, 'exists' | 'size' | 'generation'>,
  seal: SealedOutput | undefined,
): boolean {
  return (
    part.exists &&
    seal !== undefined &&
    seal.bytes === part.size &&
    (seal.generation === undefined || seal.generation === part.generation)
  );
}

/** Mux sinks append until rotation replaces the inode. Cache raw bytes so split UTF-8 is decoded afresh. */
export function createMuxTail(file: string, maxBytes: number, backend: string, platform?: RunnerHostPlatform) {
  let cached: { generation: string; size: number; modified: bigint; bytes: Uint8Array; text: string } | undefined;
  return async (): Promise<string> => {
    const host = requireRunnerHostPlatform(platform, 'createMuxTail');
    const localFiles = host.hostRuntime.localFiles;
    if (!localFiles?.openNoFollow || !localFiles.statBigInt) {
      throw new Error('createMuxTail requires hostRuntime.localFiles.openNoFollow and statBigInt.');
    }
    let handle: PoLocalFileHandle | undefined;
    try {
      const previous = cached;
      if (previous) {
        const named = await localFiles.statBigInt(file);
        if (
          Number(named.size) === previous.size &&
          named.mtimeNs === previous.modified &&
          fileGeneration(named) === previous.generation
        )
          return previous.text;
      }
      handle = await localFiles.openNoFollow(file);
      if (!handle.statBigInt) throw new Error('createMuxTail requires handle.statBigInt.');
      const stat = await handle.statBigInt();
      if (!stat.isFile()) throw new Error('Runner output is not a regular file.');
      const generation = fileGeneration(stat);
      const size = Number(stat.size);
      const start = Math.max(0, size - maxBytes);
      const bytes = new Uint8Array(size - start);
      let offset = 0;
      if (previous && generation === previous.generation && size > previous.size && start < previous.size) {
        offset = previous.size - start;
        bytes.set(previous.bytes.subarray(previous.bytes.length - offset));
      }
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, start + offset);
        if (!bytesRead) return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(0, offset));
        offset += bytesRead;
      }
      const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
      cached = { generation, size, modified: stat.mtimeNs, bytes, text };
      return text;
    } catch (error) {
      cached = undefined;
      if (!isMissing(error))
        emitRunnerWarning(
          host,
          `Could not read ${backend} log ${file}: ${error instanceof Error ? error.message : String(error)}`,
        );
      return '';
    } finally {
      await handle?.close();
    }
  };
}
