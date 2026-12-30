import { TOKEN_ESTIMATOR } from '@agimon-ai/po-agent/tokenCount';
import type { PoCodemodeEntry, PoCodemodeNamespace, PoCodemodeService } from '@agimon-ai/po-core/codemode';
import type {
  PoHeadlessCapabilitySnapshot,
  PoHeadlessCondition,
  PoHeadlessLifecycleSnapshot,
  PoHeadlessPromptChange,
  PoHeadlessPromptPreview,
  PoHeadlessPromptSnapshot,
} from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { PO_FEDERATED_DIRECTORY_CONTRACT, type PoSessionPeerGraph } from '@agimon-ai/po-core/hubChannel';
import type { PoLatentOffer } from '@agimon-ai/po-core/latentCatalog';
import { PO_OPERATION_HOOK_DECLARATIONS, type PoOperationDeclaration } from '@agimon-ai/po-core/operationHook';
import {
  HOST_SLOT_METADATA,
  PO_SERVER_HOST_SERVICE,
  PO_SERVER_SCOPE_SERVICE,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { SESSION_MCP_EXTRA_TOOLS } from '@agimon-ai/po-core/sessionMcpContract';
import {
  extractMcpParameterSummaries,
  sanitizeMcpIdentifier,
  type BrainMcpNodeDetail,
} from '@agimon-ai/po-session/mcpOutbound';

import { HELP_PACKAGE_SOURCE } from '../../constants/help';
import { BrainInputError, BrainNotFoundError, BrainPromptConflict } from '../../dataTypes/brainErrors';
import {
  BRAIN_GRAPH_KINDS,
  BRAIN_SESSION_GRAPH_KINDS,
  brainGraph,
  brainNodeView,
  brainRelated,
  latentGraph,
  latentMatches,
  lifecycleGraph,
  peersGraph,
  promptGraph,
  resolveBrainId,
  skillsGraph,
  suggestBrainIds,
  unifiedGraph,
  usedSkills,
  withIntelligenceContributorsGraph,
  withOutboundMcpGraph,
  withSessionMcpGraph,
  type BrainGraphKind,
  type BrainGraphSelection,
  type BrainLayerStatus,
  type BrainNode,
  type BrainNodeView,
  type BrainPromptText,
  type BrainRelatedOptions,
  type BrainUnifiedParts,
} from '../../types/brainGraph';
import { createBrainIndex } from '../workspaceEngine';
import type {
  Brain,
  BrainHealthFinding,
  BrainHealthReport,
  BrainHealthSkill,
  BrainHealthSnapshot,
  BrainLifecycle,
  BrainNamespaceOptions,
  BrainOperation,
  BrainOperations,
  BrainOperationSources,
  BrainOptions,
  BrainPrompt,
  BrainRelated,
  BrainSessionReads,
  BrainSkill,
  BrainSkills,
} from './type';

const MAX_SIGNATURE = 400;
const OPERATION_NOTES = [
  'Inferred members are the callable members a namespace declares, nested ones as namespace.object.member. Members of objects a call returns are not listed; discover({ namespace }) has the full types.',
  "Methods listed in a namespace's sync list never reach hooks. A selfDispatch namespace lists the operations it emits.",
];

/** One line, bounded: the first sentence a model reads. */
function firstLine(text: string, limit = 200): string {
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

const declared = (source: string, operation: PoOperationDeclaration): BrainOperation => ({
  kind: 'codemode',
  name: operation.name,
  source,
  summary: operation.summary,
  args: operation.args,
  ...(operation.facts ? { facts: [...operation.facts] } : {}),
  ...(operation.fields ? { fields: [...operation.fields] } : {}),
});

/** Registered operation descriptions for this session. `name` filters exactly, or by prefix when it ends with a dot. */
export function brainOperations(sources: BrainOperationSources, name?: string): BrainOperations {
  const notes = [...OPERATION_NOTES];
  const operations: BrainOperation[] = sources.tools.map((tool) => ({
    kind: 'tool',
    name: tool.name,
    source: 'tool',
    summary: firstLine(tool.description),
    args: '[parameters]',
    ...(name === undefined ? {} : { schema: tool.parameters }),
  }));
  operations.push(...sources.host.map((operation) => declared('exec', operation)));
  for (const namespace of sources.namespaces) {
    const source = `namespace:${namespace.name}`;
    const described = new Set(namespace.operations?.map((entry) => entry.name));
    operations.push(...(namespace.operations ?? []).map((operation) => declared(source, operation)));
    if (namespace.selfDispatch) {
      if (!namespace.operations?.length)
        notes.push(`${namespace.name} dispatches its own operations but declares none.`);
      continue;
    }
    const sync = namespace.sync ?? [];
    for (const member of sources.membersOf?.(namespace) ?? []) {
      const name = `${namespace.name}.${member.path}`;
      if (!member.callable || described.has(name)) continue;
      if (sync.some((path) => member.path === path || member.path.startsWith(`${path}.`))) continue;
      operations.push({
        kind: 'codemode',
        name,
        source,
        summary: firstLine(member.summary),
        args: 'readonly unknown[]',
        signature: firstLine(member.signature, MAX_SIGNATURE),
      });
    }
  }
  const matches = (entry: BrainOperation) =>
    name === undefined || (name.endsWith('.') ? entry.name.startsWith(name) : entry.name === name);
  return structuredClone({ hooks: PO_OPERATION_HOOK_DECLARATIONS, operations: operations.filter(matches), notes });
}

export function brainLifecycle(snapshot: PoHeadlessLifecycleSnapshot | undefined, event?: string): BrainLifecycle {
  if (!snapshot)
    return {
      revision: null,
      ready: false,
      hooks: [],
      activities: [],
      diagnostics: ['Coverage gap: this host cannot inspect lifecycle registrations.'],
    };
  const diagnostics: string[] = [];
  if (!snapshot.ready)
    diagnostics.push('Coverage gap: lifecycle selection is not coherently applied; inventory is unavailable.');
  diagnostics.push(
    'Coverage: applied session registrations in event-local dispatch order. Measurements count completed handler calls in this session only. Pi extension hooks, ownerless hub listeners and detached work are not measured.',
  );
  const hooks = snapshot.hooks.filter((hook) => event === undefined || hook.event === event);
  if (snapshot.ready && event !== undefined && hooks.length === 0)
    diagnostics.push(
      `Unknown event ${event}: no applied hook registrations found; absence does not prove the event is unsupported.`,
    );
  for (const hook of hooks) {
    if (!hook.name?.trim() || !hook.description?.trim())
      diagnostics.push(
        `Missing metadata: ${hook.source} ${hook.event} registration ${hook.order} lacks a name or description.`,
      );
  }
  const hookNames = new Map<string, { event: string; name: string; sources: string[] }>();
  for (const hook of hooks) {
    if (!hook.name) continue;
    const key = `${hook.event}\0${hook.name}`;
    const entry = hookNames.get(key);
    if (entry) entry.sources.push(hook.source);
    else hookNames.set(key, { event: hook.event, name: hook.name, sources: [hook.source] });
  }
  for (const { event: hookEvent, name, sources } of hookNames.values())
    if (sources.length > 1)
      diagnostics.push(
        `Duplicate hook name ${name} on ${hookEvent}: ${sources.length} distinct registrations retained (${sources.join(', ')}), not merged.`,
      );
  const activityNames = new Map<string, number>();
  for (const registration of snapshot.activities) {
    if (!registration.name) continue;
    activityNames.set(registration.name, (activityNames.get(registration.name) ?? 0) + 1);
  }
  for (const [name, count] of activityNames)
    if (count > 1)
      diagnostics.push(`Duplicate activity name ${name}: ${count} distinct registrations retained, not merged.`);
  const seenCycles = new Set<string>();
  for (const hook of hooks) {
    const ordering = hook.ordering;
    if (!ordering) continue;
    const label = `${hook.name ?? `#${hook.order + 1}`} (${hook.source})`;
    if (ordering.cycle?.length) {
      const members = [...new Set(ordering.cycle)].sort((a, b) => a - b);
      const key = `${hook.event}\0${members.join(',')}`;
      if (!seenCycles.has(key)) {
        seenCycles.add(key);
        diagnostics.push(
          `Hook cycle on ${hook.event}: members [${members.join(', ')}] contain a circular dependency; falling back to registration order within the cycle.`,
        );
      }
    }
    if (ordering.crossStageConflicts?.length)
      diagnostics.push(
        `Cross-stage conflict on ${hook.event}: ${label} in stage ${ordering.stage} has contradictory ordering edges against ${ordering.crossStageConflicts.join(', ')}; ignored to preserve stage boundaries.`,
      );
    if (ordering.disabled)
      diagnostics.push(`Disabled hook on ${hook.event}: ${label} was disabled for this generation after timing out.`);
    if (ordering.bestEffortPredecessor)
      diagnostics.push(
        `Best-effort predecessor warning on ${hook.event}: ${label} depends on a bestEffort hook; do not rely on timed-out best-effort hooks as physical completion barriers.`,
      );
  }
  return structuredClone({
    revision: snapshot.revision,
    ready: snapshot.ready,
    hooks,
    activities: snapshot.activities,
    diagnostics,
  });
}

const PROMPT_COVERAGE = `Coverage: the last built system prompt by section and contributor. Tokens are ${TOKEN_ESTIMATOR} estimates. Cache placement is structural; measured cache reads and writes are per request, never per section.`;

/** The prompt snapshot plus why it may be missing or partial. Never includes prompt text. */
export function brainPrompt(snapshot: PoHeadlessPromptSnapshot | undefined, supported: boolean): BrainPrompt {
  if (!supported) return { snapshot: null, diagnostics: ['Coverage gap: this host cannot inspect the system prompt.'] };
  if (!snapshot)
    return { snapshot: null, diagnostics: ['No system prompt has been built in this session yet.', PROMPT_COVERAGE] };
  const diagnostics = [PROMPT_COVERAGE];
  if (snapshot.stage === 'base')
    diagnostics.push('Stage base: built before the first turn, so hook additions are not included yet.');
  const unattributed = snapshot.contributions.filter((entry) => entry.attribution === 'unavailable').length;
  if (unattributed)
    diagnostics.push(
      `${unattributed} contribution${unattributed === 1 ? '' : 's'} lost exact attribution to a later rewrite.`,
    );
  if (snapshot.removed.length)
    diagnostics.push(`Sections removed since the previous prompt: ${snapshot.removed.join(', ')}.`);
  return structuredClone({ snapshot, diagnostics });
}

/** The namespaces this session's scripts can reach: none without exec, portable ones only without live objects. */
export function visibleCodemodeEntries(
  codemode: Pick<PoCodemodeService, 'entries'> | undefined,
  isolate: { readonly liveObjects?: boolean } | undefined,
  tools: readonly { readonly name: string }[],
): PoCodemodeEntry[] {
  if (!codemode?.entries || !isolate || !tools.some((tool) => tool.name === 'exec')) return [];
  return codemode.entries().filter((entry) => isolate.liveObjects || entry.portable);
}
/** The handler's stable wrappers are not plugin declarations, but belong to Session MCP. */
export function brainSkillsGraph(
  capabilities: PoHeadlessCapabilitySnapshot['capabilities'],
  packages: Parameters<typeof skillsGraph>[1],
  namespaces: Parameters<typeof skillsGraph>[2],
  reads: BrainSessionReads,
) {
  const { graph } = skillsGraph(capabilities, packages, namespaces);
  const withOutbound = withOutboundMcpGraph(graph, reads.inspectOutboundMcp?.(), packages);
  const remote = reads.inspectSessionMcp?.();
  if (!remote) return withOutbound;
  return withSessionMcpGraph(
    withOutbound,
    {
      revision: remote.revision,
      capabilities: [
        ...remote.capabilities,
        ...SESSION_MCP_EXTRA_TOOLS.map(({ name, description }) => ({
          kind: 'tool' as const,
          source: '@agimon-ai/po-session-mcp',
          name,
          description,
          active: true,
        })),
      ],
      ...(remote.unavailable ? { unavailable: remote.unavailable } : {}),
      ...(remote.reExportLinks ? { reExportLinks: remote.reExportLinks } : {}),
    },
    packages,
  );
}

/** Skills with their relations and the skills that point back at them, from the applied capability snapshot. */
export function brainSkills(
  snapshot: PoHeadlessCapabilitySnapshot | undefined,
  name?: unknown,
  namespaces: readonly PoCodemodeEntry[] = [],
): BrainSkills {
  if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 256))
    throw new BrainInputError({ message: 'name must be a skill name.' });
  if (!snapshot)
    return {
      revision: null,
      ready: false,
      skills: [],
      diagnostics: ['Coverage gap: this host cannot inspect skills.'],
    };
  if (!snapshot.ready)
    return {
      revision: snapshot.revision,
      ready: false,
      skills: [],
      diagnostics: ['Coverage gap: selection is not coherently applied; skill inventory is unavailable.'],
    };
  const skills = snapshot.capabilities.filter((capability) => capability.kind === 'skill');
  const used = usedSkills(skills);
  const referencedBy = new Map<string, BrainSkill['referencedBy'][number][]>();
  for (const skill of skills)
    for (const relation of skill.relations ?? []) {
      // The graph drops self-links, so the summary does too.
      if (relation.skill === skill.name) continue;
      const list = referencedBy.get(relation.skill) ?? [];
      // Two relations from one copy, such as requires and a body link, are still one back reference per kind.
      if (
        !list.some(
          (entry) => entry.name === skill.name && entry.source === skill.source && entry.kind === relation.kind,
        )
      )
        list.push({ name: skill.name, source: skill.source, kind: relation.kind });
      referencedBy.set(relation.skill, list);
    }
  const { diagnostics } = skillsGraph(skills, [], namespaces);
  for (const skill of skills)
    for (const message of skill.diagnostics ?? []) diagnostics.push(`${skill.name} (${skill.source}): ${message}`);
  // One name registered by several owners is one skill; count the copy relations resolve to.
  const unknown = [...used.values()].filter((skill) => skill.relations === undefined).length;
  if (unknown)
    diagnostics.push(
      `${unknown} skill${unknown === 1 ? ' has' : 's have'} relations unknown: not read and none declared.`,
    );
  // One owner registering one name under several conditions is one skill offered when any of them holds.
  const rows = new Map<string, PoHeadlessCapabilitySnapshot['capabilities'][number][]>();
  for (const skill of skills) {
    const key = `${skill.source}\0${skill.name}`;
    rows.set(key, [...(rows.get(key) ?? []), skill]);
  }
  const result: BrainSkills = {
    revision: snapshot.revision,
    ready: true,
    skills: [...rows.values()]
      .filter(([first]) => name === undefined || first!.name === name)
      .map((copies) => {
        const skill = copies.find((copy) => copy.active) ?? copies[0]!;
        const conditions = [
          ...new Map(
            copies.flatMap((copy) => (copy.when ? [[JSON.stringify(copy.when), copy.when] as const] : [])),
          ).values(),
        ];
        return {
          name: skill.name,
          source: skill.source,
          active: skill.active,
          ...(skill.description && { description: skill.description }),
          ...(skill.reason ? { reason: skill.reason } : {}),
          ...(skill.when ? { when: skill.when } : {}),
          ...(copies.length > 1 && conditions.length > 1 ? { whenAny: conditions } : {}),
          ...(skill.relations ? { relations: skill.relations } : {}),
          // A relation names a skill, so only the copy that name resolves to is pointed at, not a shadowed one.
          referencedBy: copies.includes(used.get(skill.name)!) ? (referencedBy.get(skill.name) ?? []) : [],
        };
      }),
    diagnostics,
  };
  if (name !== undefined && result.skills.length === 0) diagnostics.push(`No skill named ${name} in this session.`);
  return structuredClone(result);
}

