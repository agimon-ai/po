import { Effect } from 'effect';
import { log } from './log';
import { sha256Hex, utf8ByteLength } from './portable';
import { requireStyleSystemHost, type StyleSystemHost } from '../services/host';
import type { BrowserContext, Page, Locator } from 'playwright';
import { controls, scoped, geometry, type Geometry } from './interactionGeometry';
import type { ActivePlan, InteractionStep } from './interactionPlan';

interface Probe {
  action: 'rest' | 'hover' | 'Tab' | 'sampleMotion' | 'reducedMotion';
  index?: number;
  progress?: number;
}
type Step = InteractionStep | Probe;
type Outcome = 'captured' | 'no-op' | 'pinned-state' | 'missing-target' | 'blocked-side-effect' | 'unsupported';
interface BlockedAsset {
  kind: 'font-blocked' | 'external-asset-blocked';
  url: string;
  impact: string;
}
export interface InteractionFrame {
  frameId: string;
  label: string;
  step: number;
  path: string;
  sha256: string;
  elapsedMs: number;
  viewport: { width: number; height: number };
  stepDescriptor: { stepId: string; action: string; targetElementRef?: string; interactionPlanDigest: string };
  targetIdentity?: Geometry;
  stepOutcome: Outcome;
  descriptors: Geometry[];
  activeAnimations: number;
  reducedMotionRespected?: boolean;
  consoleErrors: string[];
  pageErrors: string[];
  incompleteEvidence: BlockedAsset[];
}
export interface CaptureMetadata {
  capturePolicy: ActivePlan['policy'];
  interactionCoverage: 'captured' | 'partial' | 'unsupported';
  incompleteEvidence: BlockedAsset[];
  frameManifest: InteractionFrame[];
}
export type InteractionCaptureProvider = (input: {
  page: Page;
  target?: Locator;
  step: Step;
  signal: AbortSignal;
  runDefault: () => Promise<void>;
}) => Promise<void>;
export interface CaptureHooks {
  signal?: AbortSignal;
  redactText?: (text: string) => string;
  onStepsStarted?: () => void;
  captureProvider?: () => InteractionCaptureProvider | undefined;
}
export interface CaptureOptions extends CaptureHooks {
  plan: ActivePlan;
  touch?: boolean;
  /** Additional exact asset paths supplied by the preview host, never the story plan. */
  previewAssets?: readonly string[];
}
const digest = (bytes: string | Uint8Array) => sha256Hex(bytes);
const fallback = (text: string) =>
  text.replace(/(bearer\s+|(?:password|secret|api[_-]?key|token)\s*[:=]\s*|sk-)[^\s&,]+/gi, '[redacted]');

async function perform(page: Page, step: Step, target?: Locator, selector?: string) {
  switch (step.action) {
    case 'rest':
      return;
    case 'Tab':
      if (!selector) return page.keyboard.press('Tab');
      // Temporarily remove siblings from sequential navigation, without firing their focus handlers.
      const excluded = await page.locator('css=' + selector).evaluateHandle((el) => {
        const changed: Element[] = [];
        for (let node: Element | null = el; node?.parentElement; node = node.parentElement) {
          for (const sibling of node.parentElement.children) {
            if (sibling === node || sibling.hasAttribute('inert')) continue;
            sibling.setAttribute('inert', '');
            changed.push(sibling);
          }
        }
        return changed;
      });
      try {
        await page.keyboard.press('Tab');
      } finally {
        await excluded.evaluate((nodes) => nodes.forEach((node) => node.removeAttribute('inert')));
        await excluded.dispose();
      }
      return;
    case 'hover':
      return target!.hover();
    case 'toggle':
    case 'click':
      return target!.click();
    case 'press':
    case 'key':
      return target!.press(step.value ?? 'Space');
    case 'type':
      return target!.fill(step.value!);
    case 'sampleMotion':
      return page.evaluate(
        ({ progress, selector }) => {
          const root = selector ? document.querySelector(selector)! : document.documentElement;
          for (const a of root.getAnimations({ subtree: true })) {
            const duration = a.effect?.getComputedTiming().duration;
            if (typeof duration === 'number') {
              a.pause();
              a.currentTime = duration * progress;
            }
          }
        },
        { progress: step.progress!, selector },
      );
    case 'reducedMotion':
      // Keep samples paused: finishing naturally is not a response to reduced motion.
      return page.emulateMedia({ reducedMotion: 'reduce' });
  }
}
function autoSteps(count: number): Step[] {
  return [
    ...Array.from({ length: Math.min(2, count) }, (_, index) => ({ action: 'hover' as const, index })),
    ...(count ? [{ action: 'Tab' as const }] : []),
    ...[0, 0.5, 1].map((progress) => ({ action: 'sampleMotion' as const, progress })),
    { action: 'reducedMotion' },
  ].slice(0, 7) as Step[];
}

