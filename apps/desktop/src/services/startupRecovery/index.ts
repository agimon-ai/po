import type { StartupScreen } from '../startupPage/type';
import type { StartupRecovery, StartupRecoveryHost } from './type';

export type { CrashRecord, StartupRecovery, StartupRecoveryHost } from './type';

const REPEATED_CRASHES = 3;
const CRASH_WINDOW_MS = 30 * 60_000;

/** The launcher's real order: headless server, then the cockpit proxy, then the window loads it. */
function startupSteps(current: number): StartupScreen['steps'] {
  return ['Start the local server', 'Start the cockpit', 'Open the cockpit'].map((label, index) => ({
    label,
    state: index < current ? 'done' : index === current ? 'current' : 'waiting',
  }));
}

export const startingScreen = (step: number): StartupScreen => ({
  title: 'Starting Po',
  message: 'Opening your local cockpit.',
  steps: startupSteps(step),
});

export const safeModeStartingScreen = (step: number): StartupScreen => ({
  title: 'Starting Po in Safe Mode',
  message: 'Optional packages are off.',
  steps: startupSteps(step),
});

export const DEGRADED_SCREEN: StartupScreen = {
  tone: 'error',
  title: 'Po could not start',
  message: 'The local server stopped before the cockpit could open. Try again, or open the log to see what happened.',
  actions: [
    { label: 'Try again', action: 'retry' },
    { label: 'Open log', action: 'open-log' },
    { label: 'Start in Safe Mode', action: 'safe-mode' },
  ],
};

export const DEGRADED_RETRYING_SCREEN: StartupScreen = {
  ...DEGRADED_SCREEN,
  actions: [
    { label: 'Trying again', action: 'retry', busy: true },
    { label: 'Open log', action: 'open-log' },
    { label: 'Start in Safe Mode', action: 'safe-mode', disabled: true },
  ],
};

export const SAFE_MODE_OFFER_SCREEN: StartupScreen = {
  tone: 'caution',
  title: 'Start Po in Safe Mode?',
  message: 'The local server stopped several times in a row. An optional package may be the cause.',
  facts: [
    { term: 'Stays on', detail: 'Sessions, settings, sign-in, trusted devices and connections.' },
    { term: 'Turned off', detail: 'All optional packages. They stay installed.' },
  ],
  actions: [
    { label: 'Start in Safe Mode', action: 'safe-mode' },
    { label: 'Try again', action: 'retry' },
    { label: 'Open log', action: 'open-log' },
  ],
};

export const SAFE_MODE_FAILED_SCREEN: StartupScreen = {
  tone: 'error',
  title: 'Po could not start in Safe Mode',
  message: 'Turning off optional packages did not help. Open the log to see what happened.',
  actions: [
    { label: 'Open log', action: 'open-log' },
    { label: 'Try again', action: 'retry' },
  ],
};

/** Adds a crash to the stored times, keeping only the recent ones the decision needs. */
export function addCrash(stored: unknown, now: number): { crashes: number[]; repeated: boolean } {
  const recent = (Array.isArray(stored) ? stored : []).filter(
    (at): at is number => typeof at === 'number' && at <= now && now - at < CRASH_WINDOW_MS,
  );
  const crashes = [...recent, now].slice(-REPEATED_CRASHES);
  return { crashes, repeated: crashes.length >= REPEATED_CRASHES };
}

/**
 * Keeps a failed start in the window, with a way out. Safe Mode lasts until Po quits: it is held here only,
 * so the next launch loads the optional packages again.
 */
export function createStartupRecovery(host: StartupRecoveryHost): StartupRecovery {
  let safeMode = false;
  /** Undefined while the cockpit owns the window, which then has no recovery action to run. */
  let screen: StartupScreen | undefined;
  let running: Promise<void> | undefined;

  const show = (next: StartupScreen): void => {
    screen = next;
    host.show(next);
  };

  const run = (operation: () => Promise<void>): Promise<void> => {
    const current = operation().finally(() => {
      running = undefined;
    });
    running = current;
    return current;
  };

  const showFailure = async (crashLoop: boolean): Promise<void> => {
    const repeated = await host.crashes.record();
    if (host.signal.aborted) return;
    if (safeMode) show(SAFE_MODE_FAILED_SCREEN);
    else show(crashLoop || repeated ? SAFE_MODE_OFFER_SCREEN : DEGRADED_SCREEN);
  };

  const attempt = async (progress: (step: number) => StartupScreen): Promise<void> => {
    show(progress(0));
    try {
      await host.launch({ safeMode, onServerReady: () => show(progress(1)) });
    } catch (error) {
      if (host.signal.aborted) return;
      host.onNotice(`Startup failed: ${error instanceof Error ? error.message : String(error)}`);
      await showFailure(false);
      return;
    }
    screen = undefined;
    // Safe Mode working says nothing about the optional packages, so the crashes still count next time.
    if (!safeMode) await host.crashes.clear();
  };

  return {
    start: () => run(() => attempt(startingScreen)),
    act: (action) => {
      if (host.signal.aborted) return;
      const offered = screen?.actions?.some((entry) => entry.action === action && !entry.busy && !entry.disabled);
      if (offered !== true) return;
      if (action === 'open-log') {
        host.openLog();
        return;
      }
      if (action === 'safe-mode') safeMode = true;
      void run(() => attempt(safeMode ? safeModeStartingScreen : () => DEGRADED_RETRYING_SCREEN));
    },
    hubDegraded: () => {
      // Both processes can give up together; the first one already brings the screen back.
      if (host.signal.aborted || running !== undefined || screen !== undefined) return;
      void run(async () => {
        await host.stop().catch((error: unknown) => host.onNotice(`Stopping the hub failed: ${String(error)}`));
        await showFailure(true);
      });
    },
    running: () => running,
  };
}