const STALE_MCP_NODE = 'That MCP snapshot revision is no longer current. Refresh the Brain graph.';

/** Canonical-ID sanitized MCP node detail for outbound tools, inbound tools, and inbound skills. */
export function brainMcpNodeDetail(
  reads: BrainSessionReads,
  input: { readonly nodeId: unknown; readonly revision: unknown },
): BrainMcpNodeDetail {
  const { nodeId, revision } = input;
  if (typeof nodeId !== 'string' || !nodeId.trim() || nodeId.length > 300) {
    throw new BrainInputError({ message: 'nodeId must be a canonical MCP node identifier.' });
  }
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    throw new BrainInputError({ message: 'revision must be a non-negative integer.' });
  }

  if (nodeId.startsWith('outbound-mcp-tool:')) {
    const rest = nodeId.slice('outbound-mcp-tool:'.length);
    const slash = rest.indexOf('/');
    if (slash <= 0 || slash === rest.length - 1) {
      throw new BrainInputError({
        message: 'outbound-mcp-tool nodeId must be formatted as outbound-mcp-tool:<server>/<tool>.',
      });
    }
    const serverName = rest.slice(0, slash);
    const toolName = rest.slice(slash + 1);
    const result = reads.readOutboundMcpToolDetail?.(serverName, toolName, revision);
    if (!result || result.status === 'not_found') {
      throw new BrainNotFoundError({ message: `Outbound MCP tool ${nodeId} was not found.` });
    }
    if (result.status !== 'ok') {
      throw new BrainPromptConflict({ message: STALE_MCP_NODE });
    }
    return result.detail;
  }

  if (nodeId.startsWith('mcp-tool:') || nodeId.startsWith('mcp-skill:')) {
    const remote = reads.inspectSessionMcp?.();
    if (!remote) {
      throw new BrainNotFoundError({ message: `Session MCP snapshot is unavailable for ${nodeId}.` });
    }
    if (remote.revision !== revision) {
      throw new BrainPromptConflict({ message: STALE_MCP_NODE });
    }
    const allCapabilities = [
      ...remote.capabilities,
      ...SESSION_MCP_EXTRA_TOOLS.map(({ name, description }) => ({
        kind: 'tool' as const,
        source: '@agimon-ai/po-session-mcp',
        name,
        description,
        active: true,
      })),
    ];
    const surface = reads.readToolSurface?.();
    if (nodeId.startsWith('mcp-tool:')) {
      const cap = allCapabilities.find(
        (candidate) => candidate.kind === 'tool' && `mcp-tool:${candidate.source}/${candidate.name}` === nodeId,
      );
      if (!cap) {
        throw new BrainNotFoundError({ message: `Inbound Session MCP tool ${nodeId} was not found.` });
      }
      const surfaceTool = surface?.tools.find((candidate) => candidate.name === cap.name);
      const paramSummary = extractMcpParameterSummaries(surfaceTool?.parameters);
      return {
        kind: 'inbound-mcp-tool',
        nodeId,
        revision: remote.revision,
        source: sanitizeMcpIdentifier(cap.source),
        toolName: sanitizeMcpIdentifier(cap.name),
        active: cap.active,
        availability: 'available',
        grantScopeNote: 'connection-dependent',
        ...paramSummary,
      };
    }

    const cap = remote.capabilities.find(
      (candidate) => candidate.kind === 'skill' && `mcp-skill:${candidate.source}/${candidate.name}` === nodeId,
    );
    if (!cap) {
      throw new BrainNotFoundError({ message: `Inbound Session MCP skill ${nodeId} was not found.` });
    }
    const toolIds = new Set(
      allCapabilities
        .filter((candidate) => candidate.kind === 'tool')
        .map((candidate) => `mcp-tool:${candidate.source}/${candidate.name}`),
    );
    const guidedToolIds = (cap.guides ?? [])
      .map((toolName) => `mcp-tool:${cap.source}/${toolName}`)
      .filter((id) => toolIds.has(id));
    const hasBody = Boolean(surface?.skills.some((candidate) => candidate.name === cap.name));
    return {
      kind: 'inbound-mcp-skill',
      nodeId,
      revision: remote.revision,
      source: sanitizeMcpIdentifier(cap.source),
      skillName: sanitizeMcpIdentifier(cap.name),
      active: cap.active,
      availability: 'available',
      grantScopeNote: 'connection-dependent',
      guidedToolIds,
      hasBody,
    };
  }

  throw new BrainInputError({ message: 'nodeId must start with outbound-mcp-tool:, mcp-tool:, or mcp-skill:.' });
}

