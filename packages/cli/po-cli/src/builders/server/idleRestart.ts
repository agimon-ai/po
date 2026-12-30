import { createStandardFileSystem } from '@agimon-ai/po-agent/env';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { BACKGROUND_SERVICE_STATUS, type PoBackgroundWorkSnapshot } from '@agimon-ai/po-core/backgroundWork';
import type { HeadlessHubSession } from '@agimon-ai/po-core/headlessHub';
import { Effect } from 'effect';

import { cliHost, path } from '../../bin/hostBootstrap';
import { runRecoveryBatch } from './sessionRecovery';

const getFs = () =>
  createStandardFileSystem(cliHost.files(), BACKGROUND_CONTEXT, {
    resolvePath: (base, target) => path.resolve(base, target),
  });

/** Superseded package versions held in memory before a restart is pending. */
export const SUPERSEDED_LIMIT = 8;
export const SUPERSEDED_FIFO_CAP = 256;
/** Wait before each idle-restart check; activity never pushes it back. */
export const RESTART_DEBOUNCE_MS = 30_000;
/** Live intent and deliberate recycle state; normal shutdown removes it. */
export const RECYCLE_FILE = 'recycle.json';
/** Named tunnel intent kept across a normal shutdown; the next boot consumes it. */
export const TUNNEL_INTENT_FILE = 'tunnel-intent.json';
/** Present while the Po Cloud relay is on, written the moment it changes, so any restart reconnects it. */
export const RELAY_INTENT_FILE = 'relay-intent.json';
/** Temporary failure: a supervisor restarts the server on the same port and token. */
export const RESTART_EXIT_CODE = 75;

/**
 * Background work a restart would kill, matching po-autostop's gate: runners (open
 * terminals and background commands) and running subagents. Workflow runs are left out,
 * as they are there. Subagents count because a restart ends them mid-run just like a turn.
 * Unlike autostop, a running service (dev server, watcher) blocks too: autostop may end an
 * idle session with its service, but a restart would kill it under a session that stays.
 */
const RESTART_BLOCKING_PROVIDERS: readonly string[] = ['po-runner', 'team-direct-runs', 'po-task'];
const RUNNER_PROVIDER = 'po-runner';
const RUNNER_LIVE_STATUSES: readonly (string | undefined)[] = [undefined, 'running', BACKGROUND_SERVICE_STATUS];

/** True when a session's background-work snapshot holds work a restart would kill; fails closed. */
export function holdsRestart(snapshot: PoBackgroundWorkSnapshot): boolean {
  return backgroundRestartBlocker(snapshot) !== undefined;
}

/** Fixed categories only, never provider messages or item identifiers. */
export function backgroundRestartBlocker(
  snapshot: PoBackgroundWorkSnapshot,
): 'provider_error' | 'runner' | 'team_task' | undefined {
  if (snapshot.errors.some((error) => RESTART_BLOCKING_PROVIDERS.includes(error.provider))) return 'provider_error';
  for (const item of snapshot.items) {
    if (!RESTART_BLOCKING_PROVIDERS.includes(item.provider)) continue;
    if (item.provider !== RUNNER_PROVIDER) return 'team_task';
    if (RUNNER_LIVE_STATUSES.includes(item.status)) return 'runner';
  }
  return undefined;
}

const IDLE_RESTART_NOTICE_INTERVAL_MS = 5 * 60_000;

export function createRestartReporter(notice: (text: string) => void, record: (category: string, age: number) => void) {
  let last: { category: string; age: number } | undefined;
  return {
    report(category: string, age: number) {
      record(category, age);
      if (!last || category !== last.category || age < last.age || age - last.age >= IDLE_RESTART_NOTICE_INTERVAL_MS) {
        last = { category, age };
        notice(`Idle restart blocked: category=${category} pending_age_ms=${String(age)}`);
      }
    },
    reset() {
      last = undefined;
    },
  };
}

/** Revalidate live work and host identity after the asynchronous turn snapshots. */
export async function restartBlocker<T>(
  sessions: () => readonly T[],
  synchronous: (hosts: readonly T[]) => string | undefined,
  active: (host: T) => Promise<boolean>,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const hosts = [...sessions()];
  const blocker = synchronous(hosts);
  if (blocker) return blocker;
  const states = await Promise.all(hosts.map(active));
  signal?.throwIfAborted();
  const current = sessions();
  if (current.length !== hosts.length || current.some((host, index) => host !== hosts[index]))
    return 'sessions_changed';
  return synchronous(current) ?? (states.some(Boolean) ? 'streaming_compacting' : undefined);
}
/** Test-only: lowers the superseded-version limit so e2e tests can force an idle restart. */
export const TEST_IDLE_RESTART_LIMIT_ENV = 'PO_IDLE_RESTART_LIMIT';
/** Test-only: shortens the idle-restart debounce for e2e tests. */
export const TEST_IDLE_RESTART_DEBOUNCE_ENV = 'PO_IDLE_RESTART_DEBOUNCE_MS';

