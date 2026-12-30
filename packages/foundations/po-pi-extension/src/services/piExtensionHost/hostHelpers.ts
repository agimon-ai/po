import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { toPoHeadlessToolResult, type PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import type {
  AgentHarnessTool,
  AgentMessage,
  CompactionPreparation as HarnessCompactionPreparation,
  Entry,
  HookMap,
  JsonValue,
  Skill,
} from '@agimon-ai/po-core/piExtensionSupport';
import {
  ExtensionRunner,
  loadSkills,
  sessionEntryToContextMessages,
  type CompactionResult,
  type SessionBeforeCompactEvent,
  type RegisteredTool,
  type SessionEntry,
} from '@earendil-works/pi-coding-agent';

import { toPiSessionEntries } from '../piSessionEntries';
import type { PiExtensionFiles } from './providerExtensions';

/** Pi does not export the preparation type on its own, only through the event that carries it. */
type PiCompactionPreparation = SessionBeforeCompactEvent['preparation'];

/**
 * The compaction boundary, named the way Pi names it.
 *
 * Pi identifies the cut by the first entry it keeps; a stored compaction entry carries the kept
 * messages inline instead. Counting whole entries back from the tip until the kept
 * messages are covered recovers the id, and {@link retainedTailFrom} is its exact
 * inverse, so an extension that echoes the id it was given gets its own tail back.
 */
export function boundaryEntryId(branchEntries: readonly SessionEntry[], retainedCount: number): string | undefined {
  let remaining = retainedCount;
  for (let index = branchEntries.length - 1; index >= 0; index -= 1) {
    const entry = branchEntries[index];
    if (entry === undefined) continue;
    if (remaining <= 0) return entry.id;
    remaining -= sessionEntryToContextMessages(entry).length;
    if (remaining <= 0) return entry.id;
  }
  return branchEntries[0]?.id;
}

/** The messages an entry id keeps, which is what the harness stores on the compaction entry. */
function retainedTailFrom(branchEntries: readonly SessionEntry[], firstKeptEntryId: string): AgentMessage[] {
  const index = branchEntries.findIndex((entry) => entry.id === firstKeptEntryId);
  if (index === -1) return [];
  return branchEntries.slice(index).flatMap((entry) => sessionEntryToContextMessages(entry));
}

/** A live compaction is named by the harness's own cut, which counting cannot recover once the tail is empty. */
export function toPiCompactionPreparation(preparation: HarnessCompactionPreparation): PiCompactionPreparation {
  return {
    firstKeptEntryId: preparation.firstKeptEntryId,
    messagesToSummarize: preparation.messagesToSummarize,
    turnPrefixMessages: preparation.turnPrefixMessages,
    isSplitTurn: preparation.isSplitTurn,
    tokensBefore: preparation.tokensBefore,
    ...(preparation.previousSummary === undefined ? {} : { previousSummary: preparation.previousSummary }),
    fileOps: preparation.fileOps,
    settings: preparation.settings,
  };
}

export function toHarnessCompactResult(
  result: CompactionResult,
  branchEntries: readonly SessionEntry[],
): NonNullable<NonNullable<HookMap['before_compaction']['result']>['compaction']> {
  return {
    summary: result.summary,
    tokensBefore: result.tokensBefore,
    retainedTail: retainedTailFrom(branchEntries, result.firstKeptEntryId),
    ...(result.usage === undefined ? {} : { usage: result.usage }),
    ...(result.details === undefined ? {} : { details: result.details as JsonValue }),
  };
}

export function piBranchEntries(entries: readonly Entry[]): SessionEntry[] {
  return toPiSessionEntries(entries);
}

export async function executePiTool(
  registered: RegisteredTool,
  runner: () => ExtensionRunner,
  isActive: (name: string) => boolean,
  toolCallId: string,
  parameters: unknown,
  signal: AbortSignal | undefined,
  onUpdate: ((result: PoHeadlessToolResult) => void) | undefined,
  alreadyPrepared = false,
): Promise<PoHeadlessToolResult> {
  const definition = registered.definition;
  // Admission, not visibility. A cached definition must still be active when called.
  if (!isActive(definition.name)) throw new Error(`Tool '${definition.name}' is no longer active`);
  const prepared =
    !alreadyPrepared && definition.prepareArguments ? definition.prepareArguments(parameters) : parameters;
  const result = await definition.execute(
    toolCallId,
    prepared,
    signal,
    (partial) => onUpdate?.(toPoHeadlessToolResult(partial)),
    // ponytail: the runner has no executeTool bound, so nested calls return an isError result.
    // Bind contextActions.executeTool/getCallableTools in bindCore if Pi's codemode must run here.
    // Po's own discover/exec (po-codemode) never call tools through this context.
    runner().createToolContext(toolCallId, signal),
  );
  return toPoHeadlessToolResult(result);
}

export function toHarnessTool(
  registered: RegisteredTool,
  runner: () => ExtensionRunner,
  isActive: (name: string) => boolean,
): AgentHarnessTool<object | undefined> {
  const definition = registered.definition;
  return {
    name: definition.name,
    label: definition.label ?? definition.name,
    description: definition.description,
    parameters: definition.parameters,
    prepareArguments: definition.prepareArguments,
    ...(definition.executionMode === undefined ? {} : { executionMode: definition.executionMode }),
    async execute(toolCallId, parameters, onUpdate, _toolContext, _invocation, context) {
      const result = await executePiTool(
        registered,
        runner,
        isActive,
        toolCallId,
        parameters,
        context.abortSignal,
        (partial) => onUpdate({ content: partial.content, details: partial.details }),
        true,
      );
      // Pi 0.99 lets a tool report failure without throwing. The harness reads a throw as the failed call.
      if (result.isError) {
        const text = result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
        throw new Error(text || `Tool '${definition.name}' failed`);
      }
      return { content: result.content, details: result.details };
    },
  };
}

/**
 * Resolves the skills Pi extensions contribute.
 *
 * Pi wires this through AgentSession's resource loader, which the headless server does not use,
 * so the pipeline is rebuilt here against the harness. Pi's own loader parses and validates the
 * frontmatter; only the body has to be read, because Pi's Skill record carries a path where the
 * harness wants inline content.
 */
export async function loadPiSkills(
  runner: ExtensionRunner,
  cwd: string,
  agentDir: string,
  onNotice: ((message: string) => void) | undefined,
  files: PiExtensionFiles,
): Promise<readonly Skill[]> {
  const discovered = await runner.emitResourcesDiscover(cwd, 'startup');
  if (discovered.skillPaths.length === 0) return [];

  const loaded = loadSkills({
    cwd,
    agentDir,
    skillPaths: discovered.skillPaths.map((entry) => entry.path),
    includeDefaults: false,
  });
  for (const diagnostic of loaded.diagnostics) onNotice?.(`Pi skill ${diagnostic.path}: ${diagnostic.message}`);

  const resolved: Skill[] = [];
  for (const skill of loaded.skills) {
    const read = await files.readTextFile(skill.filePath, BACKGROUND_CONTEXT);
    // One unreadable skill file must not cost the session every other skill.
    if (!read.ok) {
      onNotice?.(`Pi skill ${skill.filePath}: ${read.error.message}`);
      continue;
    }
    resolved.push({
      name: skill.name,
      description: skill.description,
      content: read.value,
      filePath: skill.filePath,
      ...(skill.disableModelInvocation ? { disableModelInvocation: true } : {}),
    });
  }
  return resolved;
}