const STALE_PROMPT = 'That prompt revision is no longer current. Call brain.prompt() again.';

function promptRevision(value: unknown): number {
  if (!Number.isSafeInteger(value))
    throw new BrainInputError({ message: 'revision must be the revision from brain.prompt().' });
  return value as number;
}

/** Prompt text for exactly one section or contribution of a live revision. Throws BrainPromptConflict on a stale revision or unknown id. */
export function brainPromptText(reads: BrainSessionReads, value: unknown): BrainPromptText {
  const { revision: raw, section, contribution: id } = input(value);
  const revision = promptRevision(raw);
  if ((section === undefined) === (id === undefined))
    throw new BrainInputError({ message: 'Pass exactly one of section or contribution.' });
  if (section !== undefined && (typeof section !== 'string' || section.length > 256))
    throw new BrainInputError({ message: 'section must be a section key.' });
  if (id !== undefined && (typeof id !== 'string' || id.length > 256))
    throw new BrainInputError({ message: 'contribution must be a contribution id.' });
  if (!reads.inspectPrompt || !reads.readPromptText) throw new Error('This host cannot read the system prompt.');
  const snapshot = reads.inspectPrompt();
  if (!snapshot || snapshot.revision !== revision) throw new BrainPromptConflict({ message: STALE_PROMPT });
  const contribution = id === undefined ? null : (snapshot.contributions.find((entry) => entry.id === id) ?? null);
  if (id !== undefined && !contribution) throw new BrainPromptConflict({ message: `Unknown contribution ${id}.` });
  if (section !== undefined && !snapshot.sections.some((entry) => entry.key === section))
    throw new BrainPromptConflict({ message: `Unknown section ${section}.` });
  const text = reads.readPromptText(
    id === undefined ? { revision, section: section as string } : { revision, contribution: id as string },
  );
  if (text === undefined) throw new BrainPromptConflict({ message: STALE_PROMPT });
  return structuredClone({
    revision: snapshot.revision,
    section: contribution?.section ?? (section as string | undefined) ?? null,
    contribution,
    text,
  });
}

