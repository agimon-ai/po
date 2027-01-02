import { loadTokenCounter, TOKEN_ESTIMATOR } from '@agimon-ai/po-agent/tokenCount';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';

import type { PoHeadlessSelection } from '../../../exports/headless';
import type { PoPlatform } from '../../../schemas/platform';
import { buildContextDetail } from '../../../services/contextDetail';
import { writeContextDetail } from '../../../services/contextDetailStore';
import { PO_CONTEXT_ENTRY_TYPE, projectContext } from '../../../services/contextProjection';
import { requirePath } from '../../../services/platformFiles/path';
import { type ToolEntry, type ToolCost, tokensForTool } from '../../../services/toolInventory';
import type { ContextPromptStage } from '../../../types/contextApi';
import type { DirectHarnessRuntime } from '../../../types/server/directHarnessRuntime';
import type { HeadlessModelDependencies } from '../types/headlessSessionHost';
import { HeadlessHost } from './headlessHost';

/** The prompt a host has to show, and how complete it is. */
export interface HeadlessSystemPrompt {
  readonly text: string;
  readonly stage: ContextPromptStage;
  /** Includes contribution changes even when the assembled text stays identical. */
  readonly revision?: number;
}

/** Compare ordered, JSON-shaped metadata without constructing a second wire payload. */
export function sameCompositionData(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left))
    return (
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, i) => sameCompositionData(item, right[i]))
    );
  if (Array.isArray(right)) return false;
  const keys = Object.keys(left);
  const other = Object.keys(right);
  return (
    keys.length === other.length &&
    keys.every((key, i) => key === other[i] && sameCompositionData(Reflect.get(left, key), Reflect.get(right, key)))
  );
}

// Keep immutable strings by reference (including resource bodies), not another
// structured-cloned copy of all the prose in a session.
function captureComposition(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(captureComposition);
  return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, captureComposition(part)]));
}

export function createHeadlessCompositionPublisher(
  runtime: Pick<DirectHarnessRuntime, 'sessionId' | 'appendCustomEntry'>,
  host: HeadlessHost,
  environment: Readonly<Record<string, string | undefined>>,
  platform: PoPlatform,
  groups: (
    selection: PoHeadlessSelection,
  ) => import('../../../services/contextProjection').ContextProjectionInput['groups'],
  readSystemPrompt: () => HeadlessSystemPrompt | undefined,
  readRequestedProfile: () => string | null | undefined,
  alive: () => boolean,
): (selection?: PoHeadlessSelection) => Promise<void> {
  let contextRevision = 0;
  let publishedContext: { counter: (text: string) => number; data: unknown } | undefined;
  // Publishes overlap: a selection settling and a turn building its prompt can
  // both ask at once, and each awaits the journal before recording what it
  // published. Run them one after another so the second sees the first's
  // revision rather than spending one of its own on the same composition.
  let tail: Promise<void> = Promise.resolve();

  const publish = async (selection: PoHeadlessSelection, generation: number): Promise<void> => {
    const current = () => {
      const status = host.status;
      const ready =
        status.ready ||
        (status.error === undefined &&
          status.appliedRevision === generation &&
          status.requestedRevision === generation &&
          status.applyingRevision === generation);
      return alive() && ready && status.appliedRevision === generation;
    };
    if (!current()) return;
    const countTokens = await loadTokenCounter();
    if (!current()) return;
    const inventory = host.getContextInventory(selection, countTokens);
    const prompt = readSystemPrompt();
    const requestedProfile = readRequestedProfile();
    const contextGroups = groups(selection);
    const data = {
      selection,
      revision: host.promptCompositionRevision,
      inventory,
      requestedProfile,
      groups: contextGroups,
      resources: host.appliedResources,
      estimator: TOKEN_ESTIMATOR,
      prompt,
    };
    if (publishedContext?.counter === countTokens && sameCompositionData(publishedContext.data, data)) return;
    // Only the last successful inputs, detached before yielding to the journal. Live
    // MCP, schema and resource providers can mutate their values in place.
    const next = { counter: countTokens, data: captureComposition(data) };
    const toolCosts = new Map<ToolEntry, ToolCost>();
    for (const source of inventory.sources) {
      const counter = host.contextCounter(source.kind === 'extension' ? source.packageName : undefined, countTokens);
      for (const tool of source.tools) toolCosts.set(tool, tokensForTool(tool, counter));
    }
    const promptCost = prompt === undefined ? undefined : { tokens: countTokens(prompt.text), stage: prompt.stage };
    const context = projectContext({
      revision: contextRevision + 1,
      preset: selection.preset,
      ...(selection.profile === undefined ? { requestedProfile } : { profile: selection.profile }),
      groups: contextGroups,
      domains: selection.domains,
      ...(selection.state === undefined ? {} : { state: selection.state }),
      sources: inventory.sources,
      skills: inventory.skills,
      attribution: inventory.attribution,
      countTokens,
      toolCosts,
      ...(promptCost === undefined ? {} : { systemPrompt: promptCost }),
    });
    const revision = contextRevision + 1;
    const details = buildContextDetail({
      sources: inventory.sources,
      skills: inventory.skills,
      countTokens,
      toolCosts,
      ...(prompt === undefined || promptCost === undefined
        ? {}
        : {
            systemPrompt: {
              text: prompt.text,
              tokens: promptCost.tokens,
              stage: prompt.stage,
            },
          }),
    });
    await runtime.appendCustomEntry(PO_CONTEXT_ENTRY_TYPE, context);
    // Even a superseded append consumed its journal revision. Never install its old detail.
    contextRevision = revision;
    if (!current()) {
      publishedContext = undefined;
      return;
    }
    writeContextDetail(platform, runtime.sessionId, revision, details, environment, context);
    publishedContext = next;
  };

  return (selection = host.context.selection): Promise<void> => {
    const generation = host.status.appliedRevision;
    // A failed publish must not strand every publish that follows it.
    const run = () => publish(selection, generation);
    tail = tail.then(run, run);
    return tail;
  };
}

