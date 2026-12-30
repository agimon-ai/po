import { BACKGROUND_CONTEXT, getOrThrow } from '@agimon-ai/po-core/platform';
import { Bytes, Effect } from 'effect';

import {
  DEFAULT_RTK_TIMEOUT_MS,
  EXECUTABLE_MODE,
  OUTPUT_BUFFER_FACTOR,
  RTK_BINARY_ENV,
  RTK_KILL_WAIT_MS,
  RTK_STDIN_MAX_BYTES,
  SHELL_CONTROL_PATTERN,
  SIMPLE_TOKEN_PATTERN,
} from '../../constants/rtkProcessor';
import {
  type IRtkProcessor,
  RTK_FAILED_WARNING,
  RTK_OVERSIZED_WARNING,
  RTK_TIMEOUT_WARNING,
  RTK_UNAVAILABLE_WARNING,
  type RtkFilter,
  type RtkProcessRequest,
  type RtkProcessResult,
} from '../../types/rtkProcessor';
import type { RunnerSettings } from '../../types/runnerSettings';
import { getResultMaxBytes } from '../runnerConfig';
import type { RunnerEffects } from '../runnerEffects';
import { emitRunnerWarning } from '../runnerPlatform';

const GIT_DIFF_INCOMPATIBLE_OPTIONS = [
  '-s',
  '-z',
  '--raw',
  '--numstat',
  '--shortstat',
  '--stat',
  '--dirstat',
  '--dirstat-by-file',
  '--summary',
  '--compact-summary',
  '--name-only',
  '--name-status',
  '--check',
  '--binary',
  '--word-diff',
  '--word-diff-regex',
  '--color',
  '--color-words',
  '--color-moved',
  '--color-moved-ws',
  '--line-prefix',
  '--no-patch',
  '--patch-with-raw',
  '--patch-with-stat',
  '--ext-diff',
  '--textconv',
  '--quiet',
  '--submodule',
] as const;
const STRUCTURED_SEARCH_INCOMPATIBLE_OPTIONS = [
  '--json',
  '--null',
  '--null-data',
  '--color',
  '--colour',
  '--after-context',
  '--before-context',
  '--context',
  '--no-filename',
  '--no-line-number',
  '--heading',
] as const;
const PACKAGE_BY_PLATFORM: Readonly<Record<string, string>> = {
  'darwin-arm64': '@agimon-ai/po-runner-rtk-darwin-arm64',
  'darwin-x64': '@agimon-ai/po-runner-rtk-darwin-x64',
  'linux-arm64': '@agimon-ai/po-runner-rtk-linux-arm64',
  'linux-x64': '@agimon-ai/po-runner-rtk-linux-x64',
};

type BinaryResolver = () => string | undefined;

export class RtkProcessor implements IRtkProcessor {
  /**
   * Latched once a binary proves unrunnable on this host.
   *
   * A glibc build installed on a musl host satisfies os and cpu, so it
   * resolves and then fails to exec. Without this the same poed spawn is
   * paid on every command, and each one is reported as a processing failure
   * rather than the absence it actually is.
   */
  private unrunnable = false;

  constructor(
    private readonly resolveBinary?: BinaryResolver,
    private readonly timeoutMs = DEFAULT_RTK_TIMEOUT_MS,
    private readonly env: Readonly<Record<string, string | undefined>> = {},
    private readonly settings?: RunnerSettings,
    private readonly platform?: import('../runnerPlatform').RunnerHostPlatform,
    private readonly effects?: RunnerEffects,
  ) {}

  async process(request: RtkProcessRequest): Promise<RtkProcessResult> {
    const filter = classifyRtkFilter(request.command);
    if (!filter) return { kind: 'skipped' };

    const host = this.platform;
    if (!host) return { kind: 'fallback', warning: RTK_UNAVAILABLE_WARNING };

    let inputBytes: number;
    try {
      const info = host.fs.statInfo
        ? await host.fs.statInfo(request.logPath, BACKGROUND_CONTEXT)
        : await host.fs.fileInfo(request.logPath, BACKGROUND_CONTEXT);
      if (!info.ok) return { kind: 'fallback', warning: RTK_FAILED_WARNING };
      inputBytes = info.value.size;
    } catch {
      return { kind: 'fallback', warning: RTK_FAILED_WARNING };
    }
    if (inputBytes > RTK_STDIN_MAX_BYTES) return { kind: 'fallback', warning: RTK_OVERSIZED_WARNING };

    if (this.unrunnable) return { kind: 'fallback', warning: RTK_UNAVAILABLE_WARNING };

    let binary: string | undefined;
    try {
      binary = this.resolveBinary ? this.resolveBinary() : bundledBinary(this.env, host);
      if (!binary) return { kind: 'fallback', warning: RTK_UNAVAILABLE_WARNING };
      const mode = host.hostProcess.fileMode ? await host.hostProcess.fileMode(binary) : undefined;
      if (mode !== undefined && (mode & 0o111) === 0) {
        if (host.hostProcess.setFileMode) await host.hostProcess.setFileMode(binary, EXECUTABLE_MODE);
        else if (host.fs.setMode) getOrThrow(await host.fs.setMode(binary, EXECUTABLE_MODE, BACKGROUND_CONTEXT));
      }
    } catch {
      return { kind: 'fallback', warning: RTK_UNAVAILABLE_WARNING };
    }

    return this.pipe(host, binary, filter, request.logPath, inputBytes);
  }