const MAX_PREVIEW_CHANGES = 64;
const MAX_PREVIEW_TEXT = 200_000;
const MAX_PREVIEW_TOTAL = 1_000_000;

function promptChanges(value: unknown): PoHeadlessPromptChange[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PREVIEW_CHANGES)
    throw new BrainInputError({ message: `changes must be 1 to ${MAX_PREVIEW_CHANGES} entries.` });
  let total = 0;
  return value.map((change: unknown) => {
    const { contribution, operation, text } = (change ?? {}) as Record<string, unknown>;
    if (typeof contribution !== 'string' || !contribution)
      throw new BrainInputError({ message: 'Each change needs a contribution id.' });
    if (operation === 'exclude') return { contribution, operation };
    if (operation !== 'replace') throw new BrainInputError({ message: 'operation must be exclude or replace.' });
    if (typeof text !== 'string' || text.length > MAX_PREVIEW_TEXT)
      throw new BrainInputError({ message: `replace needs text of at most ${MAX_PREVIEW_TEXT} characters.` });
    total += text.length;
    if (total > MAX_PREVIEW_TOTAL)
      throw new BrainInputError({ message: `Replacement text totals at most ${MAX_PREVIEW_TOTAL} characters.` });
    return { contribution, operation, text };
  });
}

/** What changes would do to a live revision. Runs no hooks or models and changes nothing. */
export function brainPreviewPrompt(reads: BrainSessionReads, value: unknown): PoHeadlessPromptPreview {
  const { revision: raw, changes } = input(value);
  const revision = promptRevision(raw);
  if (!reads.previewPrompt) throw new Error('This host cannot preview the system prompt.');
  const preview = reads.previewPrompt({ revision, changes: promptChanges(changes) });
  if (!preview) throw new BrainPromptConflict({ message: STALE_PROMPT });
  return structuredClone(preview);
}

export function createBrain(options: BrainOptions, index = createBrainIndex()): Brain {
  const services: Brain['services'] = (signal) => {
    signal?.throwIfAborted();
    options.assertActive?.();
    return structuredClone(options.scope.snapshot());
  };
  return {
    services,
    slots(signal) {
      const snapshot = services(signal);
      const { scope, scopes, packages, clientPackages, diagnostics } = snapshot;
      return index.slots({ scope, scopes, packages, clientPackages, diagnostics });
    },
  };
}

