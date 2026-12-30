import type { PoElectronCaptureRequest } from '@agimon-ai/po-core/platform';
import { Cause, Duration, Effect, Exit } from 'effect';
import { BrowserWindow, type WebContents } from 'electron';

import { DesktopLifecycleFailure } from '../dataTypes/desktopErrors';

async function runPreservingError<A>(effect: Effect.Effect<A, DesktopLifecycleFailure>): Promise<A> {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  const failure = Cause.squash(exit.cause);
  throw failure instanceof DesktopLifecycleFailure ? failure.original : failure;
}

const STORY_MOUNT_TIMEOUT_MS = 10_000;
/** Covers Vite's reloads of a cold page while it optimizes dependencies. */
const RELOAD_SETTLE_MS = 30_000;
/** Its own session, so story pages never share cookies or storage with the Po window. */
const CAPTURE_PARTITION = 'po-page-capture';
/**
 * Mirrors the style-system Playwright path (`LAYOUT_STILL` in its screenshot.ts): boxes of 64 px
 * or more unmoved for five frames, capped at 3 s, so opening sheets are captured fully open.
 */
const LAYOUT_STILL = `new Promise((resolve) => {
  const started = performance.now();
  let last = '';
  let still = 0;
  const frame = () => {
    let boxes = '';
    for (const element of document.querySelectorAll('body *')) {
      const box = element.getBoundingClientRect();
      if (box.width >= 64 && box.height >= 64) boxes += Math.round(box.x) + ',' + Math.round(box.y) + ',' + Math.round(box.width) + ',' + Math.round(box.height) + ';';
    }
    still = boxes === last ? still + 1 : 0;
    last = boxes;
    if (still >= 5 || performance.now() - started > 3000) resolve();
    else requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
})`;
/** Mirrors the style-system Playwright path: mounted (or Vite failed), fonts and images loaded, two frames painted, layout still. */
const SETTLED = `new Promise((resolve) => {
  const started = Date.now();
  const tick = () => {
    if (document.querySelector('#root > *, vite-error-overlay')) {
      Promise.all([
        document.fonts.ready,
        ...Array.from(document.images, (image) =>
          image.complete ? null : new Promise((done) => { image.addEventListener('load', done, { once: true }); image.addEventListener('error', done, { once: true }); }),
        ),
      ]).then(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))).then(() => ${LAYOUT_STILL}).then(resolve);
    } else if (Date.now() - started > ${STORY_MOUNT_TIMEOUT_MS}) resolve();
    else setTimeout(tick, 50);
  };
  tick();
})`;
const FAILURE = `document.querySelector('vite-error-overlay') ? 'overlay' : document.querySelector('#root > *') ? '' : 'empty'`;

interface LayoutMetrics {
  cssContentSize?: { width: number; height: number };
  contentSize: { width: number; height: number };
}

/**
 * Vite reloads a cold page once its dependencies are optimized, and an in-page wait on the old
 * document never settles, so wait again on each new document until one settles.
 */
export async function settle(contents: Pick<WebContents, 'executeJavaScript' | 'once' | 'off'>): Promise<void> {
  const deadline = Date.now() + RELOAD_SETTLE_MS;
  while (Date.now() < deadline) {
    let onNavigate!: () => void;
    const navigated = Effect.callback<boolean>((resume) => {
      onNavigate = () => resume(Effect.succeed(false));
      contents.once('did-navigate', onNavigate);
      return Effect.sync(() => {
        contents.off('did-navigate', onNavigate);
      });
    });
    const settled = Effect.tryPromise({
      try: () => contents.executeJavaScript(SETTLED),
      catch: (original) => new DesktopLifecycleFailure({ original }),
    }).pipe(Effect.as(true));
    try {
      if (await runPreservingError(Effect.raceFirst(settled, navigated))) return;
    } finally {
      contents.off('did-navigate', onNavigate);
    }
  }
}

/** Renders one story page in a hidden Electron window through its own DevTools protocol. */
export async function capturePage(request: PoElectronCaptureRequest, signal: AbortSignal): Promise<{ png: string }> {
  const { width, height, fullPage, darkMode, mobile, waitTime } = request;
  const window = new BrowserWindow({
    show: false,
    width,
    height,
    useContentSize: true,
    webPreferences: {
      partition: CAPTURE_PARTITION,
      backgroundThrottling: false,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  const onAbort = (): void => window.destroy();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    // The debugger detaches from a window that has never loaded a page, so load a blank one first.
    await window.loadURL('about:blank');
    const devtools = window.webContents.debugger;
    devtools.attach('1.3');
    const errors: string[] = [];
    // A document Vite replaced (its cold dependency reload) failed for Vite's reasons, not the story's.
    window.webContents.on('did-navigate', () => errors.splice(0));
    devtools.on('message', (_event, method, params) => {
      if (method !== 'Runtime.exceptionThrown') return;
      const details = (params as { exceptionDetails: { text: string; exception?: { description?: string } } })
        .exceptionDetails;
      errors.push(details.exception?.description || details.text);
    });
    await devtools.sendCommand('Runtime.enable');
    await devtools.sendCommand('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
    await devtools.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: darkMode ? 'dark' : 'light' }],
    });
    await window.loadURL(request.url);
    await settle(window.webContents);
    if (waitTime > 0) await Effect.runPromise(Effect.sleep(Duration.millis(waitTime)));
    signal.throwIfAborted();
    const failure = (await window.webContents.executeJavaScript(FAILURE)) as string;
    if (errors.length > 0 || failure !== '')
      throw new Error(
        `Story failed in the browser: ${errors.length > 0 ? errors.join('\n') : failure === 'overlay' ? 'Vite reported an error.' : 'The story root rendered no content.'}`,
      );
    let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
    if (fullPage) {
      const metrics = (await devtools.sendCommand('Page.getLayoutMetrics')) as LayoutMetrics;
      const size = metrics.cssContentSize ?? metrics.contentSize;
      clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(size.height), scale: 1 };
    }
    const shot = (await devtools.sendCommand('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: fullPage,
      ...(clip && { clip }),
    })) as { data: string };
    return { png: shot.data };
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (!window.isDestroyed()) window.destroy();
  }
}
