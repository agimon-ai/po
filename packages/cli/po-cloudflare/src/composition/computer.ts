import {
  err,
  ExecutionError,
  ok,
  type Result,
  type Shell,
  type ShellExecOptions,
  type ShellExecResult,
} from '@agimon-ai/po-agent/env';
// The session's Linux container (Cloudflare Computer), behind PO_CLOUD_COMPUTER. Files stay in the object's SQLite
// (Computer's Workspace store under `/workspace`); the container mounts them and runs the session's `po/shell`
// commands. It starts with the first command, stops five minutes after the last one ends or two hours after it
// started, and its time is prepaid to the session's account. Nothing here imports the Workers runtime, so the
// session object passes in Computer's runtime and the container's stop.
import { outboundHostRefusal } from '@agimon-ai/po-web-security/outboundHost';

import { DoDeadlines } from './doDeadlines';
import type { ComputerUsageAccount } from './usageQuota';

type Context = Parameters<Shell['exec']>[2];

export const COMPUTER_IDLE_MS = 5 * 60_000;
export const COMPUTER_MAX_RUN_MS = 2 * 60 * 60_000;
const RENEW_MS = 30_000;
const STATE_KEY = 'po-computer';
/**
 * Every outbound HTTPS request from the container goes through Po's gateway, re-signed by the CA the platform places in
 * the container. computerd starts commands with a bare environment, so each command is told to trust that file. It is
 * read at each command's start, because the platform may replace it after the container boots.
 */
const PLATFORM_CA = '/etc/cloudflare/certs/cloudflare-containers-ca.crt';
export const GATEWAY_TRUST_ENV: Readonly<Record<string, string>> = {
  SSL_CERT_FILE: PLATFORM_CA,
  CURL_CA_BUNDLE: PLATFORM_CA,
  GIT_SSL_CAINFO: PLATFORM_CA,
  NODE_EXTRA_CA_CERTS: PLATFORM_CA,
  REQUESTS_CA_BUNDLE: PLATFORM_CA,
};

/** What a log line may carry: counts, durations and host names, never commands, environment values or output. */
export type ComputerLogEvent = Readonly<Record<string, string | number>>;

/** One event of a running command, as Computer's runtime streams it with utf8 encoding. */
type ComputerEvent =
  | { readonly name: 'stdout' | 'stderr'; readonly value: string }
  | { readonly name: 'exit'; readonly code: number };

interface ComputerExecHandle extends ReadableStream<ComputerEvent> {
  kill(signal?: 'SIGKILL'): Promise<void>;
}

/** The part of Computer's `Workspace.runtime` the shell uses. */
export interface ComputerRuntime {
  exec(
    source: string,
    options: { encoding: 'utf8'; cwd?: string; env?: Record<string, string>; timeoutMs?: number },
  ): Promise<ComputerExecHandle>;
}
interface ComputerState {
  /** When the running container started; absent while none runs. */
  readonly startedAt?: number;
  /** Container time is paid up to here. */
  readonly chargedUntil: number;
  readonly lastEnd: number;
  readonly active?: boolean;
  readonly stopping?: boolean;
  readonly generation?: string;
  readonly pending?: { readonly id: string; readonly until: number };
}

type Command = string | readonly string[];
export interface ComputerLease {
  readonly runId: string;
  readonly leaseGeneration: number;
  heartbeat(): Promise<boolean>;
  output(stream: 'stdout' | 'stderr', text: string): Promise<void>;
  finish(exitCode: number): Promise<void>;
  fail(cancelled: boolean): Promise<void>;
}
export interface ComputerSupervisor {
  authorizeCommand(command: Command, cwd: string, source: 'workflow' | 'edge-bash' | 'shell'): boolean;
  begin(command: Command, cwd: string): Promise<ComputerLease>;
}
export interface SessionComputerOptions {
  readonly supervisor: ComputerSupervisor;
  readonly syncWorkspace?: () => Promise<void>;
  readonly runtime: ComputerRuntime;
  /** Closes the connection to computerd; the next command reconnects. */
  readonly disconnect: () => Promise<void>;
  /** Stops the container, if one runs. */
  readonly destroy: () => Promise<void>;
  readonly storage: Pick<DurableObjectStorage, 'get' | 'put' | 'transaction'>;
  readonly account: ComputerUsageAccount;
  readonly log: (event: ComputerLogEvent) => void;
  readonly now?: () => number;
}

