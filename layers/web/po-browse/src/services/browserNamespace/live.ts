import { dispatchLiveExtensionWrite, isCaptureSuppressed, runWithOwner } from '@agimon-ai/po-browse-tool';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';

import type { BrowseHost } from '../browseRuntime/type';
import { BROWSER_ACCESS } from './access';

type Viewport = NonNullable<Awaited<ReturnType<BrowseHost['runtime']['browserService']['liveViewport']>>>;
interface LiveRun extends PoCodemodeRun {
  readonly liveRetention: 'ephemeral' | 'record';
  readonly liveBrowse: {
    readonly control: boolean;
    verifyWindow(bounds: Viewport['bounds']): Promise<number | undefined>;
    readonly fence: { check(): void; markDispatchStarted(): void };
  };
}
export const LIVE_BROWSE_ALLOWLIST = ['snapshot', 'inspect', 'click', 'fill', 'pressKey', 'navigate'] as const;
const unsupported = 'unsupported_browse_target_mapping';
export function isLiveRun(run: PoCodemodeRun): run is LiveRun {
  return 'liveRetention' in run || 'liveBrowse' in run;
}

async function verifyBrowseTargetScope(
  host: BrowseHost,
  run: LiveRun,
  pageId: string,
  check: () => void,
  read: boolean,
) {
  const owner = 'po-' + run.sessionId;
  const { runtime } = host;
  const entry = runtime.pageRegistry.get(pageId);
  const { liveBrowse, liveRetention } = run;
  const fence = liveBrowse?.fence;
  const validate = () => {
    check();
    run.signal.throwIfAborted();
    if (
      !pageId ||
      typeof pageId !== 'string' ||
      !run.sessionId ||
      !liveBrowse ||
      run.liveBrowse !== liveBrowse ||
      run.liveRetention !== liveRetention ||
      liveBrowse.fence !== fence ||
      !['ephemeral', 'record'].includes(liveRetention) ||
      host.contained ||
      host.closing.aborted ||
      host.isOwnerClosing?.(owner) ||
      !entry ||
      runtime.pageRegistry.get(pageId) !== entry ||
      entry.ownerId !== owner ||
      isCaptureSuppressed(pageId)
    )
      throw new Error(unsupported);
    liveBrowse.fence.check();
  };
  validate();
  const view = await host.runPage(owner, pageId, () =>
    runtime.browserService.liveViewport(owner, pageId, liveRetention, read),
  );
  validate();
  if (!view) throw new Error(unsupported);
  const windowId = await liveBrowse.verifyWindow(Object.freeze(view.bounds));
  validate();
  if (!windowId || !Number.isSafeInteger(windowId) || windowId < 1) throw new Error(unsupported);
  return { entry, view, windowId, validate };
}

export function ownedPageInspector(host: BrowseHost, sessionId: string | undefined, retired: AbortSignal) {
  return async (run: PoCodemodeRun, pageId: string) => {
    if (!sessionId || sessionId !== run.sessionId || !isLiveRun(run)) return;
    try {
      const { entry, view, windowId } = await verifyBrowseTargetScope(
        host,
        run,
        pageId,
        () => retired.throwIfAborted(),
        false,
      );
      const target =
        run.liveBrowse.control === true &&
        entry?.extensionTabId === view.bounds.tabId &&
        host.qualifiedLiveExtension?.(pageId, view.bounds.tabId, windowId, run.liveRetention);
      if (target) target.check();
      return {
        pageId,
        active: true as const,
        windowId,
        recording: view.recording,
        ...(target ? { writeQualified: true as const } : {}),
      };
    } catch {
      return undefined;
    }
  };
}

/** Separate path: never enter ordinary form review capture/evidence, tmp files,
 * diff snapshots, recording, network tools or the general browser namespace. */