function parseTestOverride(
  environment: Record<string, string | undefined>,
  name: string,
  minimum: number,
): number | undefined {
  const raw = environment[name];
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum)
    throw new Error(`${name} must be an integer of at least ${String(minimum)}; got '${raw}'.`);
  return value;
}

/**
 * Test-only overrides for the idle restart limit and debounce, read from the environment.
 * Production never sets these; an invalid value fails startup rather than being ignored.
 */
export function testIdleRestartOverrides(
  environment: Record<string, string | undefined>,
): Pick<IdleRestartOptions, 'limit' | 'debounceMs'> {
  const limit = parseTestOverride(environment, TEST_IDLE_RESTART_LIMIT_ENV, 1);
  const debounceMs = parseTestOverride(environment, TEST_IDLE_RESTART_DEBOUNCE_ENV, 0);
  return { ...(limit === undefined ? {} : { limit }), ...(debounceMs === undefined ? {} : { debounceMs }) };
}

export interface IdleRestartOptions {
  /** True while any session runs a turn or a compaction, or a terminal is open. */
  readonly busy: (signal?: AbortSignal) => Promise<boolean>;
  /** Starts the restart. Called at most once. */
  readonly restart: () => void;
  readonly limit?: number;
  readonly debounceMs?: number;
  /** Deadline for the read-only busy check; never a deadline for running work. */
  readonly busyTimeoutMs?: number;
  readonly onBlocked?: (category: 'timeout' | 'check_failed', pendingAgeMs: number) => void;
  readonly setTimer?: (callback: () => void, ms: number) => () => void;
  /** Receives a failed busy check or restart; required so no failure is dropped. */
  readonly onError: (error: unknown) => void;
}

export interface IdleRestart {
  /** Records package URLs replaced by newer ones; deduplicated within the bounded FIFO. */
  supersede(urls: readonly string[]): void;
  /** A live resource cannot be replaced safely in this process. Respect the usual busy checks. */
  requestWhenIdle(): void;
  /** Arms the check when a restart is pending and none is armed; never delays an armed check. */
  poke(): void;
  readonly pending: () => boolean;
  supersededCount(): number;
  overflowCount(): number;
  pendingAgeMs(): number;
  dispose(): void;
}

