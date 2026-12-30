/**
 * Keep the user's frontmost app in front while a headed browser launches.
 *
 * macOS raises a freshly spawned GUI process (Chrome, Playwright Chromium) to the
 * front. We note the frontmost app and the apps already running, and when an app
 * that started during the launch takes the front, we hand focus back. Switching to
 * an app that was already running is the user's choice and is left alone.
 * Other platforms do nothing.
 */

import { Context } from 'effect';

import type { ProcessExecFile } from './processTree.js';

export class PreserveFocusExecFile extends Context.Service<PreserveFocusExecFile, ProcessExecFile>()(
  'browse/PreserveFocusExecFile',
) {}

let boundExecFile: ProcessExecFile | undefined;

/** Bind the host process-execution function used to preserve macOS focus during browser launches. */
export function bindPreserveFocusExecFile(execFile: ProcessExecFile | undefined): void {
  boundExecFile = execFile;
}

const ASN_PATTERN = /ASN:0x[0-9a-f]+-0x[0-9a-f]+/gi;

async function lsappinfo(execFile: ProcessExecFile, ...args: string[]): Promise<string> {
  return (await execFile('lsappinfo', args)).stdout;
}

async function frontAsn(execFile: ProcessExecFile): Promise<string | undefined> {
  return (await lsappinfo(execFile, 'front').catch(() => '')).match(ASN_PATTERN)?.[0];
}

async function activateAsn(execFile: ProcessExecFile, asn: string): Promise<void> {
  const pid = Number((await lsappinfo(execFile, 'info', '-only', 'pid', asn).catch(() => '')).match(/=\s*(\d+)/)?.[1]);
  if (!Number.isInteger(pid) || pid <= 0) return;
  // NSRunningApplication.activate needs no Automation permission, unlike `tell application ... to activate`.
  const script = `ObjC.import("AppKit"); $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid}).activateWithOptions(2)`;
  await execFile('osascript', ['-l', 'JavaScript', '-e', script]).catch(() => undefined);
}

/**
 * Run `launch` and hand focus back whenever a newly started app takes the front,
 * polling during the launch so a new window holds focus for at most one poll.
 * ponytail: the window can still flash in front for ~250 ms. Launching through `open -g`
 * would avoid that, but it loses the ChildProcess handle the browser lifecycle depends on.
 */
export async function withPreservedFocus<T>(
  launch: () => Promise<T>,
  execFile?: ProcessExecFile,
  platform?: string,
): Promise<T> {
  if (platform !== 'darwin') {
    return launch();
  }
  const run = execFile ?? boundExecFile;
  if (!run) {
    return launch();
  }
  const before = await frontAsn(run);
  if (!before) {
    return launch();
  }
  const running = new Set((await lsappinfo(run, 'visibleProcessList').catch(() => '')).match(ASN_PATTERN) ?? []);
  running.add(before);
  const restoreIfStolen = async (): Promise<void> => {
    const current = await frontAsn(run);
    if (current && !running.has(current)) {
      await activateAsn(run, before);
    }
  };

  let polling = Promise.resolve();
  const timer = setInterval(() => {
    polling = polling.then(restoreIfStolen);
  }, 250);
  try {
    return await launch();
  } finally {
    clearInterval(timer);
    await polling;
    await restoreIfStolen();
  }
}