export function liveMembers(host: BrowseHost, run: LiveRun, current: () => boolean) {
  let disposed = false;
  run.onDispose(() => {
    disposed = true;
  });
  const check = () => {
    if (disposed || !current()) throw new Error(unsupported);
  };
  return Object.fromEntries(
    LIVE_BROWSE_ALLOWLIST.map((name) => [
      name === 'inspect' ? 'inspectElement' : name,
      async (input: Record<string, unknown> = {}) => {
        const { pageId, selector, role } = input;
        if (typeof pageId !== 'string' || !pageId.trim()) throw new Error(unsupported);
        if (!run.operation) throw new Error('live_browse_operation_required');
        const write = name !== 'snapshot' && name !== 'inspect';
        if (BROWSER_ACCESS.resolve(name).effect !== (write ? 'write' : 'read')) throw new Error(unsupported);
        if (write) {
          if (run.liveBrowse?.control !== true) throw new Error('live_browse_control_required');
          // Neither an extension queue nor Playwright auto-wait is a synchronous OS fence.
          if (!host.qualifiedLiveExtension) throw new Error('live_browse_write_not_qualified');
        }
        if (
          name === 'inspect' &&
          (input.markRef !== false ||
            Object.keys(input).some((k) => !['pageId', 'markRef', 'selector', 'role'].includes(k)) ||
            !(
              (['button', 'summary', 'a'].includes(String(selector)) && role === undefined) ||
              (['link', 'button'].includes(String(role)) && selector === undefined)
            ))
        )
          throw new Error('live_browse_locator_not_allowed');
        const request = Object.freeze({ ...input });
        const before = await verifyBrowseTargetScope(host, run, pageId, check, false);
        if (before.view.recording && run.liveRetention === 'ephemeral') throw new Error('live_browse_recording_active');
        const verify = async (read: boolean) => {
          const after = await verifyBrowseTargetScope(host, run, pageId, check, read);
          if (
            after.entry !== before.entry ||
            after.windowId !== before.windowId ||
            after.view.recording !== before.view.recording ||
            JSON.stringify(after.view.bounds) !== JSON.stringify(before.view.bounds)
          )
            throw new Error(unsupported);
          return after.view.controls;
        };
        const args = [{ pageId }];
        const refuse = () => {
          throw new Error('live_browse_patch_not_allowed');
        };
        // Keep even the projected viewport out of operation receipts, hooks and evidence.
        let output: string | undefined;
        const operation = run.operation.bind(run);
        let started = false;
        try {
          await runWithOwner(
            'po-' + run.sessionId,
            () =>
              operation(
                {
                  name: 'browser.' + name,
                  args,
                  facts: { pageId, action: name },
                  validateArgs: refuse,
                  redactFeedback: () => '[private]',
                },
                async (actual) => {
                  if (actual !== args) refuse();
                  await verify(false);
                  if (write) {
                    const { tabId } = before.view.bounds;
                    const target = host.qualifiedLiveExtension?.(pageId, tabId, before.windowId, run.liveRetention);
                    if (!target) throw new Error('live_browse_write_not_qualified');
                    const fence = Object.freeze({
                      check() {
                        before.validate();
                        if (run.liveBrowse.control !== true || before.entry?.extensionTabId !== tabId)
                          throw new Error(unsupported);
                        target.check();
                      },
                      markDispatchStarted() {
                        if (started) throw new Error(unsupported);
                        run.liveBrowse.fence.markDispatchStarted();
                        started = true;
                      },
                    });
                    await host.runPage('po-' + run.sessionId, pageId, () =>
                      dispatchLiveExtensionWrite(target, tabId, name, request, fence),
                    );
                    fence.check();
                    output = '';
                    return;
                  }
                  const controls = await verify(true);
                  if (name === 'snapshot') {
                    output = JSON.stringify(controls);
                    return;
                  }
                  const matches = controls.filter((item) =>
                    selector !== undefined ? item.tagName === selector : item.role === role,
                  );
                  output = JSON.stringify({
                    matched: matches.length > 0,
                    matchCount: matches.length,
                    element: matches[0],
                  });
                },
              ),
            undefined,
            undefined,
            undefined,
            run.liveRetention,
          );
          await verify(false);
          if (output === undefined) throw new Error(unsupported);
          return output;
        } catch (error) {
          if (started) throw new Error('uncertain');
          throw error;
        }
      },
    ]),
  );
}
