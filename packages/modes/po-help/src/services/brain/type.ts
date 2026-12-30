import type { PoCodemodeEntry, PoCodemodeMember, PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type {
  PoHeadlessCondition,
  PoHeadlessHostService,
  PoHeadlessLifecycleSnapshot,
  PoSkillRelation,
} from '@agimon-ai/po-core/headless';
import type { PoSessionPeerGraph } from '@agimon-ai/po-core/hubChannel';
import type { PublicContributorDescriptor } from '@agimon-ai/po-core/intelligence';
import type { PoLatentOffer } from '@agimon-ai/po-core/latentCatalog';
import type { PoOperationDeclaration } from '@agimon-ai/po-core/operationHook';
import type { BrainServicesSnapshot, BrainSlotsSnapshot, PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import type { SessionToolSurfaceSnapshot } from '@agimon-ai/po-core/sessionMcpContract';
import type { PoMcpOutboundSnapshot, PoMcpOutboundToolDetailResult } from '@agimon-ai/po-session/mcpOutbound';

import type { BrainGraphKind, BrainLayerStatus, BrainNode, BrainRelatedWalk } from '../../types/brainGraph';

export type { BrainPrompt, BrainSkill, BrainSkills } from '../../types/brainGraph';

/** brain.related: start is null, with suggestions, when the id matched nothing. */
export interface BrainRelated extends BrainRelatedWalk {
  readonly start: BrainNode | null;
  readonly notFound?: true;
  readonly candidates?: string[];
  readonly suggestions?: readonly string[];
  /** The friendly id the caller passed, when it resolved to another. */
  readonly resolvedFrom?: string;
  /** The member of a `<ns>.<member>` id. */
  readonly member?: string;
  /** Latent offers whose id or label matches an id that matched nothing else. */
  readonly latent?: readonly BrainNode[];
  readonly layerStatus: Record<BrainGraphKind, BrainLayerStatus> & { readonly latent?: BrainLayerStatus };
}

export interface Brain {
  services(signal?: AbortSignal): BrainServicesSnapshot;
  slots(signal?: AbortSignal): BrainSlotsSnapshot;
}
export interface BrainOptions {
  scope: Pick<PoServerScopeService, 'snapshot'>;
  assertActive?: () => void;
}
export interface BrainNamespaceOptions {
  sessionId: string;
  service: Brain;
  assertActive: () => void;
  /** The session's live operation sources; absent when the host cannot list them. */
  operations?: () => BrainOperationSources;
  /** Applied lifecycle evidence from this session's host, when supported. */
  lifecycle?: () => PoHeadlessLifecycleSnapshot;
  /** This session's host prompt and skill inspection, when supported. */
  session?: BrainSessionReads;
  /** The host's caller-bound read. Absent on hosts without peer discovery. */
  peers?: (signal: AbortSignal) => PoSessionPeerGraph | undefined | Promise<PoSessionPeerGraph | undefined>;
  /** Code-mode namespaces visible to this session's scripts, for the skills graph; absent without code mode. */
  namespaces?: () => readonly PoCodemodeEntry[];
  /** The session latent catalog's offers; absent when the scope has no catalog. */
  latent?: (signal?: AbortSignal) => Promise<readonly PoLatentOffer[]> | undefined;
  /** Detached safe metadata for proactive intelligence contributors; absent when po/intelligence is unbound. */
  intelligence?: () => readonly PublicContributorDescriptor[] | undefined;
}
export type BrainSessionReads = Partial<
  Pick<
    PoHeadlessHostService,
    'inspectPrompt' | 'readPromptText' | 'previewPrompt' | 'inspectCapabilities' | 'inspectSessionMcp'
  >
> & {
  inspectOutboundMcp?: () => PoMcpOutboundSnapshot | undefined;
  /** Code-mode namespaces visible to this session's scripts, so the HTTP skills read matches brain.skills. */
  namespaces?: () => readonly PoCodemodeEntry[];
  readOutboundMcpToolDetail?: (
    serverName: string,
    toolName: string,
    revision: number,
  ) => PoMcpOutboundToolDetailResult | undefined;
  readToolSurface?: () => SessionToolSurfaceSnapshot | undefined;
};
export interface BrainLifecycle {
  readonly revision: number | null;
  readonly ready: boolean;
  readonly hooks: PoHeadlessLifecycleSnapshot['hooks'];
  readonly activities: PoHeadlessLifecycleSnapshot['activities'];
  readonly diagnostics: readonly string[];
}
/** Where hookable operations come from in one session. */
export interface BrainOperationSources {
  /** Direct tools, which hooks see as kind 'tool' with args [parameters]. */
  readonly tools: readonly { readonly name: string; readonly description: string; readonly parameters: unknown }[];
  readonly namespaces: readonly PoCodemodeNamespace[];
  /** Members the code-mode registry read from one namespace's declarations; absent means none are listed. */
  readonly membersOf?: (namespace: Pick<PoCodemodeNamespace, 'name' | 'declarations'>) => readonly PoCodemodeMember[];
  /** Operations exec emits outside namespaces, such as imported fs writes. */
  readonly host: readonly PoOperationDeclaration[];
}
export interface BrainOperation {
  readonly kind: 'tool' | 'codemode';
  readonly name: string;
  /** 'tool', 'exec', or 'namespace:<name>'. */
  readonly source: string;
  readonly summary: string;
  /** TypeScript of args. */
  readonly args: string;
  /** Callable signature for a member inferred from namespace declarations. */
  readonly signature?: string;
  readonly facts?: readonly string[];
  readonly fields?: readonly string[];
  /** JSON Schema of a direct tool's parameters, included when filtered by name. */
  readonly schema?: unknown;
}
export interface BrainOperations {
  /** The operation_before / operation_after contract as TypeScript. */
  readonly hooks: string;
  readonly operations: readonly BrainOperation[];
  readonly notes: readonly string[];
}

/** One skill registration as the audit sees it: a resource declaration, before the host folds copies. */
export interface BrainHealthSkill {
  readonly source: string;
  readonly name: string;
  readonly when?: PoHeadlessCondition;
  readonly pinned?: boolean;
  /** Absent means not read and none declared. */
  readonly relations?: readonly PoSkillRelation[];
}
/** One code-mode namespace; when is the condition its registration runs under, absent when always on. */
export interface BrainHealthNamespace {
  readonly name: string;
  readonly source: string;
  readonly declarations: string;
  /** Member paths the registry read from declarations, such as `send` or `messages.send`. */
  readonly memberPaths?: readonly string[];
  /** Resolved guide skill name: the explicit guide or `codemode-how-to-<kebab-name>`. */
  readonly guide: string;
  readonly when?: PoHeadlessCondition;
}
/** A detached view of one session for auditBrainHealth. Pure data, no live bindings. */
export interface BrainHealthSnapshot {
  readonly skills: readonly BrainHealthSkill[];
  /** Every namespace the session can bind, Help-gated ones included with their when. */
  readonly namespaces: readonly BrainHealthNamespace[];
  /** The latent catalog as a Help-off session lists it. */
  readonly latent: readonly PoLatentOffer[];
  /** Service edges, services and consumers from brain.services(). */
  readonly services?: Pick<BrainServicesSnapshot, 'services' | 'consumers' | 'edges'>;
}
export type BrainHealthCheck = 'namespace-guide' | 'help-skill' | 'latent-reach' | 'skill-inventory';
export interface BrainHealthFinding {
  readonly check: BrainHealthCheck;
  /** Stable machine code, such as guide-missing or false-waiting. */
  readonly code: string;
  /** The skill, namespace, offer id or edge the finding is about. */
  readonly subject: string;
  readonly message: string;
}
export interface BrainHealthReport {
  readonly ok: boolean;
  readonly findings: readonly BrainHealthFinding[];
  /** Steps from a Help-off entry point to each latent offer node; absent when unreachable. */
  readonly reach: Readonly<Record<string, number>>;
}
