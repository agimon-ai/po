import { TOKEN_ESTIMATOR } from '@agimon-ai/po-agent/tokenCount';

import type { PoHeadlessPromptContribution, PoHeadlessHostService } from '../../../exports/headless';
import { PO_LOAD_SKILL_TOOL } from '../../../exports/headless';
import { personLocaleLine } from '../../../schemas/locale';
import { personTimeZoneLine } from '../../../schemas/personTimeZone';
import type { SessionSwitchValues } from '../../../schemas/sessionSwitch';
import { sha256 } from '../../../services/runtimeIdentity';
import { PO_SESSION_TEMP_DIR } from '../../../services/sessionFiles';
import { formatSkillForSystemPrompt } from '../../../services/skillPrompt';
import { isBashSequenceEnvelope } from '../../../services/toolContinuation';
import { formatToolPromptWithSpans } from '../../../services/toolPrompt';
import type { HookMap } from '../../../types/server/directHarnessRuntime';
import type { DirectHarnessRuntimeOptions } from '../../../types/server/directHarnessRuntime';
import type { ResolvedHeadlessResource } from '../types/headlessHost';
import { describeSkillTool, headlessHarnessSkill, systemPromptSkills } from './headlessHost';
import {
  assistantProjectContext,
  formatProjectContext,
  type HeadlessSystemPrompt,
  sameCompositionData,
} from './headlessSessionComposition';
import {
  isRecord,
  promptSection,
  isTailSection,
  contextSections,
  isJsonValue,
  isJsonObject,
  isToolContent,
  isUsage,
} from './headlessSessionHostSupport';
import type { HeadlessSessionState } from './headlessSessionState';
import { modelVisible, toolGuidance } from './headlessSessionTools';

type Contribution = PoHeadlessPromptContribution;

/** Only recursively freeze records created for this snapshot, never plugin declarations. */
function freezePrompt<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const part of Object.values(value)) freezePrompt(part);
    Object.freeze(value);
  }
  return value;
}