// Explicit wire declarations, kept independent of service values and runtime objects.
const DECLARATIONS = `type Scope = { id: string; level: 'host' | 'workspace' | 'session' };
type Owner = { kind: 'host' | 'package' | 'unknown'; packageName: string | null; origin: 'po' | 'personal' | 'unknown' };
interface WebMetadata { version: 1; slots: { name: string; scope: Scope['level']; description?: string; parent?: string; kind: 'data' | 'component' }[]; fills: { id: string; slot: string | null; scope: Scope['level']; placement: 'verified' | 'unverified' }[]; diagnostics: string[] }
interface PackageMetadata { scope: Scope; owner: Owner; web: WebMetadata | null; native?: WebMetadata | null }
interface ServicesSnapshot { scope: Scope; scopes: Scope[]; packages: PackageMetadata[]; clientPackages?: PackageMetadata[]; services: { id: string; name: string; scope: Scope; visibleFrom: Scope; owner: Owner; public: boolean; description: string | null }[]; consumers: { id: string; name: string; scope: Scope; owner: Owner }[]; edges: { consumer: string; service: string | null; name: string; status: 'resolved' | 'waiting'; kind?: 'inject' | 'follow' }[]; diagnostics: string[] }
interface SlotsSnapshot { scope: Scope; scopes: Scope[]; slots: { id: string; name: string; scope: Scope; owner: Owner; description: string | null; parent: string | null; kind: 'data' | 'component' }[]; fills: { id: string; slot: string | null; scope: Scope; owner: Owner; placement: 'verified' | 'unverified' }[]; diagnostics: string[] }
type GraphKind = 'backend' | 'web' | 'native' | 'lifecycle' | 'prompt' | 'skills' | 'peers';
/** all: every layer merged by id, each node and link tagged with its layers. latent: the session latent catalog, what this session could turn on. */
type GraphSelection = GraphKind | 'latent' | 'all';
type Role = 'service' | 'namespace' | 'plugin' | 'slot' | 'event' | 'hook' | 'section' | 'skill' | 'tool' | 'peer' | 'profile' | 'peer-capability' | 'mode' | 'latent';
/** layers and provenance appear in kind 'all'. provenance: mounted in the browser (web) or installed on the server (native). latentKind, active, approvable, activationHint, requestVia and guide come from a latent offer: call requestVia (such as modes.enable) to ask the person to turn it on. */
interface GraphNode { id: string; label: string; role: Role; detail: string; sessionId?: string; self?: boolean; trustedAssistant?: boolean; phase?: 'idle' | 'turn' | 'compaction' | 'retry'; awaitingInput?: boolean; status?: { text?: string; busy?: true; expiresAt: string }; origin?: string; layers?: (GraphKind | 'latent')[]; provenance?: ('mounted' | 'installed')[]; latentKind?: 'mode' | 'catalog-plugin' | 'domain' | 'extension-layer' | 'namespace' | 'settled-artifact'; active?: boolean; approvable?: boolean; activationHint?: string; requestVia?: string; guide?: string }
/** unlocks: offer -> namespace it binds. activated-by: namespace offer -> its mode, and approvable mode -> the namespace whose member requests it (mode:help -activated-by-> namespace:modes). */
type LinkKind = 'provides' | 'consumes' | 'declares' | 'fills' | 'handles' | 'ships' | 'guides' | 'requires' | 'references' | 'pins' | 'runs' | 'owned-by' | 'equivalent-of' | 'uses' | 'reports-to' | 'shares-group' | 'uses-profile' | 'configured-for' | 'applied-in' | 're-exports' | 'unlocks' | 'activated-by';
type GraphLink = { source: string; target: string; kinds: LinkKind[]; evidence?: string[]; layers?: (GraphKind | 'latent')[]; provenance?: ('mounted' | 'installed')[] };
type LayerStatus = 'included' | 'not-in-scope' | 'unavailable';
/** backend: plugin -consumes|provides-> service. web/native: plugin -fills|declares-> slot. lifecycle: event -> hook -> plugin. prompt: owner -provides-> section with token evidence. skills: owner -ships-> skill -requires|references-> skill. all: merged, plus plugin -provides-> tool, section -pins-> skill|tool|hook, skill -references (via guide)-> namespace. */
interface Graph { kind: GraphSelection; nodes: GraphNode[]; links: GraphLink[]; layerStatus?: Partial<Record<GraphKind | 'latent', LayerStatus>>; diagnostics?: string[] }
interface NodeView { kind: GraphSelection; node: GraphNode; links: { kinds: LinkKind[]; evidence?: string[]; direction: 'out' | 'in'; node: GraphNode }[] }
/** score: sum of the best 10 paths, each its weakest link over its hop count. path starts at start. */
interface RelatedNode { id: string; label: string; role: Role; sessionId?: string; trustedAssistant?: boolean; kinds?: LinkKind[]; direction?: 'out' | 'in'; score: number; hops: number; path: string[] }
/** domain and mode come from selection conditions; relations from cross-plugin skill links. */
interface Cluster { id: string; basis: 'domain' | 'mode' | 'relations'; plugins: string[] }
/** start null with notFound and suggestions when the id matched nothing; latent then lists matching latent offers. resolvedFrom echoes a friendly id; member is the <ns>.<member> part. skippedHubs: busy services, events, slots and shared sections not walked through. */
interface Related { start: GraphNode | null; notFound?: true; candidates?: string[]; suggestions?: string[]; latent?: GraphNode[]; resolvedFrom?: string; member?: string; related: RelatedNode[]; groupedByPlugin: { plugin: string; score: number; nodes: string[] }[]; clusters: Cluster[]; skippedHubs: string[]; layerStatus: Record<GraphKind, LayerStatus> & { latent?: LayerStatus } }
interface Operation { kind: 'tool' | 'codemode'; name: string; source: string; summary: string; args: string; signature?: string; facts?: string[]; fields?: ('content' | 'recheck' | 'capture' | 'evidence')[]; schema?: unknown }
/** hooks: the operation_before / operation_after contract as TypeScript. */
interface Operations { hooks: string; operations: Operation[]; notes: string[] }
interface Lifecycle { revision: number | null; ready: boolean; hooks: { source: string; name: string | null; description: string | null; event: string; order: number; ordering?: { stage: 'guard' | 'prepare' | 'normal' | 'settle' | 'finalize'; before: string[]; after: string[]; concurrent: boolean; batch: number; batchSize: number; cycle?: number[]; disabled?: boolean; crossStageConflicts?: string[]; bestEffortPredecessor?: boolean }; when?: { state?: Record<string, string>; attribution?: { kind: 'mode' | 'domain' | 'shared'; name: string; label?: string }; domain?: string; domains?: string[] }; stats: { calls: number; errors: number; totalDurationMs: number; maxDurationMs: number; lastDurationMs: number | null } }[]; activities: { source: string; name: string; active: boolean }[]; diagnostics: string[] }
interface Contribution { id: string; section: string; owner: { kind: 'core' | 'resource' | 'tool' | 'hook'; sources: string[]; contributors?: { source: string; name: string }[]; name: string | null }; operation: 'base' | 'append' | 'rewrite'; attribution: 'exact' | 'shared' | 'unavailable'; span: { start: number; end: number } | null; tokens: number }
/** placement committed: sits in the structurally cacheable prefix. request-tail: sent after the history, outside that prefix. changed: differs from the previous prompt. Structural estimates, not measured cache hits. */
interface PromptSnapshot { revision: number; stage: 'base' | 'effective'; estimator: string; totalTokens: number; sections: { key: string; placement: 'committed' | 'request-tail'; fingerprint: string; tokens: number; changed: boolean }[]; removed: string[]; contributions: Contribution[] }
interface Prompt { snapshot: PromptSnapshot | null; diagnostics: string[] }
interface PromptText { revision: number; section: string | null; contribution: Contribution | null; text: string }
/** firstChangedCommitted: the first prefix section the change would touch, a structural estimate. tailOnly: only request-tail sections change. */
interface PromptPreview { revision: number; totalTokens: number; deltaTokens: number; sections: { key: string; tokens: number; deltaTokens: number }[]; firstChangedCommitted: string | null; tailOnly: boolean; rejected: { contribution: string; reason: string }[] }
interface Relation { kind: 'requires' | 'references'; skill: string; evidence: 'declared' | 'frontmatter' | 'link'; conditional?: boolean }
/** relations absent: unknown, the text was not read and nothing was declared. when: the selection condition gating that copy. whenAny: one owner's conditions, any of which offers it. */
interface Skills { revision: number | null; ready: boolean; skills: { name: string; source: string; active: boolean; description?: string; reason?: string; when?: { state?: Record<string, string>; attribution?: { kind: 'mode' | 'domain' | 'shared'; name: string; label?: string }; domain?: string; domains?: string[] }; whenAny?: NonNullable<Skills['skills'][number]['when']>[]; relations?: Relation[]; referencedBy: { name: string; source: string; kind: Relation['kind'] }[] }[]; diagnostics: string[] }
declare const brain: {
  /** What sits near a node across every layer, ranked, grouped by plugin and clustered. id takes 'browser.fill', 'skill:codemode-how-to-lint', 'tool:read', 'po-browse', 'hook:<name>', latent ids such as 'help', 'mode:help', 'selfImprove', 'scaffold:plugin' or a domain name, or any node id. */
  related(input: { id: string; depth?: 1 | 2 | 3; limit?: number; includeHubs?: boolean }): Promise<Related>;
  /** The essential map the Brain page draws. Ids look like 'plugin:@scope/name', 'service:po/fs', 'slot:page', 'mode:help'. kind 'all' merges every layer and the latent catalog; kind 'latent' is the catalog alone. */
  graph(input?: { kind?: GraphSelection }): Promise<Graph>;
  /** One node and its direct links in every graph that has it, or only in kind. Friendly ids resolve as in related. Empty when absent. */
  node(input: { id: string; kind?: GraphSelection }): Promise<NodeView[]>;
  /** Raw snapshot with fibers, private services, waiting injections and diagnostics. */
  services(): Promise<ServicesSnapshot>;
  /** Raw web slot declarations, parent links and fill placements. */
  slots(): Promise<SlotsSnapshot>;
   /** Registered hookable operations, with args and facts. name filters exactly, or by prefix ending in '.'; a filter adds tool JSON schemas. */
  operations(input?: { name?: string }): Promise<Operations>;
  /** Applied lifecycle hooks in event dispatch order, activities and live-session measurements. event filters hooks only. */
  lifecycle(input?: { event?: string }): Promise<Lifecycle>;
  /** The last built system prompt: sections in send order with tokens, cache placement and what changed, and every contribution with its owner. No text. */
  prompt(): Promise<Prompt>;
  /** Exact text of one section or contribution of that revision. Keep it out of logs and messages to others. */
  promptText(input: { revision: number; section?: string; contribution?: string }): Promise<PromptText>;
  /** What excluding or replacing contributions would do to tokens and the cached prefix. Changes nothing. */
  previewPrompt(input: { revision: number; changes: { contribution: string; operation: 'exclude' | 'replace'; text?: string }[] }): Promise<PromptPreview>;
  /** Skills with relations, what points back at them, and missing targets. name filters exactly. */
  skills(input?: { name?: string }): Promise<Skills>;
};`;

/** Latent offers for an id that matched nothing else, omitted when none match. */
function latentHits(nodes: readonly BrainNode[]): { latent?: BrainNode[] } {
  return nodes.length ? { latent: [...nodes] } : {};
}

function graphKind(value: unknown): BrainGraphSelection | 'latent' {
  if (value === undefined) return 'backend';
  if (value === 'all' || value === 'latent' || BRAIN_GRAPH_KINDS.includes(value as BrainGraphKind))
    return value as BrainGraphSelection | 'latent';
  throw new Error(`kind must be one of ${BRAIN_GRAPH_KINDS.join(', ')}, latent, all.`);
}

function nodeId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 1024)
    throw new Error('id must be a node id string.');
  return value;
}

function bounded(value: unknown, name: string, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > max)
    throw new BrainInputError({ message: `${name} must be an integer from 1 to ${max}.` });
  return value as number;
}

function input(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  throw new BrainInputError({ message: 'Expected an options object.' });
}