  private pipe(
    host: import('../runnerPlatform').RunnerHostPlatform,
    binary: string,
    filter: RtkFilter,
    logPath: string,
    inputBytes: number,
  ): Promise<RtkProcessResult> {
    const spawnExtended = host.hostRuntime.spawnExtendedProcess;
    if (!spawnExtended) return Promise.resolve({ kind: 'fallback', warning: RTK_UNAVAILABLE_WARNING });
    const effects = this.effects;
    if (!effects) return Promise.reject(new Error('RtkProcessor requires a Runner scope.'));
    return effects.run(
      Effect.callback<RtkProcessResult>((resume) => {
        let child: import('../runnerPlatform').RunnerExtendedRawProcess;
        try {
          child = spawnExtended(binary, ['pipe', '-f', filter], { stdio: ['pipe', 'pipe', 'pipe'], env: this.env });
        } catch {
          this.unrunnable = true;
          resume(Effect.succeed({ kind: 'fallback', warning: RTK_UNAVAILABLE_WARNING }));
          return;
        }

        const outputLimit = getResultMaxBytes(this.env, this.settings) * OUTPUT_BUFFER_FACTOR;
        let head: Uint8Array = new Uint8Array(0);
        let output: Uint8Array = new Uint8Array(0);
        let outputBytes = 0;
        let newlineCount = 0;
        let lastByte: number | undefined;
        let settled = false;
        let fallbackWarning: string | undefined;
        let killWaitTimer: ReturnType<typeof setTimeout> | undefined;

        const finish = (result: RtkProcessResult): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (killWaitTimer) clearTimeout(killWaitTimer);
          resume(Effect.succeed(result));
        };
        const stop = (warning: string): void => {
          if (settled) return;
          fallbackWarning = warning;
          let killed = false;
          try {
            killed = child.kill('SIGKILL');
          } catch {
            finish({ kind: 'fallback', warning });
            return;
          }
          if (!killed) {
            finish({ kind: 'fallback', warning });
            return;
          }
          killWaitTimer ??= setTimeout(() => finish({ kind: 'fallback', warning }), RTK_KILL_WAIT_MS);
        };
        const timer = setTimeout(() => stop(RTK_TIMEOUT_WARNING), this.timeoutMs);

        child.stdout?.on('data', (chunk: Uint8Array) => {
          outputBytes += chunk.byteLength;
          for (const byte of chunk) if (byte === 0x0a) newlineCount += 1;
          lastByte = chunk.at(-1);
          if (head.byteLength < outputLimit) {
            head = Bytes.concat([head, chunk.subarray(0, outputLimit - head.byteLength)]);
          }
          output = appendTail(output, chunk, outputLimit);
        });
        child.stderr?.resume?.();
        child.once('error', (error: Error & { code?: string }) => {
          // Reaching the process is a precondition, not part of processing, so a
          // failure to start reports absence and is not attempted again.
          if (error.code === 'ENOENT' || error.code === 'EACCES' || error.code === 'ENOEXEC') {
            this.unrunnable = true;
            stop(RTK_UNAVAILABLE_WARNING);
            return;
          }
          stop(RTK_FAILED_WARNING);
        });
        child.stdin?.once('error', () => stop(RTK_FAILED_WARNING));
        child.once('close', (code) => {
          if (fallbackWarning) {
            finish({ kind: 'fallback', warning: fallbackWarning });
            return;
          }
          const processedOutput = decodeUtf8Tail(output);
          if (code !== 0 || (inputBytes > 0 && processedOutput.trim().length === 0)) {
            finish({ kind: 'fallback', warning: RTK_FAILED_WARNING });
            return;
          }
          const lines = newlineCount + (outputBytes > 0 && lastByte !== 0x0a ? 1 : 0);
          finish({
            kind: 'processed',
            result: {
              filter,
              // Only meaningful once the stream outgrew the buffer; below that
              // `output` already starts at byte zero.
              head: outputBytes > output.byteLength ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(head) : '',
              output: processedOutput,
              bytes: outputBytes,
              lines,
            },
          });
        });

        void host.fs.readBinaryFile(logPath, BACKGROUND_CONTEXT).then(
          (read) => {
            if (settled) return;
            if (!read.ok) {
              stop(RTK_FAILED_WARNING);
              return;
            }
            child.stdin?.end(read.value);
          },
          () => stop(RTK_FAILED_WARNING),
        );
        return Effect.sync(() => {
          settled = true;
          clearTimeout(timer);
          if (killWaitTimer) clearTimeout(killWaitTimer);
          try {
            child.kill('SIGKILL');
          } catch {
            // Process may already have exited.
          }
        });
      }),
    );
  }
}

