import { requireStyleSystemHost, type StyleSystemHost } from '../host';
import type { StoryRenderMetadata } from '../GetUiComponentService/types';
import type { Browser } from 'playwright';

import { resolveToolingVersions } from '../../metadata';
import type { CaptureHooks } from '../../utils/interactionCapture';
import { createContainer } from '../../container';
import { STYLE_SYSTEM_TYPES } from '../../container/types';
import { launchBrowserWithFallback, type ScreenshotOptions } from '../../utils/screenshot';
import { isContained } from '../../utils/fsHelpers';
import { encodeBase64 } from '../../utils/portable';
import { log } from '../../utils/log';
import {
  createDefaultBundlerService,
  getBundlerService,
  getBundlerServiceFromConfig,
  type BaseBundlerService,
  type BundlerChildLauncher,
} from '../BundlerService';
import { StyleSystemConfigLoader, type DesignSystemConfig } from '../../config';

/** The style-system tools a warm host exposes, by tool name. */
export const WARM_RENDERER_TOOLS = {
  get_component_visual: STYLE_SYSTEM_TYPES.GetComponentVisualTool,
  get_css_classes: STYLE_SYSTEM_TYPES.GetCSSClassesTool,
  list_themes: STYLE_SYSTEM_TYPES.ListThemesTool,
  list_shared_components: STYLE_SYSTEM_TYPES.ListSharedComponentsTool,
  list_app_components: STYLE_SYSTEM_TYPES.ListAppComponentsTool,
} as const;

export type WarmRendererToolName = keyof typeof WARM_RENDERER_TOOLS;

export interface WarmRendererResult {
  metadata?: StoryRenderMetadata;
  text: string;
  images: { data: string; mimeType: string }[];
  isError: boolean;
}

export interface WarmStoryRenderer {
  /** Runs one tool. Calls are serialized: the dev server serves one app at a time. */
  call(tool: WarmRendererToolName, input: Record<string, unknown>, signal?: AbortSignal): Promise<WarmRendererResult>;
  /** Closes owned resources; a borrowed server browser remains running. */
  restart(): Promise<void>;
  dispose(): Promise<void>;
}

interface ToolLike {
  execute(input: unknown): Promise<{ content: { type: string; text?: string }[]; isError?: boolean }>;
}

/** Long enough to cover an edit-and-render loop; an idle dev server still holds its module graph and watchers. */
const IDLE_CLOSE_MS = 10 * 60 * 1000;

/**
 * Keeps one browser and one Vite dev server warm across renders, so a render after the first
 * skips the browser launch and the static build. Rendered screenshots come back as base64.
 * After IDLE_CLOSE_MS without a call it stops them; the next call starts them again.
 */