export async function sessionPeerGraph(
  scope: Pick<PoServerScopeService, 'resolve'>,
  sessionId: string,
  local: () => PoSessionPeerGraph | undefined,
  signal: AbortSignal,
): Promise<PoSessionPeerGraph | undefined> {
  signal.throwIfAborted();
  const directory = scope.resolve(PO_FEDERATED_DIRECTORY_CONTRACT);
  const remote = await directory?.discover(sessionId, signal).catch(() => []);
  signal.throwIfAborted();
  const graph = local();
  if (!remote?.length || scope.resolve(PO_FEDERATED_DIRECTORY_CONTRACT) !== directory) return graph;
  const peers = [...(graph?.peers ?? [])];
  const seen = new Set(peers.map((peer) => peer.sessionId));
  for (const peer of remote) {
    if (seen.has(peer.sessionId)) continue;
    seen.add(peer.sessionId);
    peers.push({ sessionId: peer.sessionId, name: peer.name, capabilities: { configured: [] } });
  }
  return { ...graph, peers };
}

type BrainIntelligenceDescriptor = NonNullable<ReturnType<NonNullable<BrainNamespaceOptions['intelligence']>>>[number];

/** Every layer this scope can read, merged. Session layers are not in scope outside a session. */
function unifiedBrain(
  options: BrainNamespaceOptions,
  check: () => void,
  snapshot: ReturnType<Brain['services']>,
  peers: ReturnType<typeof peersGraph>,
  offers?: readonly PoLatentOffer[],
  intelligence?: readonly BrainIntelligenceDescriptor[],
) {
  const reads = options.session ?? {};
  const inSession = snapshot.scope.level === 'session';
  const lifecycle = inSession && options.lifecycle ? brainLifecycle(options.lifecycle()) : undefined;
  const prompt =
    inSession && reads.inspectPrompt ? (brainPrompt(reads.inspectPrompt(), true).snapshot ?? undefined) : undefined;
  const inspected = inSession ? reads.inspectCapabilities?.() : undefined;
  check();
  const capabilities = inspected?.ready ? inspected.capabilities : undefined;
  const layers: BrainUnifiedParts['layers'] = {
    backend: brainGraph(snapshot, 'backend', HOST_SLOT_METADATA),
    web: brainGraph(snapshot, 'web', HOST_SLOT_METADATA),
    native: brainGraph(snapshot, 'native', HOST_SLOT_METADATA),
  };
  if (lifecycle?.ready) layers.lifecycle = lifecycleGraph(lifecycle, snapshot.packages);
  if (prompt) layers.prompt = promptGraph(prompt, snapshot.packages);
  const namespaces = capabilities ? options.namespaces?.() : undefined;
  if (capabilities) layers.skills = brainSkillsGraph(capabilities, snapshot.packages, namespaces, reads);
  check();

  if (peers.layerStatus.peers === 'included') layers.peers = peers;
  const status: Partial<Record<BrainGraphKind, BrainLayerStatus>> = {
    ...(inSession ? {} : Object.fromEntries(BRAIN_SESSION_GRAPH_KINDS.map((kind) => [kind, 'not-in-scope']))),
    ...peers.layerStatus,
  };
  const conditions: NonNullable<BrainRelatedOptions['conditions']> = [
    ...(capabilities ?? []).map(({ source, when }) => ({ source, when })),
    ...(lifecycle?.hooks ?? []).map(({ source, when }) => ({ source, when })),
  ];
  const base = unifiedGraph({
    layers,
    status,
    capabilities,
    contributions: prompt?.contributions,
    packages: snapshot.packages,
    namespaces,
    ...(offers ? { latent: latentGraph(offers) } : {}),
  });
  const merged =
    intelligence !== undefined
      ? {
          ...withIntelligenceContributorsGraph(
            base,
            intelligence.map((descriptor) => ({ descriptor })),
            snapshot.packages,
          ),
          layerStatus: base.layerStatus,
          diagnostics: base.diagnostics,
        }
      : base;
  return { graph: merged, conditions };
}

/** How many related namespaces discover lists after a namespace's declarations. */
export const BRAIN_DISCOVERY_NAMESPACE_LIMIT = 6;

/**
 * Namespaces ranked nearest to one namespace, best first, from the same walk as brain.related.
 * Synchronous for discover: it skips the peer and latent layers, which need async reads.
 */
export function brainRelatedNamespaces(
  options: BrainNamespaceOptions,
  name: string,
  limit = BRAIN_DISCOVERY_NAMESPACE_LIMIT,
): string[] {
  const check = () => options.assertActive();
  check();
  const snapshot = options.service.services();
  const { graph, conditions } = unifiedBrain(
    options,
    check,
    snapshot,
    peersGraph(undefined, snapshot.scope.level === 'session'),
  );
  const start = `namespace:${name}`;
  if (!graph.nodes.some((node) => node.id === start)) return [];
  const walk = brainRelated(graph, start, { depth: 3, limit: 50, conditions, check });
  return walk.related
    .filter((node) => node.role === 'namespace' && node.id !== start)
    .slice(0, limit)
    .map((node) => node.label);
}

/** The discover hint: related namespaces as a plain list, then how to explore them with brain.related. */
export function brainDiscoveryHint(options: BrainNamespaceOptions, name: string): string {
  const explore = `Use brain.related({ id: 'namespace:${name}' }) to explore.`;
  let related: string[];
  try {
    related = brainRelatedNamespaces(options, name);
  } catch {
    // An inactive session or unreadable layer must not break discover; the explore line still works.
    return explore;
  }
  return related.length ? `Related namespaces: ${related.join(', ')}\n${explore}` : explore;
}