/**
 * Classifies only whitespace-delimited single commands. Shell syntax, expansion,
 * quoting, and globbing are rejected instead of being partially interpreted.
 */
export function classifyRtkFilter(command: string): RtkFilter | undefined {
  if (SHELL_CONTROL_PATTERN.test(command)) return undefined;
  const trimmed = command.trim();
  if (!trimmed) return undefined;
  const tokens = trimmed.split(/[ \t]+/u);
  if (tokens.some((token) => !SIMPLE_TOKEN_PATTERN.test(token))) return undefined;

  if (tokens[0] === 'cargo' && tokens[1] === 'test') {
    if (tokens.includes('--') || tokens.some((token) => token.startsWith('--message-format') || token === '--json')) {
      return undefined;
    }
    return 'cargo-test';
  }
  if (tokens[0] === 'pytest') {
    if (tokens.some((token) => token.startsWith('--json-report'))) return undefined;
    return 'pytest';
  }
  if (tokens[0] === 'git' && tokens[1] === 'diff') {
    if (
      tokens.some((token) =>
        GIT_DIFF_INCOMPATIBLE_OPTIONS.some((option) => token === option || token.startsWith(`${option}=`)),
      )
    ) {
      return undefined;
    }
    return 'git-diff';
  }
  if (tokens[0] === 'grep') {
    if (tokens.length < 4 || incompatibleStructuredSearch(tokens)) return undefined;
    return hasShortOrLongOption(tokens, 'n', '--line-number') && hasShortOrLongOption(tokens, 'H', '--with-filename')
      ? 'grep'
      : undefined;
  }
  if (tokens[0] === 'rg') {
    if (tokens.length < 4 || incompatibleStructuredSearch(tokens) || !tokens.includes('--no-heading')) return undefined;
    return hasShortOrLongOption(tokens, 'n', '--line-number') && hasShortOrLongOption(tokens, 'H', '--with-filename')
      ? 'grep'
      : undefined;
  }
  if (tokens[0] === 'go' && tokens[1] === 'test') {
    let jsonOutput = false;
    for (const token of tokens.slice(2)) {
      if (token === '-json' || token === '-json=true') jsonOutput = true;
      if (token === '-json=false') jsonOutput = false;
    }
    return jsonOutput ? 'go-test' : undefined;
  }
  if (tokens[0] === 'ruff' && tokens[1] === 'check') {
    const jsonOutput = tokens.some(
      (token, index) =>
        token === '--output-format=json' || (token === '--output-format' && tokens[index + 1] === 'json'),
    );
    return jsonOutput ? 'ruff-check' : undefined;
  }
  return undefined;
}

export function rtkPackageForTarget(platform: string, architecture: string): string | undefined {
  const target = `${platform}-${architecture}`;
  const packageName = PACKAGE_BY_PLATFORM[target];
  return packageName;
}

function bundledBinary(
  env: Readonly<Record<string, string | undefined>>,
  host: import('../runnerPlatform').RunnerHostPlatform,
): string | undefined {
  const configured = env[RTK_BINARY_ENV];
  if (configured !== undefined && configured !== '') return configured;
  const { platform, arch = '' } = host.hostProcess;
  const packageName = rtkPackageForTarget(platform, arch);
  if (!packageName)
    emitRunnerWarning(host, `Bundled RTK binary is unavailable for unsupported target ${platform}-${arch}`);
  if (!packageName || !host.moduleLoader) return undefined;
  try {
    const manifest = host.moduleLoader.resolve(`${packageName}/package.json`, new URL(import.meta.url));
    return host.path.join(host.path.dirname(manifest), 'vendor', 'bin', 'rtk');
  } catch {
    return undefined;
  }
}

function appendTail(current: Uint8Array, chunk: Uint8Array, limit: number): Uint8Array {
  if (chunk.byteLength >= limit) return new Uint8Array(chunk.subarray(chunk.byteLength - limit));
  const combined = Bytes.concat([current, chunk]);
  return combined.byteLength > limit ? new Uint8Array(combined.subarray(combined.byteLength - limit)) : combined;
}

function decodeUtf8Tail(output: Uint8Array): string {
  let start = 0;
  while (start < output.byteLength && (output[start]! & 0xc0) === 0x80) start += 1;
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(output.subarray(start));
}
function hasShortOrLongOption(tokens: readonly string[], short: string, long: string): boolean {
  return tokens.some(
    (token) => token === long || (token.startsWith('-') && !token.startsWith('--') && token.slice(1).includes(short)),
  );
}

function incompatibleStructuredSearch(tokens: readonly string[]): boolean {
  return tokens.some(
    (token) =>
      (token.startsWith('-') && !token.startsWith('--') && /[0ABCILNchzZ]/u.test(token.slice(1))) ||
      STRUCTURED_SEARCH_INCOMPATIBLE_OPTIONS.some((option) => token === option || token.startsWith(`${option}=`)),
  );
}