/** Prompt composition, inspection and the tool hooks around it. */
export function createPromptClosures(shared: HeadlessSessionState) {
  const { options, countTokens, initialSystemPrompt, workingDirectoryLine, readPersonTimeZone, reportedToolErrors } =
    shared;
  const contribution = (
    entries: Contribution[],
    section: string,
    owner: Contribution['owner'],
    text: string,
    start = 0,
    operation: Contribution['operation'] = 'base',
  ): void => {
    // Reuse only an exact slice of the last snapshot. Hooks may trim or rewrite their spans.
    const previous = shared.promptSnapshot?.contributions[entries.length];
    const unchanged =
      previous?.section === section &&
      previous.span?.start === start &&
      previous.span.end === start + text.length &&
      shared.promptTexts[section]?.slice(start, previous.span.end) === text;
    entries.push({
      id: `contribution-${entries.length + 1}`,
      section,
      owner,
      operation,
      attribution: owner.sources.length > 1 ? 'shared' : 'exact',
      span: { start, end: start + text.length },
      tokens: unchanged ? previous.tokens : countTokens(text),
    });
  };
  const savePrompt = (
    texts: Readonly<Record<string, string>>,
    entries: Contribution[],
    stage: 'base' | 'effective',
  ): void => {
    const visible = Object.entries(texts).filter(([, text]) => text);
    if (
      shared.promptSnapshot?.stage === stage &&
      sameCompositionData(Object.entries(shared.promptTexts), visible) &&
      sameCompositionData(shared.promptSnapshot.contributions, entries)
    )
      return;
    const previousTexts = shared.promptTexts;
    const previous = new Map(shared.promptSnapshot?.sections.map((section) => [section.key, section]));
    shared.promptTexts = Object.fromEntries(visible);
    shared.promptSnapshot = freezePrompt({
      revision: (shared.promptSnapshot?.revision ?? 0) + 1,
      stage,
      estimator: TOKEN_ESTIMATOR,
      totalTokens: countTokens(visible.map(([, text]) => text).join('\n\n')),
      sections: visible.map(([key, text]) => {
        const prior = previous.get(key);
        if (prior && previousTexts[key] === text) return { ...prior, changed: false };
        const fingerprint = sha256(text);
        return {
          key,
          placement: isTailSection(key) ? 'request-tail' : 'committed',
          fingerprint,
          tokens: countTokens(text),
          changed: prior?.fingerprint !== fingerprint,
        };
      }),
      removed: [...previous.keys()].filter((key) => !Object.hasOwn(shared.promptTexts, key)),
      contributions: entries,
    });
  };
  const hasEffectivePrompt = (): boolean =>
    shared.builtSystemPrompt !== undefined &&
    shared.builtSystemPrompt.selection === shared.headlessHost?.promptCompositionRevision &&
    shared.builtSystemPrompt.surface === shared.surfaceRevision;
  const inspectPrompt: NonNullable<PoHeadlessHostService['inspectPrompt']> = () => {
    if (!shared.headlessHost) return undefined;
    if (!hasEffectivePrompt()) {
      const entries: Contribution[] = [];
      const parts = composeSystemPromptParts(shared.headlessHost.appliedResources, entries);
      savePrompt(parts, entries, 'base');
    }
    return shared.promptSnapshot;
  };
  const readPromptText: NonNullable<PoHeadlessHostService['readPromptText']> = (input) => {
    const snapshot = inspectPrompt();
    if (snapshot?.revision !== input.revision) return undefined;
    if (input.contribution !== undefined) {
      const entry = snapshot.contributions.find(({ id }) => id === input.contribution);
      return entry?.span ? shared.promptTexts[entry.section]?.slice(entry.span.start, entry.span.end) : undefined;
    }
    return input.section === undefined ? undefined : shared.promptTexts[input.section];
  };
  const previewPrompt: NonNullable<PoHeadlessHostService['previewPrompt']> = (input) => {
    const snapshot = inspectPrompt();
    if (snapshot?.revision !== input.revision) return undefined;
    const rejected: { contribution: string; reason: string }[] = [];
    const edits = new Map<string, { start: number; end: number; text: string }[]>();
    for (const change of input.changes) {
      const entry = snapshot.contributions.find(({ id }) => id === change.contribution);
      const previous = entry ? (edits.get(entry.section) ?? []) : [];
      const span = entry?.span;
      const reason = !span
        ? 'Contribution span unavailable'
        : change.operation === 'replace' && typeof change.text !== 'string'
          ? 'Replacement text required'
          : previous.some((edit) => span.start < edit.end && span.end > edit.start)
            ? 'Overlapping contribution changes'
            : undefined;
      if (reason) {
        rejected.push({ contribution: change.contribution, reason });
        continue;
      }
      previous.push({ ...span!, text: change.operation === 'exclude' ? '' : change.text! });
      edits.set(entry!.section, previous);
    }
    const candidate = { ...shared.promptTexts };
    for (const [key, changes] of edits) {
      for (const edit of changes.sort((a, b) => b.start - a.start))
        candidate[key] = candidate[key]!.slice(0, edit.start) + edit.text + candidate[key]!.slice(edit.end);
    }
    const changed = snapshot.sections.filter(({ key }) => candidate[key] !== shared.promptTexts[key]);
    const totalTokens = countTokens(
      snapshot.sections
        .map(({ key }) => candidate[key])
        .filter(Boolean)
        .join('\n\n'),
    );
    return {
      revision: snapshot.revision,
      totalTokens,
      deltaTokens: totalTokens - snapshot.totalTokens,
      sections: snapshot.sections.map(({ key, tokens }) => ({
        key,
        tokens: countTokens(candidate[key]!),
        deltaTokens: countTokens(candidate[key]!) - tokens,
      })),
      firstChangedCommitted: changed.find(({ placement }) => placement === 'committed')?.key ?? null,
      tailOnly: changed.length > 0 && changed.every(({ placement }) => placement === 'request-tail'),
      rejected,
    };
  };
  const projectContext = () =>
    shared.isAssistant && shared.assistantInstructions
      ? assistantProjectContext(
          shared.platform,
          options.repoRoot,
          shared.projectContextFiles,
          shared.assistantInstructions,
        )
      : shared.projectContextFiles;
  /** The base prompt as named parts, in prompt order. */
  const composeSystemPromptParts = (
    resources: readonly ResolvedHeadlessResource[],
    entries?: Contribution[],
    guidance = shared.toolGuidance,
    loader = shared.headlessHost?.hasSkillLoader() === true,
  ): Record<string, string> => {
    // A loader carries the searchable catalog; pinned how-to summaries always live here.
    const hasLoader = guidance.some((entry) => entry.name === PO_LOAD_SKILL_TOOL) || loader;
    const skillResources = systemPromptSkills(resources, hasLoader);
    const skills = skillResources.flatMap((resource) => {
      const text = formatSkillForSystemPrompt(headlessHarnessSkill(resource), !hasLoader);
      return text ? [[promptSection.skill(resource.name), text] as const] : [];
    });
    const join = (parts: readonly string[]) => parts.filter(Boolean).join('\n\n');
    // Pi's order for the same sections: operator prompt, project context, tools,
    // skills, package context, then the working directory last. Every skill and
    // context resource is its own prompt section, so a plugin adding or removing
    // one (a mode toggle, the task board) never copies the rest into the transcript.
    const toolPrompt = formatToolPromptWithSpans(guidance);
    const contextParts = contextSections(resources);
    const parts = {
      po: join([initialSystemPrompt, formatProjectContext(projectContext())]),
      'po-tools': toolPrompt.text,
      ...Object.fromEntries(skills),
      ...Object.fromEntries(contextParts),
      'po-session': join([
        workingDirectoryLine,
        personTimeZoneLine(readPersonTimeZone()),
        personLocaleLine(shared.deviceLocale),
        options.environment[PO_SESSION_TEMP_DIR]
          ? `Session temporary folder: ${options.environment[PO_SESSION_TEMP_DIR]}\nUse this folder for generated scratch files outside the workspace. Keep workspace edits in place and save important deliverables in session artifacts. Temporary files may be removed by the operating system.`
          : '',
      ]),
    };
    if (entries) {
      const core = { kind: 'core' as const, sources: ['@agimon-ai/po-core'], name: null };
      for (const key of ['po', 'po-session'] as const) if (parts[key]) contribution(entries, key, core, parts[key]);
      const resolvedSkills = new Map(skillResources.map((resource) => [promptSection.skill(resource.name), resource]));
      for (const [key, resource] of resolvedSkills) {
        const text = parts[key as keyof typeof parts];
        if (text)
          contribution(entries, key, { kind: 'resource', sources: [resource.source], name: resource.name }, text);
      }
      const contexts = resources.filter((resource) => resource.kind !== 'skill' && resource.kind !== 'prompt');
      contextParts.forEach(([key, text], index) => {
        const resource = contexts[index]!;
        if (text)
          contribution(entries, key, { kind: 'resource', sources: [resource.source], name: resource.name }, text);
      });
      const tools =
        shared.headlessHost
          ?.inspectCapabilities()
          .capabilities.filter((entry) => entry.kind === 'tool' && entry.active) ?? [];
      const sources = (name: string): string[] =>
        tools.filter((entry) => entry.name === name).map((entry) => entry.source);
      for (const { start, end, owners } of toolPrompt.spans) {
        const transports = new Set(owners.map((owner) => (typeof owner === 'string' ? owner : owner.tool)));
        const contributors = owners.flatMap((owner) =>
          typeof owner === 'string' ? [] : [{ source: owner.source, name: owner.name }],
        );
        const packages = owners.flatMap((owner) => (typeof owner === 'string' ? sources(owner) : [owner.source]));
        contribution(
          entries,
          'po-tools',
          {
            kind: 'tool',
            sources: [...new Set(packages)],
            name: transports.size === 1 ? [...transports][0]! : null,
            ...(contributors.length ? { contributors } : {}),
          },
          toolPrompt.text.slice(start, end),
          start,
        );
        if (owners.length > 1) entries[entries.length - 1] = { ...entries.at(-1)!, attribution: 'shared' };
      }
    }
    return parts;
  };
  const selectionChangesContext = async (to: SessionSwitchValues, signal: AbortSignal): Promise<boolean> => {
    try {
      const pair = await shared.headlessHost?.previewSelection(to, signal);
      if (!pair) return false;
      const presence = {
        caller: options.childCodeMode ? ('child' as const) : ('main' as const),
        interaction: options.interaction,
      };
      // An opaque replacement is not a confirmed removal. Do not invoke live description getters.
      const dynamic = (tool: object) =>
        Object.values(Object.getOwnPropertyDescriptors(tool)).some((property) => property.get !== undefined);
      const opaque = new Set<string>();
      for (const [name, { value }] of pair[1].tools) {
        if (pair[0].tools.get(name)?.value !== value && dynamic(value)) opaque.add(name);
      }
      const [before, after] = pair.map(({ resources, tools, loader, pi }, index) => {
        const modelTools = [...tools.values()].flatMap(({ value }) => {
          if (opaque.has(value.name)) return [];
          const snapshot = shared.admittedTools?.packages.get(value.name);
          if (index === 0 && snapshot) return [snapshot];
          if (dynamic(value)) return snapshot ? [snapshot] : [];
          if (!modelVisible(value, presence)) return [];
          return [{ ...value, description: describeSkillTool(value, resources) }];
        });
        const piTools = (shared.piHost?.tools ?? []).filter((tool) => !opaque.has(tool.name) && pi(tool.name));
        const guidance = toolGuidance(shared, new Set(piTools.map((tool) => tool.name)), modelTools);
        const parts = composeSystemPromptParts(resources, undefined, guidance, loader);
        const sections = Object.entries(parts).filter(([key, text]) => text && !isTailSection(key));
        const declarations = [
          ...piTools.map(({ name, description, parameters }) => [name, description, parameters]),
          ...modelTools.map(({ name, description, providerDescription, parameters }) => [
            name,
            providerDescription ?? description,
            parameters,
          ]),
        ];
        return [sections, declarations];
      });
      return !sameCompositionData(before, after);
    } catch {
      signal.throwIfAborted();
      // An unavailable contribution cannot establish that the prefix changed.
      return false;
    }
  };
  const joinPromptSections = (sections: Readonly<Record<string, string>>): string =>
    Object.values(sections).filter(Boolean).join('\n\n');
  /**
   * The durable context-detail projection: the prompt a turn sent, or the hook-free
   * base until one has, excluding request-only resource text.
   *
   * The base is composed from the applied snapshot rather than a fresh read, so
   * it answers at exactly the moments the tool inventory beside it answers.
   * Re-reading refuses while a selection is mid-apply, and the panel would then
   * spend a published revision saying there is no prompt before the next one
   * said there is.
   */
  const readSystemPrompt = (): HeadlessSystemPrompt | undefined => {
    if (!shared.headlessHost) return undefined;
    // Context detail is durable on Node. Keep request-only resource text in the live snapshot, not this projection.
    const snapshot = inspectPrompt();
    if (!snapshot) return undefined;
    const parts = shared.promptTexts;
    return {
      text: joinPromptSections(
        Object.fromEntries(Object.entries(parts).filter(([key]) => !key.startsWith(promptSection.contextTail('')))),
      ),
      stage: snapshot.stage,
      revision: snapshot.revision,
    };
  };
  const beforeTool: NonNullable<DirectHarnessRuntimeOptions['beforeTool']> = async (event, context) => {
    if (!shared.headlessReady || !shared.headlessHost) throw new Error('Headless capabilities are not installed.');
    if (isBashSequenceEnvelope(event.toolName, event.args)) return undefined;
    const patches = await shared.headlessHost.dispatchHook('tool_call', event, context.abortSignal);
    let args = event.args;
    let block: NonNullable<HookMap['before_tool']['result']>['block'];
    for (const patch of patches) {
      if (!isRecord(patch)) continue;
      if (patch.args !== undefined) {
        if (!isJsonObject(patch.args)) throw new Error('Invalid headless tool arguments');
        args = patch.args as typeof args;
      }
      if (patch.block === undefined) continue;
      if (
        !isRecord(patch.block) ||
        typeof patch.block.reason !== 'string' ||
        (patch.block.terminate !== undefined && typeof patch.block.terminate !== 'boolean')
      ) {
        throw new Error('Invalid headless tool denial');
      }
      block = {
        reason: patch.block.reason,
        ...(typeof patch.block.terminate === 'boolean' ? { terminate: patch.block.terminate } : {}),
      };
      break;
    }
    return {
      ...(args === event.args ? {} : { args }),
      ...(block === undefined ? {} : { block }),
    };
  };
  const afterTool: NonNullable<DirectHarnessRuntimeOptions['afterTool']> = async (event, context) => {
    if (!shared.headlessReady || !shared.headlessHost) throw new Error('Headless capabilities are not installed.');
    if (isBashSequenceEnvelope(event.toolName, event.args)) return undefined;
    const reportedError = reportedToolErrors.delete(event.toolCallId);
    const original = reportedError ? { ...event, isError: true } : event;
    const patches = await shared.headlessHost.dispatchHook('tool_result', original, context.abortSignal);
    let content = original.content;
    let details = original.details;
    let isError = original.isError;
    let usage = original.usage;
    let terminate: boolean | undefined;
    let resultRewritten = false;
    for (const patch of patches) {
      if (!isRecord(patch)) continue;
      if (isToolContent(patch.content)) {
        content = patch.content;
        resultRewritten = true;
      }
      if ('details' in patch && isJsonValue(patch.details)) {
        details = patch.details;
        resultRewritten = true;
      }
      if (typeof patch.isError === 'boolean') {
        isError = patch.isError;
        resultRewritten = true;
      }
      if (isUsage(patch.usage)) usage = patch.usage;
      if (typeof patch.terminate === 'boolean') terminate = patch.terminate;
    }
    // Component snapshots contain the unguarded private result. A result hook cannot
    // redact model output while retaining the original payload in the renderer.
    if (resultRewritten && isRecord(details) && 'app' in details) {
      const { app: _app, ...redactedDetails } = details;
      details = redactedDetails;
    }
    return {
      ...(content === event.content ? {} : { content }),
      ...(details === event.details ? {} : { details }),
      ...(isError === event.isError ? {} : { isError }),
      ...(usage === event.usage ? {} : { usage }),
      ...(terminate === undefined ? {} : { terminate }),
    };
  };

  return {
    contribution,
    savePrompt,
    hasEffectivePrompt,
    inspectPrompt,
    readPromptText,
    previewPrompt,
    selectionChangesContext,
    composeSystemPromptParts,
    joinPromptSections,
    readSystemPrompt,
    beforeTool,
    afterTool,
  };
}

export type PromptClosures = ReturnType<typeof createPromptClosures>;
