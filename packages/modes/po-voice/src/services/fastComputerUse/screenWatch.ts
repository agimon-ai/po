import { type ComputerControlScreen, desktopControlState } from '@agimon-ai/po-core/liveDesktop';
import { fingerprint } from '@agimon-ai/po-reconcile';

/** Window numbers and marks change while a field stays the same. */
export const fieldPath = (ref: string): string => ref.split('@', 1)[0]!.replace(/^(\d+)-\d+(?=\.|$)/u, '$1');

/** One hash for everything the agent can read or use. The snapshot id changes on every read, so it is left out. */
export function screenHash(screen: ComputerControlScreen): string {
  return fingerprint([
    screen.runId,
    screen.targetGeneration,
    screen.windowTitle,
    screen.elements.map((node) => ({ ...desktopControlState(node), path: fieldPath(node.ref) })),
  ]);
}

export interface WatchOptions {
  readonly read: () => Promise<ComputerControlScreen | undefined>;
  readonly pause: (milliseconds: number) => Promise<unknown>;
  readonly active: () => boolean;
  readonly now?: () => number;
  /** Stop waiting for a page that never holds still. */
  readonly atMost?: number;
  /** Stop waiting when nothing happens. */
  readonly quiet?: number;
}

/** Reads until the screen differs from the one the action was sent from and then holds still. The Mac answers one
 * request at a time, so reads follow each other and never overlap an action. */
export async function watchForChange(before: ComputerControlScreen, options: WatchOptions): Promise<boolean> {
  const now = options.now ?? (() => performance.now());
  const start = now();
  const quietUntil = start + (options.quiet ?? 2_000);
  const first = screenHash(before);
  let last = first;
  while (options.active() && now() - start < (options.atMost ?? 5_000)) {
    const remaining = quietUntil - now();
    await options.pause(last === first && remaining > 0 ? Math.min(150, Math.ceil(remaining)) : 150);
    if (!options.active()) break;
    const screen = await options.read();
    if (!screen) break;
    const hash = screenHash(screen);
    if (hash !== first && hash === last) return true;
    last = hash;
    // Nothing happened. Let the agent see that instead of waiting on.
    if (hash === first && now() >= quietUntil) return false;
  }
  return last !== first;
}
