import { EXIT_OUTPUT_DRAIN_MS, MAX_EXIT_DRAIN_CHARS, SHELL } from '../../constants/spawner';
import type {
  ExitResult,
  ISpawner,
  OutputStream,
  ProcessSignal,
  SpawnedProcess,
  SpawnRequest,
} from '../../types/spawner';
import { requireRunnerHostPlatform, type RunnerHostPlatform } from '../runnerPlatform';

/** Wraps the host's extended process spawner. */
export class NodeSpawner implements ISpawner {
  constructor(private readonly platform?: RunnerHostPlatform) {}

  spawn(request: SpawnRequest): SpawnedProcess {
    const spawnExtended = requireRunnerHostPlatform(this.platform, 'NodeSpawner').hostRuntime.spawnExtendedProcess;
    if (spawnExtended === undefined) {
      throw new Error('NodeSpawner requires hostRuntime.spawnExtendedProcess.');
    }
    const child = spawnExtended(SHELL, ['-c', request.command], {
      cwd: request.cwd,
      env: request.env,
      detached: request.detached,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    let awaitingOutput = false;
    let writing = false;
    let exited: ExitResult | undefined;
    let postExitChars = 0;
    let onWriteSettled: (() => void) | undefined;
    const detachOutput = new Set<() => void>();

    return {
      pid: child.pid,
      onOutput(handler: (chunk: string, stream: OutputStream) => void): void {
        const stdoutDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
        const stderrDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
        const decode = (decoder: TextDecoder, chunk: Uint8Array | string): string =>
          typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
        const stdout = (chunk: Uint8Array) => handler(decode(stdoutDecoder, chunk), 'stdout');
        const stderr = (chunk: Uint8Array) => handler(decode(stderrDecoder, chunk), 'stderr');
        child.stdout?.on('data', stdout);
        child.stderr?.on('data', stderr);
        detachOutput.add(() => {
          child.stdout?.off('data', stdout);
          child.stderr?.off('data', stderr);
        });
      },
      onOutputAwaited(handler) {
        awaitingOutput = true;
        // Readable mode keeps the pipes paused (including when Node tries to
        // resume stdio on exit). Only take another chunk after the write.
        const pipes = [child.stdout, child.stderr] as const;
        const decoders = [
          new TextDecoder('utf-8', { ignoreBOM: true }),
          new TextDecoder('utf-8', { ignoreBOM: true }),
        ] as const;
        let next = 0;
        let detached = false;
        const takeChunk = (): { chunk: string; stream: OutputStream } | undefined => {
          if (detached || postExitChars >= MAX_EXIT_DRAIN_CHARS) return undefined;
          for (const index of [next, 1 - next] as const) {
            const raw = pipes[index]?.read?.() ?? null;
            if (raw === null) continue;
            const chunk = typeof raw === 'string' ? raw : decoders[index].decode(raw, { stream: true });
            next = 1 - index;
            if (exited) postExitChars += chunk.length;
            return { chunk, stream: index === 0 ? 'stdout' : 'stderr' };
          }
          return undefined;
        };
        const drainChunks = async (): Promise<void> => {
          if (detached || writing) return;
          let item = takeChunk();
          if (item === undefined) return;
          writing = true;
          try {
            while (item !== undefined) {
              try {
                await handler(item.chunk, item.stream);
              } catch (error: unknown) {
                child.emit?.('error', error);
              }
              item = takeChunk();
            }
          } finally {
            writing = false;
            onWriteSettled?.();
          }
        };
        const onReadable = (): void => {
          void drainChunks();
        };
        for (const pipe of pipes) pipe?.on('readable', onReadable);
        detachOutput.add(() => {
          detached = true;
          for (const pipe of pipes) pipe?.off('readable', onReadable);
        });
      },
      onExit(handler: (result: ExitResult) => void): void {
        let finished = false;
        let drainTimer: ReturnType<typeof setTimeout> | undefined;
        const finish = (result: ExitResult): void => {
          if (finished) return;
          finished = true;
          onWriteSettled = undefined;
          if (drainTimer) clearTimeout(drainTimer);
          for (const detach of detachOutput) detach();
          detachOutput.clear();
          child.stdout?.destroy?.();
          child.stderr?.destroy?.();
          handler(result);
        };
        let closed: ExitResult | undefined;
        const drain = (): void => {
          if (drainTimer !== undefined) clearTimeout(drainTimer);
          if (finished || writing) return;
          if (closed) finish(closed);
          else if (exited) {
            const result = exited;
            if (postExitChars >= MAX_EXIT_DRAIN_CHARS) {
              finish({ ...result, outputIncomplete: true });
              return;
            }
            drainTimer = setTimeout(() => {
              if (writing) return; // The outstanding write will restart the idle deadline.
              finish(awaitingOutput ? { ...result, outputIncomplete: true } : result);
            }, EXIT_OUTPUT_DRAIN_MS);
          }
        };
        onWriteSettled = drain;
        child.once('exit', (code, signal) => {
          // Descendants can keep inherited pipes open after the command exits.
          // Limit idle drain time, not time spent writing already accepted bytes.
          exited = { code, signal: signal as ProcessSignal | null };
          drain();
        });
        child.once('close', (code, signal) => {
          closed = { code, signal: signal as ProcessSignal | null };
          drain();
        });
      },
      onError(handler: (error: Error) => void): void {
        child.on('error', handler);
      },
      kill(signal?: ProcessSignal): void {
        child.kill(signal as Parameters<typeof child.kill>[0]);
      },
      unref(): void {
        child.unref?.();
      },
    };
  }
}