/**
 * The project instructions an MCP client may read: repository-relative, never the global AGENTS.md,
 * and never a file whose canonical path leaves the repository. Resolved once, like the files
 * themselves; an unresolvable root or agent directory is kept and reported on read.
 */
export async function repositoryInstructions(
  platform: PoPlatform,
  repoRoot: string,
  agentDir: string,
  files: HeadlessModelDependencies['projectContextFiles'],
): Promise<readonly { path: string; content: string }[] | Error> {
  const path = requirePath(platform.path);
  const env = platform.env(repoRoot);
  const canonical = async (target: string): Promise<string> => {
    const result = await env.canonicalPath(target, BACKGROUND_CONTEXT);
    if (!result.ok) throw result.error;
    return result.value;
  };
  try {
    const root = await canonical(repoRoot);
    const globalInstruction = path.join(await canonical(agentDir), 'AGENTS.md');
    const out: { path: string; content: string }[] = [];
    for (const { path: filePath, content } of files) {
      const relative = path.relative(repoRoot, filePath);
      if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) continue;
      const canonicalPath = await canonical(filePath).catch(() => undefined); // Unresolvable: not offered.
      if (canonicalPath === undefined || canonicalPath === globalInstruction) continue;
      const canonicalRelative = path.relative(root, canonicalPath);
      if (canonicalRelative === '' || canonicalRelative.startsWith('..') || path.isAbsolute(canonicalRelative))
        continue;
      out.push({ path: relative.replaceAll(path.sep, '/'), content });
    }
    return out;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  } finally {
    await env.cleanup(BACKGROUND_CONTEXT);
  }
}

/**
 * AGENTS.md and friends, in Pi's own framing.
 *
 * The server had none of this: its prompt began at the --system-prompt flag, so a
 * repository's own instructions reached a terminal session and never a cockpit one.
 * Mirrors @earendil-works/pi-coding-agent@0.86.0 dist/core/system-prompt.js:21-27 (earendil-deps-ignore)
 * (the customPrompt branch, which is the shape this host matches). `buildSystemPrompt`
 * is not exported and the package exports map has no wildcard, so the four literals
 * below are copied; re-diff them against that file on upgrade.
 *
 * Not trust-gated, deliberately: TRUST_REQUIRING_PROJECT_CONFIG_RESOURCES in Pi's
 * trust-manager covers settings.json, extensions, skills, prompts, themes, SYSTEM.md
 * and APPEND_SYSTEM.md, all of which execute or replace instructions. AGENTS.md is
 * advisory prose and Pi appends it unconditionally; gating it here would be a
 * divergence from Pi rather than parity with it.
 */
export function formatProjectContext(files: HeadlessModelDependencies['projectContextFiles']): string {
  if (files.length === 0) return '';
  const instructions = files
    .map(
      ({ path: filePath, content }) =>
        `<project_instructions path="${filePath}">\n${content}\n</project_instructions>\n`,
    )
    .join('\n');
  return `<project_context>\n\nProject-specific instructions and guidelines:\n\n${instructions}\n</project_context>`;
}

/** A workflow's instructions file. Unreadable fails the step session rather than running it without them. */
export async function readWorkflowInstructions(platform: PoPlatform, cwd: string, filePath: string): Promise<string> {
  const env = platform.env(cwd);
  try {
    const result = await env.readTextFile(filePath, BACKGROUND_CONTEXT);
    if (!result.ok)
      throw new Error(`Workflow instructions ${filePath} could not be read: ${result.error.message}`, {
        cause: result.error,
      });
    return result.value;
  } finally {
    await env.cleanup(BACKGROUND_CONTEXT);
  }
}