const quote = (argument: string) => `'${argument.replaceAll("'", `'\\''`)}'`;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** `po/shell` over the session's container: one command at a time, output streamed, killed on abort or timeout. */
export class SessionComputer implements Shell {
  readonly #deadlines: DoDeadlines;
  readonly #options: SessionComputerOptions;
  readonly #now: () => number;
  #queue: Promise<unknown> = Promise.resolve();
  #running: { generation: string; lease: ComputerLease; stopped(): boolean; kill(): void } | undefined;
  #lifecycle: Promise<unknown> = Promise.resolve();

  #exclusive<T>(action: () => Promise<T>): Promise<T> {
    const result = this.#lifecycle.then(action);
    // Keep later cleanup available after an operation fails; the caller still receives the error.
    this.#lifecycle = result.catch(() => undefined);
    return result;
  }

  constructor(options: SessionComputerOptions) {
    this.#options = options;
    this.#deadlines = new DoDeadlines(options.storage);
    this.#now = options.now ?? Date.now;
  }

  authorizeCommand(command: string, cwd: string, source: 'workflow' | 'edge-bash'): boolean {
    return this.#options.supervisor.authorizeCommand(command, cwd, source) === true;
  }
  exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const run = this.#queue.then(() => this.#run(command, options ?? {}, context));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /** Kills the running command; the container itself stays for the session object to stop. */
  async cleanup(): Promise<void> {
    this.#running?.kill();
  }

  async #state(): Promise<ComputerState> {
    return (await this.#options.storage.get<ComputerState>(STATE_KEY)) ?? { chargedUntil: 0, lastEnd: 0 };
  }

  /** Persist the retry identity before crossing the account RPC boundary. */
  async #reserve(state: ComputerState, until: number): Promise<ComputerState | string> {
    const pending = state.pending ?? { id: crypto.randomUUID(), until };
    await this.#options.storage.put(STATE_KEY, { ...state, pending });
    const result = await this.#options.account.reserve(pending.id, pending.until);
    if (!result.ok || result.paidUntil <= this.#now()) {
      if (result.reason === 'slot')
        return `${result.open} of ${result.openLimit} containers are already running on this account. Try again once one stops.`;
      return `The daily container allowance is used up (${result.limit} seconds a day). It resets at midnight UTC.`;
    }
    const next: ComputerState = { ...state, pending: undefined, chargedUntil: result.paidUntil };
    await this.#options.storage.put(STATE_KEY, next);
    this.#options.log({
      event: 'computer.charged',
      seconds: Math.max(0, Math.ceil((result.paidUntil - Math.max(state.chargedUntil, this.#now())) / 1000)),
    });
    return next;
  }

  async #arm(state: ComputerState): Promise<void> {
    if (state.startedAt === undefined) return;
    await this.#deadlines.set(
      'computer',
      Math.min(
        state.startedAt + COMPUTER_MAX_RUN_MS,
        state.chargedUntil,
        state.active ? this.#now() + RENEW_MS : state.lastEnd + COMPUTER_IDLE_MS,
      ),
    );
  }

  async #run(
    command: string | readonly string[],
    options: ShellExecOptions,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const aborted = () =>
      err<ShellExecResult, ExecutionError>(
        new ExecutionError({ code: 'aborted', message: 'The command was stopped.' }),
      );
    if (context.abortSignal?.aborted) return aborted();
    const cwd = options.cwd ?? '/workspace';
    const snapshot = typeof command === 'string' ? command : [...command];
    const supervisor = this.#options.supervisor;
    if (
      typeof cwd !== 'string' ||
      (typeof snapshot !== 'string' && !snapshot.every((argument) => typeof argument === 'string')) ||
      supervisor.authorizeCommand(snapshot, cwd, 'shell') !== true ||
      (options.env && Object.keys(options.env).length)
    )
      return err(
        new ExecutionError({
          code: 'spawn_error',
          message: '403: This operation is not approved for the session container.',
        }),
      );
    let lease: ComputerLease;
    try {
      lease = await supervisor.begin(snapshot, cwd);
    } catch {
      return err(
        new ExecutionError({ code: 'spawn_error', message: 'The operation could not acquire an approved run lease.' }),
      );
    }
    let result: Result<ShellExecResult, ExecutionError>;
    try {
      result = await this.#execute(snapshot, cwd, options, context, lease);
    } catch (error) {
      await lease.fail(Boolean(context.abortSignal?.aborted));
      throw error;
    }
    if (result.ok) await lease.finish(result.value.exitCode);
    else await lease.fail(result.error.code === 'aborted' || result.error.code === 'timeout');
    return result;
  }

  async #execute(
    command: Command,
    cwd: string,
    options: ShellExecOptions,
    context: Context,
    lease: ComputerLease,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const started = this.#now();
    const generation = crypto.randomUUID();
    const refusal = await this.#exclusive(async () => {
      let state = await this.#state();
      // Commands are serialized. Any previous active generation lost its stream owner.
      if (state.active || state.stopping || state.pending) {
        await this.#stop('orphan');
        state = await this.#state();
      }
      if (
        state.startedAt !== undefined &&
        (started >= state.startedAt + COMPUTER_MAX_RUN_MS || started >= state.chargedUntil)
      ) {
        await this.#stop('limit');
        state = await this.#state();
      }
      // Arm before any RPC or container boot. Failed admission cannot leave an unbounded container.
      await this.#deadlines.set(
        'computer',
        Math.min(
          state.chargedUntil > started ? state.chargedUntil : started + COMPUTER_IDLE_MS,
          (state.startedAt ?? started) + COMPUTER_MAX_RUN_MS,
        ),
      );
      const reserved = await this.#reserve(
        state,
        Math.min(started + COMPUTER_IDLE_MS, (state.startedAt ?? started) + COMPUTER_MAX_RUN_MS),
      );
      if (typeof reserved === 'string') {
        await this.#stop('allowance');
        return reserved;
      }
      const next = { ...reserved, startedAt: state.startedAt ?? started, active: true, generation };
      await this.#options.storage.put(STATE_KEY, next);
      await this.#arm(next);
      return undefined;
    });
    if (refusal) return err(new ExecutionError({ code: 'spawn_error', message: refusal }));
    const source = typeof command === 'string' ? command : command.map(quote).join(' ');
    let timedOut = false;
    let stopped = false;
    let exitCode: number | undefined;
    let handle: ComputerExecHandle | undefined;
    const kill = () => {
      stopped = true;
      // The command may already have ended; a late kill has nothing left to stop.
      handle?.kill('SIGKILL').catch(() => this.#options.log({ event: 'computer.kill_failed' }));
    };
    const timer =
      options.timeout === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            kill();
          }, options.timeout * 1000);
    context.abortSignal?.addEventListener('abort', kill, { once: true });
    this.#running = { generation, lease, stopped: () => stopped, kill };
    try {
      if (context.abortSignal?.aborted)
        return err(new ExecutionError({ code: 'aborted', message: 'The command was stopped.' }));
      // Admission and orphan cleanup cross RPC boundaries. Recheck the host grant before spawning.
      if (this.#options.supervisor.authorizeCommand(command, cwd, 'shell') !== true)
        return err(new ExecutionError({ code: 'aborted', message: 'The session container approval expired.' }));
      const running = await this.#options.runtime.exec(source, {
        encoding: 'utf8',
        cwd,
        env: { ...GATEWAY_TRUST_ENV },
        ...(options.timeout === undefined ? {} : { timeoutMs: options.timeout * 1000 }),
      });
      handle = running;
      if (stopped || context.abortSignal?.aborted) kill();
      const reader = running.getReader();
      for (let next = await reader.read(); !next.done; next = await reader.read()) {
        const event = next.value;
        if (event.name === 'exit') exitCode = event.code;
        else if (!stopped) {
          await lease.output(event.name, event.value);
          if (!stopped) options.onOutput?.(event.value, context, { stream: event.name });
        }
      }
    } catch (error) {
      // A kill from a timeout or an abort ends the stream with an error; the checks after `finally` report those.
      exitCode = undefined;
      if (!stopped && !context.abortSignal?.aborted)
        return err(
          new ExecutionError({
            code: 'spawn_error',
            message: `The container could not run the command: ${message(error)}`,
          }),
        );
    } finally {
      clearTimeout(timer);
      context.abortSignal?.removeEventListener('abort', kill);
      try {
        await this.#exclusive(() => {
          this.#running = undefined;
          return this.#ended(started, stopped ? undefined : exitCode, generation);
        });
      } finally {
        await this.#options.syncWorkspace?.();
      }
    }
    if (context.abortSignal?.aborted)
      return err(new ExecutionError({ code: 'aborted', message: 'The command was stopped.' }));
    if (timedOut)
      return err(
        new ExecutionError({ code: 'timeout', message: `The command timed out after ${options.timeout} seconds.` }),
      );
    if (stopped) return err(new ExecutionError({ code: 'aborted', message: 'The container was stopped.' }));
    if (exitCode === undefined)
      return err(new ExecutionError({ code: 'unknown', message: 'The command ended without an exit code.' }));
    return ok({ exitCode });
  }

  /** Extend the paid idle window only while this command still owns the running generation. */
  async #ended(started: number, exitCode: number | undefined, generation: string): Promise<void> {
    const at = this.#now();
    const state = await this.#state();
    if (state.startedAt === undefined || state.generation !== generation) return;
    if (exitCode === undefined) return this.#stop('interrupted');
    if (at >= state.startedAt + COMPUTER_MAX_RUN_MS || at > state.chargedUntil) {
      await this.#stop('limit');
      return;
    }
    try {
      const next = await this.#reserve(state, Math.min(at + COMPUTER_IDLE_MS, state.startedAt + COMPUTER_MAX_RUN_MS));
      if (typeof next === 'string') await this.#stop('allowance');
      else {
        const idle = { ...next, lastEnd: at, active: false };
        await this.#options.storage.put(STATE_KEY, idle);
        await this.#arm(idle);
      }
    } catch (error) {
      await this.#stop('metering-error');
      throw error;
    }
    this.#options.log({ event: 'computer.command', ms: at - started, exit: exitCode ?? -1 });
  }

  /** Renew only while the stream owner is present, and never run past the paid or hard deadline. */
  alarm(): Promise<void> {
    return this.#exclusive(async () => {
      const slot = await this.#deadlines.get('computer');
      const stop = (reason: string) => this.#stop(reason, slot?.gen ?? null);
      const state = await this.#state();
      if (
        state.stopping ||
        state.pending ||
        (state.active && (!this.#running || this.#running.generation !== state.generation))
      )
        return stop('orphan');
      if (state.startedAt === undefined) {
        if (slot) await this.#deadlines.clearIfGen('computer', slot.gen);
        return;
      }
      const at = this.#now();
      if (at >= state.startedAt + COMPUTER_MAX_RUN_MS) return stop('limit');
      if (!state.active && at >= state.lastEnd + COMPUTER_IDLE_MS) return stop('idle');
      if (at > state.chargedUntil) return stop('unpaid');
      if (state.active || at >= state.chargedUntil) {
        try {
          if (state.active && (this.#running?.stopped() || !(await this.#running?.lease.heartbeat())))
            return stop('cancelled');
          const next = await this.#reserve(
            state,
            Math.min(
              state.active ? at + COMPUTER_IDLE_MS : state.lastEnd + COMPUTER_IDLE_MS,
              state.startedAt + COMPUTER_MAX_RUN_MS,
            ),
          );
          if (typeof next === 'string') return stop('allowance');
          return this.#arm(next);
        } catch (error) {
          await stop('metering-error');
          throw error;
        }
      }
      await this.#arm(state);
    });
  }

  stop(reason: string): Promise<void> {
    return this.#exclusive(() => this.#stop(reason));
  }

  async #stop(reason: string, captured?: number | null): Promise<void> {
    const gen = captured === undefined ? (await this.#deadlines.get('computer'))?.gen : captured;
    this.#running?.kill();
    const state = await this.#state();
    // Fence the command, but retain the stop deadline until destruction succeeds so an alarm retry can finish it.
    await this.#options.storage.put(STATE_KEY, { ...state, generation: undefined, active: false, stopping: true });
    try {
      await this.#options.disconnect();
    } finally {
      await this.#options.destroy();
    }
    await this.#options.account.slot(false);
    if (reason === 'orphan') await this.#options.syncWorkspace?.();
    await this.#options.storage.put(STATE_KEY, { chargedUntil: state.chargedUntil, lastEnd: state.lastEnd });
    if (gen != null) await this.#deadlines.clearIfGen('computer', gen);
    if (state.startedAt !== undefined)
      this.#options.log({ event: 'computer.stopped', reason, ms: this.#now() - state.startedAt });
  }
}

/**
 * The container's outbound HTTP gateway: every request, redirects included, is checked against Po's outbound policy
 * before it leaves, and credentials headers are dropped. A redirect goes back to the client unfollowed, so its next
 * hop comes through here and is checked too.
 */
export function createComputerEgress(
  blockedHosts: readonly string[],
  log: (event: ComputerLogEvent) => void,
  upstream: typeof fetch = fetch,
): { fetch(request: Request): Promise<Response> } {
  return {
    async fetch(request) {
      const refusal = outboundHostRefusal(request.url, { protocols: ['https:', 'http:'], blockedHosts });
      if (refusal) {
        log({ event: 'computer.egress_refused', host: URL.canParse(request.url) ? new URL(request.url).hostname : '' });
        return new Response(`${refusal}\n`, { status: 403 });
      }
      const headers = new Headers(request.headers);
      headers.delete('authorization');
      headers.delete('proxy-authorization');
      return upstream(new Request(request, { headers, redirect: 'manual' }));
    },
  };
}