export function createBrainNamespace(options: BrainNamespaceOptions): PoCodemodeNamespace {
  return {
    name: 'brain',
    portable: true,
    access: {
      childScope: 'session-only',
      effect: 'read',
      members: {
        graph: { effect: 'read', forkReadonly: true as const },
        related: { effect: 'read', forkReadonly: true as const },
        services: { effect: 'read', forkReadonly: true as const },
        slots: { effect: 'read', forkReadonly: true as const },
        operations: { effect: 'read', forkReadonly: true as const },
        lifecycle: { effect: 'read', forkReadonly: true as const },
        prompt: { effect: 'read', forkReadonly: true as const },
        skills: { effect: 'read', forkReadonly: true as const },
      },
    },
    promptPriority: 40,
    discoveryHint: (name) => brainDiscoveryHint(options, name),
    promptGuideline:
      'Before picking a capability for a task, or when a namespace, skill or mode might already cover it, call brain.related({ id }) to see what connects and what could be turned on, then load the guide it names.',
    summary:
      'Explore one connected graph of services, slots, hooks, prompt sections, skills, namespaces and tools; related() walks from any id. Read-only, any session.',
    declarations: DECLARATIONS,
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('The brain namespace belongs to another session.');
      const caller: string | undefined = run.caller;
      const isForkReadonly = caller === 'fork-readonly';
      let disposed = false;
      if (isForkReadonly) {
        run.onDispose(() => {
          disposed = true;
        });
      }
      const check = () => {
        if (disposed) throw new Error('The brain namespace run is disposed.');
        run.signal.throwIfAborted();
        options.assertActive();
      };
      const readLifecycle = (event?: string) => {
        const snapshot = options.lifecycle?.();
        check();
        return brainLifecycle(snapshot, event);
      };
      const reads = options.session ?? {};
      const readPrompt = () => {
        const snapshot = reads.inspectPrompt?.();
        check();
        return brainPrompt(snapshot, reads.inspectPrompt !== undefined);
      };
      const readSkills = (name?: unknown) => {
        const snapshot = reads.inspectCapabilities?.();
        check();
        return brainSkills(snapshot, name, options.namespaces?.());
      };
      const readPeers = async (snapshot: ReturnType<Brain['services']>) => {
        const inSession = snapshot.scope.level === 'session';
        const peers = inSession ? await options.peers?.(run.signal) : undefined;
        check();
        return peersGraph(peers, inSession);
      };
      /** The session latent catalog, or undefined when this scope has none. */
      const readLatent = async () => {
        const offers = await options.latent?.(run.signal);
        check();
        return offers;
      };
      /** Detached safe intelligence contributor descriptors, or undefined when po/intelligence is unbound. */
      const readIntelligence = () => {
        const descriptors = options.intelligence?.();
        check();
        return descriptors;
      };
      const graph = (kind: Exclude<BrainGraphKind, 'peers'>, snapshot: ReturnType<Brain['services']>) => {
        if (kind === 'lifecycle') return lifecycleGraph(readLifecycle(), snapshot.packages);
        if (kind === 'prompt') return promptGraph(readPrompt().snapshot ?? undefined, snapshot.packages);
        if (kind === 'skills') {
          const capabilities = reads.inspectCapabilities?.();
          const result = capabilities?.ready
            ? brainSkillsGraph(capabilities.capabilities, snapshot.packages, options.namespaces?.(), reads)
            : { nodes: [], links: [] };
          check();
          return result;
        }
        return brainGraph(snapshot, kind, HOST_SLOT_METADATA);
      };
      const unified = (
        snapshot: ReturnType<Brain['services']>,
        peers: ReturnType<typeof peersGraph>,
        offers?: readonly PoLatentOffer[],
        intelligence?: readonly BrainIntelligenceDescriptor[],
      ) => unifiedBrain(options, check, snapshot, peers, offers, intelligence);
      const members = {
        related: async (options_?: unknown): Promise<BrainRelated> => {
          check();
          const values = input(options_);
          const id = nodeId(values.id);
          const depth = bounded(values.depth, 'depth', 3, 3);
          const limit = bounded(values.limit, 'limit', 50, 30);
          if (values.includeHubs !== undefined && typeof values.includeHubs !== 'boolean')
            throw new BrainInputError({ message: 'includeHubs must be a boolean.' });
          const offers = await readLatent();
          const intelligence = readIntelligence();
          const snapshot = options.service.services(run.signal);
          const { graph: merged, conditions } = unified(snapshot, await readPeers(snapshot), offers, intelligence);
          const resolution = resolveBrainId(merged, id);
          const start =
            resolution.ids.length === 1 ? merged.nodes.find((node) => node.id === resolution.ids[0]) : undefined;
          if (!start)
            return structuredClone({
              start: null,
              ...(resolution.ids.length
                ? { candidates: resolution.ids }
                : {
                    notFound: true as const,
                    suggestions: suggestBrainIds(merged, id),
                    ...latentHits(latentMatches(merged, id)),
                  }),
              related: [],
              groupedByPlugin: [],
              clusters: [],
              skippedHubs: [],
              layerStatus: merged.layerStatus,
            });
          const walk = brainRelated(merged, start.id, {
            depth,
            limit,
            includeHubs: values.includeHubs === true,
            conditions,
            check,
          });
          return structuredClone({
            start,
            ...(resolution.resolvedFrom === undefined ? {} : { resolvedFrom: resolution.resolvedFrom }),
            ...(resolution.member === undefined ? {} : { member: resolution.member }),
            ...walk,
            layerStatus: merged.layerStatus,
          });
        },
        graph: async (options_?: unknown) => {
          check();
          const kind = graphKind(input(options_).kind);
          if (kind === 'latent') return { kind, ...latentGraph((await readLatent()) ?? []) };
          const snapshot = options.service.services(run.signal);
          const offers = kind === 'all' ? await readLatent() : undefined;
          const intelligence = kind === 'all' ? readIntelligence() : undefined;
          if (kind === 'peers') return readPeers(snapshot);
          return kind === 'all'
            ? { kind, ...unified(snapshot, await readPeers(snapshot), offers, intelligence).graph }
            : { kind, ...graph(kind, snapshot) };
        },
        node: async (options_?: unknown) => {
          check();
          const values = input(options_);
          const id = nodeId(values.id);
          const offers = await readLatent();
          const intelligence = readIntelligence();
          const kinds: readonly (BrainGraphSelection | 'latent')[] =
            values.kind === undefined
              ? [...BRAIN_GRAPH_KINDS, ...(offers ? ['latent' as const] : [])]
              : [graphKind(values.kind)];
          const snapshot = options.service.services(run.signal);
          // Friendly ids resolve against every layer, unfolded, so hooks and sections stay addressable.
          const peers = await readPeers(snapshot);
          const merged = unified(snapshot, peers, offers, intelligence).graph;
          const resolved = resolveBrainId(merged, id).ids;
          const ids = resolved.length ? resolved : [id];
          const latent = offers && latentGraph(offers);
          const views = kinds.flatMap((each): BrainNodeView[] => {
            const layer =
              each === 'all'
                ? merged
                : each === 'latent'
                  ? (latent ?? { nodes: [], links: [] })
                  : each === 'peers'
                    ? peers
                    : graph(each, snapshot);
            return ids.flatMap((entry) => brainNodeView(layer, each, entry) ?? []);
          });
          // Tools and namespaces live only in the merged map, so an unscoped miss looks there too.
          return views.length || values.kind !== undefined
            ? views
            : ids.flatMap((entry) => brainNodeView(merged, 'all', entry) ?? []);
        },
        services: async () => {
          check();
          return options.service.services(run.signal);
        },
        slots: async () => {
          check();
          return options.service.slots(run.signal);
        },
        lifecycle: async (options_?: unknown): Promise<BrainLifecycle> => {
          check();
          const { event } = input(options_);
          if (
            event !== undefined &&
            (typeof event !== 'string' || event.length > 64 || !/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/u.test(event))
          )
            throw new Error('event must be a lowercase snake_case name of at most 64 characters.');
          return readLifecycle(event);
        },
        prompt: async (): Promise<BrainPrompt> => {
          check();
          return readPrompt();
        },
        promptText: async (options_?: unknown): Promise<BrainPromptText> => {
          check();
          const result = brainPromptText(reads, options_);
          check();
          return result;
        },
        previewPrompt: async (options_?: unknown) => {
          check();
          const preview = brainPreviewPrompt(reads, options_);
          check();
          return preview;
        },
        skills: async (options_?: unknown): Promise<BrainSkills> => {
          check();
          return readSkills(input(options_).name);
        },
        operations: async (options_?: unknown) => {
          check();
          const { name } = input(options_);
          if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 256))
            throw new Error('name must be an operation name such as browser.fill, or a prefix such as browser.');
          if (!options.operations) throw new Error('This host cannot list operations.');
          return brainOperations(options.operations(), name);
        },
      };
      if (isForkReadonly) {
        return Object.assign(Object.create(null), {
          graph: members.graph,
          related: members.related,
          services: members.services,
          slots: members.slots,
          operations: members.operations,
          lifecycle: members.lifecycle,
          prompt: members.prompt,
          skills: members.skills,
        });
      }
      return members;
    },
  };
}

/** Server-scope plumbing every package receives from its host, never a service another package must provide. */
const INTRINSIC_SERVICES: ReadonlySet<string> = new Set([PO_SERVER_SCOPE_SERVICE, PO_SERVER_HOST_SERVICE]);
/** Latent kinds an agent must be able to find with Help off. */
const REACHABLE_KINDS: ReadonlySet<string> = new Set(['mode', 'catalog-plugin', 'extension-layer', 'namespace']);
const MAX_REACH = 3;