// Follow the actual transformed Vite import graph, not a wildcard over the dev server.
function previewResources(preview: URL, assets: readonly string[]) {
  const modules = new Set<string>();
  const media = new Set(assets.map((path) => new URL(path, preview).href));
  const id = /^\/preview\/([\w-]+)$/.exec(preview.pathname)?.[1];
  if (id) {
    for (const path of ['/@vite/client', '/@react-refresh', '/@virtual:story-entry?id=' + id])
      modules.add(new URL(path, preview).href);
  }
  return {
    admits(url: URL, type: string) {
      if (type === 'script') return modules.has(url.href);
      return ['image', 'stylesheet', 'font', 'media'].includes(type) && media.has(url.href);
    },
    async discover(url: URL, source: string) {
      const { parseSync } = await import('vite');
      const { module } = parseSync('preview.js', source);
      const addImport = (specifier: string) => {
        const imported = new URL(specifier, url);
        // The renderer uses a virtual root. Application and dependency modules are
        // transformed into /@fs/ or /@id/ imports; arbitrary origin paths are not modules.
        if (
          /^\/(?:@fs\/|@id\/|node_modules\/)/.test(imported.pathname) ||
          imported.pathname === '/wrapper-' + id + '.css'
        )
          modules.add(imported.href);
      };
      for (const entry of module.staticImports) addImport(entry.moduleRequest.value);
      for (const declaration of module.staticExports)
        for (const entry of declaration.entries) if (entry.moduleRequest) addImport(entry.moduleRequest.value);
      for (const entry of module.dynamicImports) {
        const literal = source.slice(entry.moduleRequest.start, entry.moduleRequest.end);
        if (/^(["'])[^"']+\1$/.test(literal)) addImport(literal.slice(1, -1));
      }
      // Imported media becomes a URL-exporting module, styles become injected CSS.
      const addMedia = (specifier: string) => {
        if (!/^\/(?:@fs|node_modules)\//.test(specifier)) return;
        const asset = new URL(specifier, preview);
        if (/^\/(?:@fs|node_modules)\//.test(asset.pathname)) media.add(asset.href);
      };
      const exported = /^export default ["']([^"']+)["']/.exec(source)?.[1];
      if (exported && /\.(png|jpe?g|gif|svg|webp|avif|woff2?|ttf|otf|mp[34]|webm|ogg|wav)$/i.test(url.pathname))
        addMedia(exported);
      if (/\.(css|scss|less)$/i.test(url.pathname)) {
        for (const match of source.replaceAll('\\"', '"').matchAll(/url\(\s*["']?([^"')\s]+)/g)) addMedia(match[1]!);
      }
    },
  };
}

export async function captureInteractions(
  context: BrowserContext,
  url: string,
  output: string,
  options: CaptureOptions,
  ready: string,
  waitTime: number,
  selector?: string,
  host?: StyleSystemHost,
): Promise<CaptureMetadata> {
  const { fs } = requireStyleSystemHost(host, 'captureInteractions');
  const start = Date.now();
  const preview = new URL(url);
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(preview.hostname) ||
    !['http:', 'https:'].includes(preview.protocol) ||
    preview.username ||
    preview.password
  )
    throw new Error('Interactions require a loopback preview server');
  const signal = AbortSignal.any([AbortSignal.timeout(15000), ...(options.signal ? [options.signal] : [])]);
  signal.throwIfAborted();
  let closing: Promise<void> | undefined;
  const close = () => {
    closing = context.close().catch(() => {
      log.warn('Capture context cleanup failed during cancellation.');
    });
  };
  signal.addEventListener('abort', close, { once: true });
  const redact = (text: string) => (options.redactText ?? fallback)(text).slice(0, 180);
  const incompleteEvidence: BlockedAsset[] = [];
  let blocked = 0;
  let primary: Page | undefined;
  const resources = previewResources(preview, options.previewAssets ?? []);
  let initial = true;
  try {
    await context.routeWebSocket('**/*', (socket) => {
      blocked++;
      void socket.close();
    });
    await context.route('**/*', async (route) => {
      const request = route.request(),
        resource = new URL(request.url()),
        type = request.resourceType();
      let main = false;
      try {
        main = !!primary && request.frame() === primary.mainFrame();
      } catch {
        /* popup without a frame */
      }
      const documentRequest = initial && type === 'document' && resource.href === preview.href;
      if (
        main &&
        ['GET', 'HEAD'].includes(request.method()) &&
        (resource.protocol === 'data:' ||
          resource.protocol === 'blob:' ||
          (resource.origin === preview.origin && (documentRequest || resources.admits(resource, type))))
      ) {
        if (documentRequest) initial = false;
        // route.continue follows redirects without re-running the context fence.
        try {
          const response = await route.fetch({ maxRedirects: 0, timeout: 10000 });
          if (response.status() < 300 || response.status() >= 400) {
            if (type === 'script') await resources.discover(resource, await response.text());
            await route.fulfill({ response });
            return;
          }
        } catch {
          log.warn('Capture resource request failed and was blocked.');
        }
      }
      blocked++;
      if (['font', 'image', 'stylesheet'].includes(type) && incompleteEvidence.length < 6) {
        const font = type === 'font' || /fonts\.|\.woff/i.test(resource.href);
        incompleteEvidence.push({
          kind: font ? 'font-blocked' : 'external-asset-blocked',
          url: redact(resource.origin + resource.pathname),
          impact: font
            ? 'Font unavailable; exclude typography findings'
            : 'Asset missing; exclude dependent visual findings',
        });
      }
      await route.abort().catch(() => undefined);
    });
    primary = await context.newPage();
    const page = primary;
    const secondary = (p: Page) => {
      if (p !== page) {
        blocked++;
        void p.close().catch(() => undefined);
      }
    };
    context.on('page', secondary);
    page.on('popup', secondary);
    const consoleErrors: string[] = [],
      pageErrors: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error' && consoleErrors.length < 5) consoleErrors.push(redact(message.text()));
    });
    page.on('pageerror', (error) => {
      if (pageErrors.length < 5) pageErrors.push(redact(error.message));
    });
    await page.goto(url, { waitUntil: 'load' });
    await page.locator('#root > *,vite-error-overlay').first().waitFor({ state: 'attached', timeout: 10000 });
    if (await page.locator('vite-error-overlay').count()) throw new Error('Preview failed to mount');
    await page.evaluate(ready);
    if (waitTime) await page.waitForTimeout(waitTime);
    page.setDefaultTimeout(900);
    const crop = selector ? page.locator('css=' + selector) : undefined;
    const screenshot = () => (crop ? crop.screenshot({ type: 'png' }) : page.screenshot({ type: 'png' }));
    const measureMotion = () =>
      page.evaluate((selector) => {
        const root = selector ? document.querySelector(selector)! : document.documentElement;
        const animations = root.getAnimations({ subtree: true }).filter((a) => a.playState !== 'finished');
        return {
          reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
          animations: animations.map((a) => {
            const timing = a.effect?.getComputedTiming();
            return {
              duration: timing?.duration,
              iterations: String(timing?.iterations),
              rate: a.playbackRate,
              state: a.playState,
            };
          }),
        };
      }, selector);
    const candidates = controls(page, selector);
    const steps: Step[] = [
      { action: 'rest' },
      ...(options.plan.policy === 'safe-auto' ? autoSteps(await candidates.count()) : options.plan.steps),
    ];
    if (steps.length > 8) throw new Error('Interaction frame limit exceeded');
    const interactionPlanDigest = await digest(JSON.stringify([selector, steps]));
    const frameManifest: InteractionFrame[] = [];
    const provider = options.captureProvider?.();
    let total = 0,
      previous = '';
    options.onStepsStarted?.();
    for (const [index, step] of steps.entries()) {
      signal.throwIfAborted();
      const before = blocked;
      let target =
        'index' in step && step.index !== undefined
          ? candidates.nth(step.index)
          : 'selector' in step && step.selector
            ? page.locator('css=' + step.selector)
            : 'role' in step && step.role
              ? page.getByRole(step.role, { name: step.accessibleName, exact: true })
              : undefined;
      if (target) target = scoped(target, page, selector);
      const old = frameManifest.at(-1)?.descriptors ?? [];
      let targetIdentity: Geometry | undefined;
      let outcome: Outcome | undefined;
      let motionBaseline: Awaited<ReturnType<typeof measureMotion>> | undefined;
      const snapshot = async () => {
        const descriptors: Geometry[] = [];
        const count = Math.min(3, await candidates.count());
        for (let i = 0; i < count; i++)
          descriptors.push(await geometry(candidates.nth(i), old, !!options.touch, redact, selector));
        if (
          targetIdentity &&
          !descriptors.some((item) => item.elementRef === targetIdentity?.elementRef) &&
          target &&
          (await target.count()) === 1
        )
          descriptors.push(await geometry(target, old, !!options.touch, redact, selector));
        const motion = await measureMotion();
        const activeAnimations = motion.animations.length;
        const png = await screenshot();
        const sha256 = await digest(png);
        const content = crop ? await crop.evaluate((el) => el.outerHTML) : await page.content();
        const state = await digest(
          JSON.stringify([
            sha256,
            content,
            descriptors.map((item) => ({ ...item, layoutShiftScore: undefined })),
            motion.animations,
          ]),
        );
        return { descriptors, activeAnimations, png, sha256, state, motion };
      };
      try {
        if (target) {
          if ((await target.count()) !== 1 || !(await target.isVisible())) outcome = 'missing-target';
          else targetIdentity = await geometry(target, old, !!options.touch, redact, selector);
        }
        if (!outcome) {
          // Pointer movement alone is not evidence that a click changed the control.
          if (target && (step.action === 'click' || step.action === 'toggle')) {
            await target.hover();
            previous = (await snapshot()).state;
          }
          if (step.action === 'reducedMotion') motionBaseline = await measureMotion();
          const runDefault = () => perform(page, step, target, selector);
          if (provider && index) {
            // A provider that ignores its signal cannot hold the capture lease past the deadline.
            signal.throwIfAborted();
            await Effect.runPromise(
              Effect.raceFirst(
                Effect.tryPromise({
                  try: () => provider({ page, target, step, signal, runDefault }),
                  catch: (error) => ({ _tag: 'ProviderError' as const, error }),
                }),
                Effect.callback<never, { readonly _tag: 'AbortError'; readonly error: unknown }>((resume) => {
                  const cancel = () => resume(Effect.fail({ _tag: 'AbortError', error: signal.reason }));
                  signal.addEventListener('abort', cancel, { once: true });
                  return Effect.sync(() => {
                    signal.removeEventListener('abort', cancel);
                  });
                }),
              ),
            ).catch((failure: unknown) => {
              throw typeof failure === 'object' && failure !== null && '_tag' in failure && 'error' in failure
                ? failure.error
                : failure;
            });
          } else await runDefault();
          if (step.action === 'Tab') {
            target = scoped(page.locator(':focus-visible'), page, selector);
            if ((await target.count()) === 1)
              targetIdentity = await geometry(target, old, !!options.touch, redact, selector);
            else outcome = 'missing-target';
          }
        }
      } catch (error) {
        signal.throwIfAborted();
        log.warn('Interaction failed', error instanceof Error ? error.name : typeof error);
        outcome = 'unsupported';
      }
      await page.waitForTimeout(40);
      const { descriptors, activeAnimations, png, sha256, state, motion } = await snapshot();
      total += png.length;
      if (png.length > 5 * 1024 ** 2 || total > 24 * 1024 ** 2) throw new Error('Interaction image budget exceeded');
      if (blocked > before) outcome = 'blocked-side-effect';
      const pinned =
        targetIdentity &&
        Object.keys(targetIdentity.ariaState).some((key) =>
          ['aria-checked', 'aria-pressed', 'aria-expanded', 'aria-selected'].includes(key),
        );
      outcome ??=
        state !== previous
          ? 'captured'
          : pinned && ['click', 'toggle', 'press', 'key'].includes(step.action)
            ? 'pinned-state'
            : 'no-op';
      previous = state;
      const label = step.action === 'sampleMotion' ? 'sampleMotion-' + step.progress : step.action;
      const frameId = index === 0 ? 'rest' : 'step-' + index;
      const path = index ? output + '.' + frameId + '.png' : output;
      const frame: InteractionFrame = {
        frameId,
        label,
        step: index,
        path,
        sha256,
        elapsedMs: Date.now() - start,
        viewport: { width: png.readUInt32BE(16), height: png.readUInt32BE(20) },
        stepDescriptor: {
          stepId: frameId,
          action: label,
          targetElementRef: targetIdentity?.elementRef,
          interactionPlanDigest,
        },
        targetIdentity,
        stepOutcome: outcome,
        descriptors,
        activeAnimations,
        // Only a verified preference change with a held, nonzero baseline can
        // establish suppression. Unknown is distinct from a pass on a static page.
        reducedMotionRespected:
          motionBaseline &&
          !motionBaseline.reduced &&
          motion.reduced &&
          motionBaseline.animations.some((a) => a.state === 'paused' && Number(a.duration) > 0 && a.rate !== 0) &&
          outcome !== 'unsupported' &&
          outcome !== 'blocked-side-effect'
            ? activeAnimations === 0
            : undefined,
        consoleErrors: consoleErrors.splice(0),
        pageErrors: pageErrors.splice(0),
        incompleteEvidence: [...incompleteEvidence],
      };
      frameManifest.push(frame);
      if (utf8ByteLength(JSON.stringify({ frameManifest, incompleteEvidence })) > 65000)
        throw new Error('Interaction telemetry budget exceeded');
      await fs.writeFile(path, png);
    }
    signal.throwIfAborted();
    return {
      capturePolicy: options.plan.policy,
      interactionCoverage:
        incompleteEvidence.length || frameManifest.some((f) => f.stepOutcome !== 'captured' || f.pageErrors.length)
          ? 'partial'
          : 'captured',
      incompleteEvidence,
      frameManifest,
    };
  } finally {
    signal.removeEventListener('abort', close);
    await closing;
  }
}
