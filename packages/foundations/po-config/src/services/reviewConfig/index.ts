import { BACKGROUND_CONTEXT, readTextIfExists, withAbortSignal } from '@agimon-ai/po-core/platform';
import { Cause, Exit } from 'effect';
import { Digest } from 'effect/crypto';
import { parse } from 'yaml';

import type { PoConfigContext } from '../../types/config';
import { PO_PLANNING_THINKING_LEVELS } from '../configPolicy';
import { readPackageConfigurations, readPresetsConfig } from '../presetConfig';
import type { ReviewConfigOptions, ReviewConfigService, ReviewModelCandidate } from './type';

const names = ['po-review', 'po-lint', 'vibe-lint'];
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function timeout(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : undefined;
}
function models(value: unknown): string[] {
  return (Array.isArray(value) ? value : [value]).flatMap((item) =>
    typeof item === 'string' && item.trim() ? [item.trim()] : [],
  );
}

export function parseReviewPolicy(text: string, file: string): ReviewModelCandidate[] | undefined {
  if (text.length > 1024 * 1024) throw new Error(`Review policy too large: ${file}`);
  let document: unknown;
  try {
    document = parse(text, { maxAliasCount: 50, prettyErrors: false });
  } catch (cause) {
    throw new Error(`Invalid review policy YAML at ${file}`, { cause });
  }
  if (document == null) return undefined;
  if (!record(document) || (document.llm !== undefined && !record(document.llm)))
    throw new Error(`Invalid review policy at ${file}: expected a mapping`);
  const providers = document.llm?.providers;
  if (providers === undefined) return document.root === true ? [] : undefined;
  if (!Array.isArray(providers)) throw new Error(`Invalid llm.providers at ${file}: expected a list`);
  const candidates: ReviewModelCandidate[] = [];
  for (const entry of providers) {
    if (!record(entry) || typeof entry.model !== 'string' || !entry.model.trim()) continue;
    const provider = typeof entry.provider === 'string' ? entry.provider.trim() : '';
    if (entry.provider !== undefined && (!provider || provider.includes('/'))) continue;
    const thinking = PO_PLANNING_THINKING_LEVELS.find((level) => level === entry.thinking);
    if (entry.thinking !== undefined && !thinking) continue;
    const tool = typeof entry.tool === 'string' ? entry.tool.trim() : undefined;
    const timeoutMs = timeout(entry.timeout);
    candidates.push({
      model: provider ? `${provider}/${entry.model.trim()}` : entry.model.trim(),
      ...(thinking ? { thinking } : {}),
      allowHyphenThinking: true,
      ...(tool ? { tool } : {}),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  }
  return candidates;
}

// Walk highest priority first. A declared list (including []) or root cutoff
// settles this one field without loading any shadowed files or resolving extends.
async function providers(options: ReviewConfigOptions, workspaceRoot: string, directory: string, signal: AbortSignal) {
  const { path, fs, homeDirectory } = options;
  const root = path.resolve(workspaceRoot);
  let current = path.resolve(root, directory);
  const relative = path.relative(root, current);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return [];
  const io = withAbortSignal(signal, BACKGROUND_CONTEXT);
  async function read(folder: string, hidden: boolean) {
    for (const name of names) {
      signal.throwIfAborted();
      const file = hidden ? path.join(folder, `.${name}`, 'config.yaml') : path.join(folder, `${name}.config.yaml`);
      const text = await readTextIfExists(fs, file, io);
      if (text !== undefined)
        return options.parseReview ? options.parseReview(file, text) : parseReviewPolicy(text, file);
    }
    return undefined;
  }
  for (let depth = 0; current !== root; depth++) {
    if (depth >= 128) throw new Error('Review policy directory hierarchy too deep');
    const result = await read(current, false);
    if (result) return result;
    current = path.dirname(current);
  }
  return (
    (await read(root, true)) ??
    (await read(root, false)) ??
    (homeDirectory ? await read(homeDirectory, true) : undefined) ??
    []
  );
}

async function presets(options: ReviewConfigOptions, snapshot: PoConfigContext, signal: AbortSignal) {
  const { fs, homeDirectory, environment } = options;
  const { layers } = snapshot.harness;
  const root = snapshot.harness.root ?? options.workspaceRoot;
  if (!root || !homeDirectory) return {};
  const io = withAbortSignal(signal, BACKGROUND_CONTEXT);
  const config = await readPresetsConfig(fs, root, io, { path: options.path, homeDirectory, environment });
  async function read(name: string) {
    signal.throwIfAborted();
    const entries = await readPackageConfigurations(fs, config, [...layers], name, io, options.path);
    return entries.reduce<Record<string, unknown>>((merged, entry) => ({ ...merged, ...entry.config }), {});
  }
  const lint = await read('@agimon-ai/po-lint');
  return {
    lint: models(lint.reviewModel),
    lintTimeout: timeout(lint.reviewTimeoutMs),
  };
}

async function identity({ digest, invocation }: ReviewConfigOptions, value: unknown, signal: AbortSignal) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  if (digest && invocation) {
    const result = await invocation.runExit(digest.digestHex(Digest.sha256, bytes), { signal });
    if (Exit.isFailure(result)) {
      const error = Cause.squash(result.cause);
      throw error instanceof Error ? error : new Error('Review policy digest failed', { cause: error });
    }
    return result.value;
  }
  const hash = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function createReviewConfigService(options: ReviewConfigOptions): ReviewConfigService {
  const lifetime = new AbortController();
  const cache = new WeakMap<PoConfigContext, Awaited<ReturnType<typeof presets>>>();
  return {
    dispose: () => lifetime.abort(),
    readStoryConsent: options.readStoryConsent ?? (async () => undefined),
    resolveFeature(id, { defaultEnabled, defaultTrigger = 'artifact' }) {
      const sources = options.getTrustedFeatureSources?.();
      const host = sources?.host?.[id];
      const workspace = sources?.workspace?.[id];
      return {
        enabled: workspace?.enabled ?? host?.enabled ?? defaultEnabled,
        models: [...(workspace?.models ?? host?.models ?? [])],
        enabledOrigin:
          workspace?.enabled !== undefined ? 'workspace' : host?.enabled !== undefined ? 'host' : 'default',
        fallbackModels: [...(workspace?.fallbackModels ?? host?.fallbackModels ?? [])],
        trigger: workspace?.trigger ?? host?.trigger ?? defaultTrigger,
        fallbackModelsOrigin:
          workspace?.fallbackModels !== undefined
            ? 'workspace'
            : host?.fallbackModels !== undefined
              ? 'host'
              : 'default',
        triggerOrigin:
          workspace?.trigger !== undefined ? 'workspace' : host?.trigger !== undefined ? 'host' : 'default',
        modelsOrigin: workspace?.models !== undefined ? 'workspace' : host?.models !== undefined ? 'host' : 'default',
      };
    },
    async resolve(input) {
      const signal = input.signal ? AbortSignal.any([lifetime.signal, input.signal]) : lifetime.signal;
      signal.throwIfAborted();
      const snapshot = options.getConfigService()?.getSnapshot();
      const root = snapshot && (snapshot.harness.root ?? options.workspaceRoot);
      const candidates: ReviewModelCandidate[] = root ? await providers(options, root, input.directory, signal) : [];
      signal.throwIfAborted();
      let preset = snapshot && cache.get(snapshot);
      if (snapshot && !preset) {
        preset = await presets(options, snapshot, signal);
        signal.throwIfAborted();
        cache.set(snapshot, preset);
      }
      const { review, subagents } = snapshot?.settings ?? {};
      function add(model?: string, thinking?: ReviewModelCandidate['thinking']) {
        if (model) candidates.push(thinking ? { model, thinking } : { model });
      }
      for (const model of preset?.lint ?? []) add(model);
      add(review?.model, review?.thinking);
      for (const model of review?.fallbackModels ?? []) add(model);
      add(subagents?.model, subagents?.thinking);
      for (const model of subagents?.fallbackModels ?? []) add(model);
      const timeoutMs = preset?.lintTimeout ?? review?.timeoutMs;
      const fallback = review?.fallback;
      const key = await identity(options, { candidates, timeoutMs, fallback }, signal);
      signal.throwIfAborted();
      return { candidates, timeoutMs, fallback, identity: key };
    },
  };
}