/** Order-independent JSON, so two equal conditions compare equal however their keys were written. */
function canonical(value: unknown): string {
  if (value === undefined) return '';
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
}
function helpGated(when: PoHeadlessCondition | undefined): boolean {
  return (
    when?.state?.['mode'] === PO_HELP_WHEN.state.mode ||
    (when?.attribution?.kind === 'mode' && when.attribution.name === PO_HELP_WHEN.attribution.name)
  );
}

/**
 * Audits one detached session view for the discovery contract: namespace guides, Help skill gating,
 * Help-off reach to latent offers, and a clean skill and service inventory. Pure; never reads a host.
 */
export function auditBrainHealth(snapshot: BrainHealthSnapshot): BrainHealthReport {
  const findings: BrainHealthFinding[] = [];
  const add = (check: BrainHealthFinding['check'], code: string, subject: string, message: string) =>
    findings.push({ check, code, subject, message });
  const byName = new Map<string, BrainHealthSkill[]>();
  for (const skill of snapshot.skills) byName.set(skill.name, [...(byName.get(skill.name) ?? []), skill]);

  // 1. Every namespace guide resolves, is pinned, and is listed under the namespace's own condition.
  const guides = new Set<string>();
  for (const namespace of snapshot.namespaces) {
    guides.add(namespace.guide);
    const copies = byName.get(namespace.guide) ?? [];
    if (copies.length === 0) {
      add(
        'namespace-guide',
        'guide-missing',
        namespace.name,
        `${namespace.name} names guide ${namespace.guide}, which no package ships.`,
      );
      continue;
    }
    if (!copies.some((copy) => copy.pinned === true))
      add(
        'namespace-guide',
        'guide-unpinned',
        namespace.name,
        `${namespace.guide} guides ${namespace.name} but is not pinned.`,
      );
    if (!copies.some((copy) => canonical(copy.when) === canonical(namespace.when)))
      add(
        'namespace-guide',
        'guide-when-mismatch',
        namespace.name,
        `${namespace.guide} is offered under ${canonical(copies[0]!.when) || 'no condition'}, but ${namespace.name} binds under ${canonical(namespace.when) || 'no condition'}.`,
      );
  }

  // 2. Help how-to skills carry the Help condition; Help skills other than namespace guides stay unpinned.
  for (const skill of snapshot.skills) {
    const subject = `${skill.name} (${skill.source})`;
    const howTo = skill.name.startsWith('help-how-to-');
    if (howTo && canonical(skill.when) !== canonical(PO_HELP_WHEN))
      add('help-skill', 'help-when-missing', subject, `${skill.name} is not gated by PO_HELP_WHEN.`);
    if ((howTo || skill.source === HELP_PACKAGE_SOURCE) && skill.pinned === true && !guides.has(skill.name))
      add('help-skill', 'help-skill-pinned', subject, `${skill.name} is pinned but guides no namespace.`);
  }

  // 3. With Help off: a pinned guide (step 0) names its namespace (1); brain.graph lists every offer (2); one link further (3).
  const visible = snapshot.namespaces.filter((namespace) => !helpGated(namespace.when));
  const members = new Map(visible.map((namespace) => [namespace.name, new Set(namespace.memberPaths ?? [])]));
  const graph = latentGraph(snapshot.latent);
  const reach = new Map<string, number>();
  for (const namespace of visible)
    if ((byName.get(namespace.guide) ?? []).some((copy) => copy.pinned === true && !helpGated(copy.when)))
      reach.set(`namespace:${namespace.name}`, 1);
  if (reach.has('namespace:brain')) for (const node of graph.nodes) if (!reach.has(node.id)) reach.set(node.id, 2);
  for (let changed = true; changed;) {
    changed = false;
    for (const { source, target } of graph.links)
      for (const [from, to] of [
        [source, target],
        [target, source],
      ] as const) {
        const next = (reach.get(from) ?? Infinity) + 1;
        if (next < (reach.get(to) ?? Infinity)) {
          reach.set(to, next);
          changed = true;
        }
      }
  }
  for (const node of graph.nodes) {
    const kind = node.latentKind ?? (node.role === 'namespace' ? 'namespace' : undefined);
    if (!kind || !REACHABLE_KINDS.has(kind)) continue;
    const steps = reach.get(node.id);
    if (steps === undefined || steps > MAX_REACH)
      add('latent-reach', 'unreachable', node.id, `${node.id} is not reachable in ${MAX_REACH} steps with Help off.`);
  }
  for (const offer of snapshot.latent) {
    if (offer.requestVia !== undefined) {
      const dot = offer.requestVia.indexOf('.');
      const name = dot < 0 ? offer.requestVia : offer.requestVia.slice(0, dot);
      const member = dot < 0 ? undefined : offer.requestVia.slice(dot + 1);
      const known = members.get(name);
      if (!known)
        add(
          'latent-reach',
          'request-via-unknown',
          offer.id,
          `${offer.id} asks via ${offer.requestVia}, but no Help-off namespace ${name} exists.`,
        );
      else if (member !== undefined && !known.has(member))
        add(
          'latent-reach',
          'request-via-unknown',
          offer.id,
          `${offer.id} asks via ${offer.requestVia}, which ${name} does not declare.`,
        );
    }
    if (offer.guide !== undefined && !byName.has(offer.guide))
      add(
        'latent-reach',
        'offer-guide-missing',
        offer.id,
        `${offer.id} names guide ${offer.guide}, which no package ships.`,
      );
  }

  // 4. No duplicate registrations, no mode skill with unknown relations, no waiting edge that is really resolved.
  const seen = new Map<string, number>();
  for (const skill of snapshot.skills) {
    const key = `${skill.source}\0${skill.name}\0${canonical(skill.when)}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
    if (seen.get(key) === 2)
      add(
        'skill-inventory',
        'duplicate-skill',
        `${skill.name} (${skill.source})`,
        `${skill.name} is registered twice by ${skill.source} under one condition.`,
      );
  }
  const unknown = new Set<string>();
  for (const skill of snapshot.skills) {
    const subject = `${skill.name} (${skill.source})`;
    if (skill.when?.attribution?.kind === 'mode' && skill.relations === undefined && !unknown.has(subject)) {
      unknown.add(subject);
      add(
        'skill-inventory',
        'unknown-relations',
        subject,
        `${skill.name} is a mode skill whose relations are unknown.`,
      );
    }
  }
  const services = snapshot.services;
  if (services) {
    const scopeOf = new Map(services.consumers.map((consumer) => [consumer.id, consumer.scope]));
    for (const edge of services.edges) {
      if (edge.status !== 'waiting') continue;
      const scope = scopeOf.get(edge.consumer);
      const provided = services.services.some(
        (service) =>
          service.name === edge.name &&
          (service.scope.level === 'host' ||
            service.scope.id === scope?.id ||
            (service.scope.level === 'workspace' && scope?.level === 'session')),
      );
      if (INTRINSIC_SERVICES.has(edge.name) || provided)
        add(
          'skill-inventory',
          'false-waiting',
          `${edge.consumer} -> ${edge.name}`,
          `${edge.consumer} is shown waiting on ${edge.name}, which is provided.`,
        );
    }
  }
  return {
    ok: findings.length === 0,
    findings,
    reach: Object.fromEntries(
      [...reach]
        .filter(([id]) => graph.nodes.some((node) => node.id === id))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
  };
}