export function createWarmStoryRenderer(
  options: {
    redactText?: CaptureHooks['redactText'];
    captureProvider?: CaptureHooks['captureProvider'];
    workspaceRoot?: string;
    host?: StyleSystemHost;
    temporaryDirectory?: string;
    sharedBrowser?: ScreenshotOptions['sharedBrowser'];
    capturePage?: ScreenshotOptions['capturePage'];
    launchBundler?: BundlerChildLauncher;
  } = {},
): WarmStoryRenderer {
  const requireHost = (): StyleSystemHost => requireStyleSystemHost(options.host, 'WarmStoryRenderer');
  const workspaceRoot = options.workspaceRoot
    ? options.host
      ? options.host.path.resolve(options.workspaceRoot)
      : options.workspaceRoot
    : undefined;
  let browser: Promise<Browser> | undefined;
  const sharedBrowser = (): Promise<Browser> => {
    browser ??= launchBrowserWithFallback().catch((error: unknown) => {
      browser = undefined;
      throw error;
    });
    return browser;
  };
  let activeBundler: BaseBundlerService | undefined;
  const bundlers = new Map<string, Promise<BaseBundlerService>>();
  const container = createContainer({
    ...options,
    workspaceRoot,
    host: options.host,
    sharedBrowser: options.sharedBrowser ?? sharedBrowser,
    bundlerFactory: () => {
      if (!activeBundler) throw new Error('The story bundler has not been initialized.');
      return activeBundler;
    },
  });
  const configLoader = container.get<StyleSystemConfigLoader>(STYLE_SYSTEM_TYPES.StyleSystemConfigLoader);
  const createBundler = (config: DesignSystemConfig): BaseBundlerService =>
    config.bundler
      ? getBundlerService(config.bundler, workspaceRoot, options.launchBundler)
      : createDefaultBundlerService(workspaceRoot, options.launchBundler);
  let queue: Promise<unknown> = Promise.resolve();
  let disposed = false;
  let captures = 0;
  let fingerprint: unknown;
  let inFlight = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  // NOTE: one dev server, one app at a time; switching apps restarts it. Upgrade path: a
  // bundler per app path if agents alternate between apps often.
  const ensureDevServer = async (appPath: string, signal?: AbortSignal): Promise<void> => {
    const resolved = requireHost().path.resolve(workspaceRoot ?? '.', appPath);
    const { config } = await configLoader.resolveProject(resolved);
    const key = config.bundler ?? 'vite-react';
    let pending = bundlers.get(key);
    if (!pending) {
      pending = workspaceRoot
        ? getBundlerServiceFromConfig({ workspaceRoot, configLoader, defaultFactory: () => createBundler(config) })
        : Promise.resolve(createBundler(config));
      bundlers.set(key, pending);
      pending.catch(() => bundlers.delete(key));
    }
    const bundler = await pending;
    if (activeBundler && activeBundler !== bundler && activeBundler.isServerRunning()) await activeBundler.cleanup();
    activeBundler = bundler;
    // NOTE: cap Vite epochs at 100 attempts; use module-graph size if growth within an epoch matters.
    const recycle = ['vite', 'vite-react-native'].includes(bundler.getBundlerId()) && captures >= 100;
    if (bundler.isServerRunning() && bundler.getCurrentAppPath() === resolved && !recycle) return;
    if (bundler.isServerRunning()) await bundler.cleanup();
    signal?.throwIfAborted();
    if (disposed) throw new Error('The story renderer is shut down.');
    captures = 0;
    await bundler.startDevServer(resolved);
  };

  // A fresh Vite server re-optimizes a missing dependency cache, which a running one never does.
  // Teardown is best effort so the retry and dispose still proceed; failures are logged.
  const reset = async (): Promise<void> => {
    const open = browser;
    browser = undefined;
    captures = 0;
    const results = await Promise.allSettled([
      open?.then((instance) => instance.close()),
      ...[...bundlers.values()].map((pending) => pending.then((bundler) => bundler.cleanup())),
    ]);
    for (const result of results) {
      if (result.status === 'rejected')
        log.warn(`[WarmStoryRenderer] Reset failed to close a resource: ${result.reason}`);
    }
  };

  const run = async (
    tool: WarmRendererToolName,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<WarmRendererResult> => {
    if (disposed) throw new Error('The story renderer is shut down.');
    if (workspaceRoot && typeof input.appPath === 'string') {
      const { fs, path } = requireHost();
      const [root, appPath] = await Promise.all([
        fs.realpath(path.resolve(workspaceRoot)),
        fs.realpath(path.resolve(workspaceRoot, input.appPath)),
      ]);
      if (!isContained(root, appPath, path))
        throw new Error('appPath must remain inside the configured workspace root.');
      input = { ...input, appPath };
    }
    const visualAppPath =
      tool === 'get_component_visual' && typeof input.appPath === 'string' ? input.appPath : undefined;
    let stepsStarted = false;
    if (tool === 'get_component_visual' && input.interactions !== undefined && input.interactions !== 'off')
      input = {
        ...input,
        captureHooks: {
          signal,
          redactText: options.redactText,
          captureProvider: options.captureProvider,
          onStepsStarted: () => {
            stepsStarted = true;
          },
        },
      };
    const execute = async () => {
      signal?.throwIfAborted();
      if (disposed) throw new Error('The story renderer is shut down.');
      if (visualAppPath) {
        if (input.renderContextFingerprint !== fingerprint) {
          await reset();
          bundlers.clear();
          configLoader.invalidate();
          fingerprint = input.renderContextFingerprint;
        }
        await ensureDevServer(visualAppPath, signal);
        signal?.throwIfAborted();
        captures++;
      }
      const result = await container.get<ToolLike>(WARM_RENDERER_TOOLS[tool]).execute(input);
      signal?.throwIfAborted();
      const text = result.content
        .flatMap((item) => (item.type === 'text' && item.text ? [item.text] : []))
        .join('\n\n');
      return { result, text };
    };
    let { result, text } = await execute();
    // A wedged dev server fails every render the same way; one fresh server and browser recovers it.
    if (!stepsStarted && visualAppPath && result.isError && text.includes('Failed to render component')) {
      await reset();
      ({ result, text } = await execute());
    }
    const images: WarmRendererResult['images'] = [];
    let metadata: StoryRenderMetadata | undefined;
    if (tool === 'get_component_visual' && !result.isError) {
      const value = JSON.parse(result.content[0]!.text!) as StoryRenderMetadata;
      const {
        storyPath,
        storyExport,
        componentTitle,
        renderHostPath,
        resolvedColorScheme,
        viewport,
        themePath,
        unistylesConfig,
        themeProvider,
        rootComponent,
        cssFiles,
        bundler,
      } = value;
      metadata = {
        toolingVersions: await resolveToolingVersions(),
        ...(value.capturePolicy && {
          capturePolicy: value.capturePolicy,
          interactionCoverage: value.interactionCoverage,
          incompleteEvidence: value.incompleteEvidence,
          frameManifest: value.frameManifest,
        }),
        storyPath,
        storyExport,
        componentTitle,
        renderHostPath,
        resolvedColorScheme,
        viewport,
        themePath,
        unistylesConfig,
        themeProvider,
        rootComponent,
        cssFiles,
        bundler,
      };
      const imagePath = /"imagePath":\s*"([^"]+)"/u.exec(text)?.[1];
      if (value.frameManifest) {
        for (const frame of value.frameManifest)
          images.push({ data: encodeBase64(await requireHost().fs.readFile(frame.path)), mimeType: 'image/png' });
      } else if (imagePath)
        images.push({ data: encodeBase64(await requireHost().fs.readFile(imagePath)), mimeType: 'image/png' });
    }
    return { text, images, metadata, isError: result.isError === true };
  };

  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task);
    queue = next.catch(() => undefined);
    return next;
  };
  const armIdleClose = (): void => {
    if (--inFlight > 0 || disposed) return;
    idleTimer = setTimeout(() => void enqueue(reset), IDLE_CLOSE_MS);
    idleTimer.unref();
  };

  return {
    call(tool, input, signal) {
      clearTimeout(idleTimer);
      inFlight++;
      const next = enqueue(async () => {
        signal?.throwIfAborted();
        let cancellation: Promise<void> | undefined;
        const cancel = (): void => {
          if (tool === 'get_component_visual')
            cancellation = activeBundler?.cleanup().catch((error: unknown) => {
              log.warn(`[WarmStoryRenderer] Cancellation cleanup failed: ${String(error)}`);
            });
        };
        signal?.addEventListener('abort', cancel, { once: true });
        try {
          const result = await run(tool, input, signal);
          signal?.throwIfAborted();
          return result;
        } finally {
          signal?.removeEventListener('abort', cancel);
          await cancellation;
        }
      });
      void next.then(armIdleClose, armIdleClose);
      return next;
    },
    restart() {
      return enqueue(reset);
    },
    async dispose() {
      disposed = true;
      clearTimeout(idleTimer);
      await reset();
      await queue;
      await reset();
    },
  };
}