const defaultTimer = (callback: () => void, ms: number): (() => void) => {
  const timer = setTimeout(callback, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

/**
 * Restarts the server at idle once old package versions pile up in memory.
 *
 * Native `import()` never unloads a module, so every superseded URL stays resident. At
 * `limit` the restart is pending; a check runs `debounceMs` later and restarts when nothing
 * is busy. Pokes never push an armed check back, so steady harmless events cannot starve
 * it. A busy or failed check arms the next one, one at a time.
 */
export function createIdleRestart(options: IdleRestartOptions): IdleRestart {
  const limit = options.limit ?? SUPERSEDED_LIMIT;
  const debounceMs = options.debounceMs ?? RESTART_DEBOUNCE_MS;
  const setTimer = options.setTimer ?? defaultTimer;
  const superseded = new Set<string>();
  let overflowCount = 0;
  let cancel: (() => void) | undefined;
  let checking = false;
  let cancelDeadline: (() => void) | undefined;
  let busyCheck: AbortController | undefined;
  let fired = false;
  let pendingSince: number | undefined;
  let requested = false;
  const pending = () => requested || superseded.size + overflowCount >= limit;
  const poke = (): void => {
    if (!pending() || fired || cancel || checking) return;
    cancel = setTimer(() => {
      cancel = undefined;
      checking = true;
      let settled = false;
      const controller = new AbortController();
      busyCheck = controller;
      const finish = (busy: boolean, error?: unknown): void => {
        if (settled) return;
        settled = true;
        controller.abort();
        busyCheck = undefined;
        cancelDeadline?.();
        cancelDeadline = undefined;
        try {
          if (fired) return;
          if (error !== undefined) {
            options.onBlocked?.('check_failed', pendingSince === undefined ? 0 : Date.now() - pendingSince);
            options.onError(error);
          } else if (!busy && !fired) {
            fired = true;
            options.restart();
          }
        } catch (failure) {
          options.onError(failure);
        } finally {
          checking = false;
          poke();
        }
      };
      cancelDeadline = defaultTimer(() => {
        if (settled || fired) return;
        options.onBlocked?.('timeout', pendingSince === undefined ? 0 : Date.now() - pendingSince);
        finish(true);
      }, options.busyTimeoutMs ?? 10_000);
      void Promise.resolve()
        .then(() => options.busy(controller.signal))
        .then(
          (busy) => finish(busy),
          (error: unknown) => finish(true, error),
        );
    }, debounceMs);
  };
  return {
    requestWhenIdle() {
      requested = true;
      pendingSince ??= Date.now();
      poke();
    },
    supersede(urls) {
      for (const url of urls) {
        if (superseded.has(url)) continue;
        if (superseded.size === SUPERSEDED_FIFO_CAP) {
          superseded.delete(superseded.values().next().value!);
          overflowCount = Math.min(Number.MAX_SAFE_INTEGER, overflowCount + 1);
        }
        superseded.add(url);
      }
      if (pending() && pendingSince === undefined) pendingSince = Date.now();
      poke();
    },
    poke,
    pending,
    supersededCount: () => superseded.size,
    overflowCount: () => overflowCount,
    pendingAgeMs: () => (pendingSince === undefined || fired ? 0 : Math.max(0, Date.now() - pendingSince)),
    dispose() {
      cancel?.();
      cancelDeadline?.();
      busyCheck?.abort();
      busyCheck = undefined;
      cancelDeadline = undefined;
      cancel = undefined;
      fired = true;
    },
  };
}

export function hasUnfinishedWork(
  session: Pick<HeadlessHubSession, 'phase' | 'pendingMessageCount' | 'backgroundWorkActive'>,
) {
  return (
    session.phase === 'turn' ||
    session.phase === 'compaction' ||
    session.phase === 'retry' ||
    (session.pendingMessageCount ?? 0) > 0 ||
    session.backgroundWorkActive === true
  );
}

export interface RecycleState {
  sessionIds: string[];
  kind?: 'live';
  crashRestores?: number[];
  tunnel?: { hostname: string; closesAt?: number };
}

export async function writeRecycleFile(
  directory: string,
  sessionIds: readonly string[],
  details: Omit<RecycleState, 'sessionIds'> = {},
): Promise<void> {
  const fs = getFs();
  await fs.mkdir(directory, { recursive: true });
  const target = path.join(directory, RECYCLE_FILE);
  const staging = `${target}.${String(cliHost.hostProcess.pid)}.tmp`;
  await fs.writeFile(staging, `${JSON.stringify({ ...details, unfinishedOnly: true, sessionIds }, null, 2)}\n`);
  await fs.rename(staging, target);
}

/** Accept legacy recycle records, never trust arbitrary extra fields or tunnel secrets. */
export async function readRecycleState(directory: string): Promise<RecycleState | undefined> {
  try {
    const file = path.join(directory, RECYCLE_FILE);
    const fs = getFs();
    if ((await fs.stat(file)).size > 1024 * 1024) return undefined;
    const parsed = JSON.parse((await fs.readFile(file, 'utf8')) as string) as
      | (Partial<RecycleState> & { unfinishedOnly?: boolean })
      | null;
    if (!parsed || !Array.isArray(parsed.sessionIds) || (parsed.kind !== undefined && parsed.kind !== 'live'))
      return undefined;
    const tunnel = parseTunnelIntent(parsed.tunnel);
    return {
      // Old files listed every open session, not evidence of work. Retain their tunnel intent.
      sessionIds:
        parsed.unfinishedOnly === true
          ? [...new Set(parsed.sessionIds.filter((id): id is string => typeof id === 'string'))]
          : [],
      ...(parsed.kind === 'live' ? { kind: 'live' } : {}),
      crashRestores: Array.isArray(parsed.crashRestores)
        ? parsed.crashRestores.filter((at): at is number => Number.isSafeInteger(at) && at >= 0)
        : [],
      ...(tunnel === undefined ? {} : { tunnel }),
    };
  } catch (error) {
    if ((error as { code?: string })?.code !== 'ENOENT') {
      await cliHost.run(Effect.logWarning('Could not read saved recycle state; skipping restore.'));
    }
    return undefined;
  }
}

function parseTunnelIntent(value: unknown): RecycleState['tunnel'] {
  const tunnel = value as Partial<NonNullable<RecycleState['tunnel']>> | null | undefined;
  if (!tunnel || typeof tunnel.hostname !== 'string') return undefined;
  if (tunnel.closesAt !== undefined && !(Number.isSafeInteger(tunnel.closesAt) && tunnel.closesAt >= 0))
    return undefined;
  return { hostname: tunnel.hostname, ...(tunnel.closesAt === undefined ? {} : { closesAt: tunnel.closesAt }) };
}

/** Keeps the named tunnel intent through a normal shutdown, or clears it when there is none. */
export async function keepTunnelIntent(directory: string, tunnel: RecycleState['tunnel']): Promise<void> {
  const target = path.join(directory, TUNNEL_INTENT_FILE);
  if (tunnel === undefined) {
    await getFs().rm(target, { force: true });
    return;
  }
  const fs = getFs();
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(target, `${JSON.stringify(tunnel)}\n`, { mode: 0o600 });
}

/** Reads and removes the kept intent, so a later crash never revives a tunnel switched off since. */
export async function takeTunnelIntent(
  directory: string,
  onNotice?: (message: string) => void,
): Promise<RecycleState['tunnel']> {
  const target = path.join(directory, TUNNEL_INTENT_FILE);
  try {
    const intent = parseTunnelIntent(JSON.parse((await getFs().readFile(target, 'utf8')) as string));
    if (!intent) onNotice?.('Invalid saved tunnel intent; skipping restore.');
    return intent;
  } catch (error) {
    if ((error as { code?: string })?.code !== 'ENOENT') {
      const message = 'Could not read saved tunnel intent; skipping restore.';
      if (onNotice) onNotice(message);
      else await cliHost.run(Effect.logWarning(message));
    }
    return undefined;
  } finally {
    await getFs().rm(target, { force: true });
  }
}

interface RelayIntent {
  link: string;
  grantEpoch: string;
}

/** Only a reviewed grant, never a link alone, can be restored. */
export async function keepRelayIntent(directory: string, intent: RelayIntent | undefined): Promise<void> {
  const target = path.join(directory, RELAY_INTENT_FILE);
  if (!intent) {
    await getFs().rm(target, { force: true });
    return;
  }
  const fs = getFs();
  await fs.mkdir(directory, { recursive: true });
  const staging = target + '.' + crypto.randomUUID() + '.tmp';
  try {
    await fs.writeFile(staging, JSON.stringify({ on: true, link: intent.link, grantEpoch: intent.grantEpoch }) + '\n', {
      mode: 0o600,
      flag: 'wx',
    });
    await fs.rename(staging, target);
  } finally {
    await fs.rm(staging, { force: true });
  }
}

export async function relayIntentKept(directory: string): Promise<RelayIntent | undefined> {
  let text: string;
  try {
    text = (await getFs().readFile(path.join(directory, RELAY_INTENT_FILE), 'utf8')) as string;
  } catch (error) {
    // A missing marker is normal. Leave unreadable grants intact but never restore them.
    if ((error as { code?: string })?.code !== 'ENOENT') {
      await cliHost.run(Effect.logWarning('Could not read saved relay intent; skipping restore.'));
    }
    return undefined;
  }
  try {
    const { on, link, grantEpoch } = JSON.parse(text) as { on?: unknown; link?: unknown; grantEpoch?: unknown };
    if (
      on === true &&
      typeof link === 'string' &&
      /^[0-9a-f]{64}$/u.test(link) &&
      typeof grantEpoch === 'string' &&
      /^[1-9]\d{0,19}$/u.test(grantEpoch)
    )
      return { link, grantEpoch };
  } catch {
    // Never expose grant contents through JSON parser diagnostics.
    await cliHost.run(Effect.logWarning('Malformed saved relay intent; clearing marker.'));
  }
  await keepRelayIntent(directory, undefined).catch((error: unknown) => {
    return cliHost.run(Effect.logWarning('Failed to clear invalid relay intent', error));
  });
  return undefined;
}

/** Two automatic crash restores in 15 minutes, then require an explicit Wake. */
export function prepareSessionRestore(state: RecycleState | undefined, now = Date.now()) {
  const crashRestores = (state?.crashRestores ?? []).filter((at) => at > now - 15 * 60_000 && at <= now);
  const crash = state?.kind === 'live' && state.sessionIds.length > 0;
  const blocked = crash && crashRestores.length >= 2;
  if (crash && !blocked) crashRestores.push(now);
  return { sessionIds: blocked ? [] : (state?.sessionIds ?? []), crashRestores, blocked };
}

export async function readRecycleFile(directory: string): Promise<string[]> {
  return (await readRecycleState(directory))?.sessionIds ?? [];
}

export async function removeRecycleFile(directory: string): Promise<void> {
  await getFs().rm(path.join(directory, RECYCLE_FILE), { force: true });
}

/** Reopens exactly the recycled sessions, then deletes the file whatever the outcome. */
export async function reopenRecycledSessions(
  directory: string,
  reopen: (sessionId: string) => Promise<void>,
  onError: (sessionId: string, error: unknown) => void,
  options: { sessionIds?: readonly string[]; removeAfter?: boolean; concurrency?: number | 'unbounded' } = {},
): Promise<string[]> {
  const ids = options.sessionIds ?? (await readRecycleFile(directory));
  try {
    return await runRecoveryBatch(ids, reopen, options.concurrency ?? 1, { onError });
  } finally {
    if (options.removeAfter !== false) await removeRecycleFile(directory);
  }
}
