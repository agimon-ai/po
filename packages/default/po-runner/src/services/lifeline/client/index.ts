import type { LifelineAdmission, LifelineWatch } from '../../../types/lifeline';
import {
  emitRunnerWarning,
  requireRunnerHostPlatform,
  type RunnerHostPlatform,
  type RunnerLifelineSocket,
} from '../../runnerPlatform';

/** Environment variable carrying the lifeline socket path to every runner supervisor. */
export const LIFELINE_ENV = 'PO_RUNNER_LIFELINE';

/**
 * Reports the owning pi process dying to a runner's supervisor.
 *
 * A connected Unix socket drops the moment the owner's descriptors close, which
 * happens on every exit path including SIGKILL, so it is the one death signal a
 * graceful shutdown handler cannot provide. Connecting never blocks, the close
 * edge arrives through the event loop rather than a poll, and an unref'd socket
 * can never keep the supervisor alive: the watcher is therefore incapable of
 * outliving the process that installed it.
 *
 * A refused or missing socket means the owner died before this runner started,
 * which is reported the same way as a later death rather than left to hang.
 *
 * Runners run unwatched when no lifeline is armed, so a missing environment
 * variable can never be mistaken for a dead owner.
 */
export function watchOwner(onOwnerLost: () => void, target?: string, platform?: RunnerHostPlatform): () => void {
  if (!target) return () => undefined;

  let settled = false;
  const settle = (): void => {
    if (settled) return;
    settled = true;
    onOwnerLost();
  };

  let connection: RunnerLifelineSocket;
  try {
    connection = connectLifeline(target, platform);
  } catch (error) {
    emitRunnerWarning(platform, `Could not watch the po-runner lifeline: ${String(error)}`);
    return () => undefined;
  }

  // The supervisor's own exit must never wait on this socket.
  connection.unref();
  // The owner never sends anything, so drain rather than accumulate.
  connection.on('connect', () => connection.resume());
  connection.on('error', settle);
  connection.on('close', settle);

  return () => {
    settled = true;
    connection.destroy();
  };
}

/** Long session temp paths use a loopback socket, without creating files outside the session. */
export function connectLifeline(target: string, platform?: RunnerHostPlatform): RunnerLifelineSocket {
  const host = requireRunnerHostPlatform(platform, 'connectLifeline');
  if (!host.hostNetwork?.connectLifelineSocket) {
    throw new Error('connectLifeline requires hostNetwork.connectLifelineSocket.');
  }
  return host.hostNetwork.connectLifelineSocket(target);
}

/**
 * Watches every session lifeline of one owner from one observer process.
 *
 * The owner sends a watch per armed session over IPC. While the owner lives, it cleans up its own
 * sessions with its shared services, so a lifeline that closes then is only held back and this
 * process loads nothing. Once the owner is gone, SIGKILL included, the channel disconnects and
 * `cleanup` gets every lifeline held back, then each that closes later; it skips the sessions the
 * owner already cleaned up.
 * The message listener holds the IPC channel, and so this process, open while the owner lives;
 * once the owner is gone it exits after the last lifeline closes and its cleanup settles.
 */
export interface LifelineObserverIpc {
  readonly connected?: boolean;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  once(event: 'disconnect', listener: () => void): unknown;
  send?: (
    message: unknown,
    sendHandle?: undefined,
    options?: undefined,
    callback?: (error: Error | null) => void,
  ) => unknown;
}

export function observeSessions(
  cleanup: (watches: readonly LifelineWatch[]) => Promise<void>,
  platform?: RunnerHostPlatform,
  ipc?: LifelineObserverIpc,
): void {
  if (!ipc) {
    throw new Error('observeSessions requires an injected LifelineObserverIpc.');
  }
  const closed = new Map<string, LifelineWatch>();
  const forgotten = new Set<string>();
  const observing = new Set<string>();
  let cleaning = Promise.resolve();
  const sendReply = (message: LifelineAdmission | 'ready'): void => {
    if (ipc.connected) ipc.send?.(message, undefined, undefined, () => undefined);
  };
  const drain = (): void => {
    if (ipc.connected || closed.size === 0) return;
    const batch = [...closed.values()];
    closed.clear();
    // Batches run one after another, so no two of them open the same registry at once.
    cleaning = cleaning.then(() =>
      cleanup(batch).catch((error: unknown) =>
        emitRunnerWarning(platform, `Could not clean up runner sessions after their owner: ${String(error)}`),
      ),
    );
  };
  ipc.on('message', (message: unknown) => {
    const forget = (message as { forget?: unknown } | null)?.forget;
    if (typeof forget === 'string') {
      closed.delete(forget);
      if (observing.has(forget)) forgotten.add(forget);
      return;
    }
    const watch = readWatch(message);
    if (watch) {
      observing.add(watch.generation);
      return observe(
        watch,
        () => {
          observing.delete(watch.generation);
          if (!forgotten.delete(watch.generation)) closed.set(watch.generation, watch);
          drain();
        },
        sendReply,
        platform,
      );
    }
    const generation = (message as Partial<LifelineWatch> | null)?.generation;
    if (typeof generation === 'string') sendReply({ generation, error: 'Invalid runner observer watch' });
  });
  ipc.once('disconnect', drain);
  sendReply('ready');
}

function observe(
  watch: LifelineWatch,
  onClose: () => void,
  reply: (message: LifelineAdmission | 'ready') => void,
  platform?: RunnerHostPlatform,
): void {
  let connection: RunnerLifelineSocket;
  try {
    connection = connectLifeline(watch.target, platform);
  } catch (error) {
    reply({ generation: watch.generation, error: String(error) });
    onClose();
    return;
  }
  let admitted = false;
  let connectedOnce = false;
  let erroredOnce = false;
  let closedOnce = false;
  connection.on('connect', () => {
    if (connectedOnce) return;
    connectedOnce = true;
    admitted = true;
    // The owner never sends anything, so drain rather than accumulate.
    connection.resume();
    reply({ generation: watch.generation });
  });
  connection.on('error', (error: unknown) => {
    if (erroredOnce) return;
    erroredOnce = true;
    const message = error instanceof Error ? error.message : String(error);
    if (!admitted) reply({ generation: watch.generation, error: message });
  });
  connection.on('close', () => {
    if (closedOnce) return;
    closedOnce = true;
    onClose();
  });
}

function readWatch(value: unknown): LifelineWatch | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const watch = value as Partial<LifelineWatch>;
  const valid =
    typeof watch.sessionId === 'string' &&
    typeof watch.target === 'string' &&
    typeof watch.repository === 'string' &&
    typeof watch.generation === 'string' &&
    typeof watch.marker === 'string' &&
    Number.isInteger(watch.ownerPid) &&
    typeof watch.environment === 'object' &&
    watch.environment !== null;
  return valid ? (watch as LifelineWatch) : undefined;
}
