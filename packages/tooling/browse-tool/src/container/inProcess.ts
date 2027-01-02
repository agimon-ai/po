import { coerceArgs, formatZodError } from '@agimon-ai/foundation-validator';
/**
 * In-process helpers for a host that drives a `BrowseRuntime` directly
 * (po-browse code mode) instead of through the HTTP daemon.
 */
import { Effect } from 'effect';
import { z } from 'zod';

import { nodeCurrentPid, nodeIsProcessAlive, nodeKillProcess, nodeReadFileBytes, nodeToolFs } from '../bin/nodeHost.js';
import { ExtensionPageProxy } from '../services/ExtensionPageProxy.js';
import type { PageEntry } from '../services/PageRegistry.js';
import type { Tool } from '../types/index.js';
import { currentLiveRetention } from '../utils/ownerContext.js';
import type { BrowseRuntime } from './index.js';
const SCREENSHOT_TOOL = 'browser_screenshot';
const SCREENSHOT_SAVED = /^Screenshot saved to: (.+)$/mu;
const DEFAULT_CLOSE_TIMEOUT_MS = 1200;
const DISPOSE_TIMEOUT_MS = 300;

export interface BrowseToolImage {
  data: string;
  mimeType: string;
}

/** A tool result as plain values: its text, and any images it produced. */
export interface BrowseToolOutput {
  text: string;
  images: BrowseToolImage[];
}

export interface CallBrowseToolOptions {
  /** Overrides reading a saved screenshot file back as bytes. */
  readonly readFile?: (filePath: string) => Promise<Uint8Array>;
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

/**
 * Validates `input` against the tool's schema, runs it, and returns its text and images.
 * Throws with the tool's message when the result is an error. A Playwright screenshot is
 * saved to disk by the tool, so the file is read back as an image.
 */
export async function callBrowseTool(
  tool: Tool,
  input: Record<string, unknown>,
  options: CallBrowseToolOptions = {},
): Promise<BrowseToolOutput> {
  if (currentLiveRetention() !== undefined) throw new Error('live_browse_member_not_allowed');
  const name = tool.getDefinition().name;
  const schema = tool.getInputSchema();
  let args: Record<string, unknown>;
  try {
    args = schema.parse(coerceArgs(input, schema));
  } catch (error: unknown) {
    if (error instanceof z.ZodError) throw new Error(formatZodError(error, { schemaName: name, schema }));
    throw error instanceof Error ? error : new Error(String(error));
  }
  const result = await tool.execute(args);
  const text: string[] = [];
  const images: BrowseToolImage[] = [];
  for (const item of result.content) {
    if (item.type === 'text') text.push(item.text);
    else if (item.type === 'image') images.push({ data: item.data, mimeType: item.mimeType });
  }
  const output = { text: text.join('\n'), images };
  if (result.isError) throw new Error(output.text || `${name} failed.`);
  const saved = name === SCREENSHOT_TOOL && images.length === 0 ? SCREENSHOT_SAVED.exec(output.text)?.[1] : undefined;
  if (saved) {
    const mimeType = args.type === 'jpeg' ? 'image/jpeg' : 'image/png';
    const readFileBytes = options.readFile ?? nodeReadFileBytes;
    images.push({ data: bytesToBase64(await readFileBytes(saved.trim())), mimeType });
  }
  return output;
}

/** The live page behind a registry entry: Playwright's `Page`, or an extension proxy aimed at the tab. */
export function livePage(runtime: BrowseRuntime, entry: PageEntry): unknown {
  if (entry.page) return entry.page;
  const proxy = new ExtensionPageProxy(runtime.extensionTaskQueue, runtime.paths, runtime.toolFs ?? nodeToolFs());
  proxy.setTarget(entry.id, entry.browserId, entry.url);
  return proxy;
}

export interface BrowseShutdownOptions {
  /** Cap on each browser close. Defaults to 1200 ms. */
  closeTimeoutMs?: number;
  isAlive?: (pid: number) => boolean;
  kill?: (pid: number) => unknown;
  currentPid?: number;
}
/** `work`'s value, or `fallback` once `ms` passes or `work` rejects. */
function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Effect.runPromise(
    Effect.raceFirst(
      Effect.promise(() => work.catch(() => fallback)),
      Effect.sleep(ms).pipe(Effect.as(fallback)),
    ),
  );
}

function capped(work: Promise<unknown>, ms: number): Promise<unknown> {
  return within(work, ms, undefined);
}

/**
 * Bounded shutdown: closes every browser in parallel with a cap each, SIGKILLs any
 * registered pid still alive, releases the registry rows, then disposes the runtime.
 * What still slips through is left to the next start's orphan reconcile.
 */
export async function shutdownBrowseRuntime(
  runtime: BrowseRuntime,
  options: BrowseShutdownOptions = {},
): Promise<void> {
  const cap = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
  const alive = options.isAlive ?? nodeIsProcessAlive;
  const killPid = options.kill ?? nodeKillProcess;
  const currentPid = options.currentPid ?? nodeCurrentPid();
  runtime.idleCleanup.stop();
  runtime.webSocketHub.stopLivenessSweep();
  const browsers = runtime.browserService
    .listBrowsers()
    .map(({ id, pid, externalProcess }) => ({ id, pid, externalProcess }));
  const stealth = runtime.stealthLauncher.listBrowsers().map(({ id, pid }) => ({ id, pid }));
  const rows = Promise.all(
    browsers.map(async (browser) => {
      if (browser.pid || browser.externalProcess) return browser;
      const row = await runtime.browserProcessRegistry.findBrowserProcess(browser.id).catch(() => undefined);
      return { ...browser, pid: row?.metadata?.serverPid === currentPid ? row.pid : undefined };
    }),
  );
  await Promise.all([
    ...browsers.map(({ id }) => capped(runtime.browserService.closeBrowser(id), cap)),
    ...stealth.map(({ id }) => capped(runtime.stealthLauncher.close(id), cap)),
    capped(runtime.webServerManager.stopServer(), cap),
  ]);
  const registered = await within(rows, DISPOSE_TIMEOUT_MS, browsers);
  const owned = registered.filter(({ pid, externalProcess }) => pid && !externalProcess);
  for (const { pid } of [...owned, ...stealth]) {
    if (pid && alive(pid)) killPid(pid);
  }
  await capped(
    Promise.all(
      owned.map(({ id, pid }) =>
        runtime.browserProcessRegistry.releaseBrowserProcess(id, { pid }).catch(() => undefined),
      ),
    ),
    DISPOSE_TIMEOUT_MS,
  );
  await capped(runtime.dispose(), DISPOSE_TIMEOUT_MS);
}
