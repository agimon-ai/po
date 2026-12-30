import type { PoHeadlessContent } from './headlessContent';
import type {
  PoHeadlessCapability,
  PoHeadlessCondition,
  PoHeadlessExecutionContext,
  PoHeadlessTool,
  PoSkillRelation,
} from './headlessSession';
import type {
  PoOperationAfterEvent,
  PoOperationAfterResult,
  PoOperationBeforeEvent,
  PoOperationBeforeResult,
} from './operationHook';

/**
 * One package contribution to the session's resource surface.
 *
 * `kind` decides what the model is billed for, and the difference is large:
 * - `context` is EAGER. `read()` runs on every prompt build and the text is pasted
 *   into the system prompt verbatim. Reserve it for small live session state that
 *   exists nowhere on disk. Never use it for a file the package ships: a README
 *   registered this way costs its full length on every single turn.
 * - `skill` is LAZY. Only `name`, `description` and `path` reach the prompt; the
 *   agent reads the file itself when the description matches the task.
 * - `prompt` is inert until the user invokes it by name.
 *
 * The rule in one line: if it is a file the package ships, it is a `skill`.
 */
export interface PoHeadlessResource {
  when?: PoHeadlessCondition;
  name: string;
  /** Model-visible selection signal. A `skill` without one tells the agent nothing. */
  description?: string;
  /** Synchronous, side-effect-free projection of an applied skill from current session state. */
  liveSkill?(appliedText: string): string;
  /** Absolute path of the file `read()` returns, so an advertised skill is one the agent can open. */
  path?: string;
  /**
   * A `skill` listed in the system prompt itself, kept out of the `load_skill` catalog and
   * `search_skills`. For a few always-relevant guides (the code-mode how-tos) that search would miss.
   */
  pinned?: boolean;
  /** A `skill`'s links to other skills by name, so Brain can map them without reading the body. */
  relations?: readonly PoSkillRelation[];
  /** Context text sent fresh at the request tail, never committed to the transcript or cached prefix. */
  requestTail?: boolean;
  /** Context only. Read at prompt time, not during apply. A failed or blank read blocks model dispatch. */
  required?: boolean;
  kind: 'prompt' | 'skill' | 'context';
  /** Opt in only when reading the proposed selection is side-effect free, without activating it. */
  preview?(
    context: Pick<
      PoHeadlessExecutionContext,
      'selection' | 'signal' | 'repoRoot' | 'configRoot' | 'configHomeDirectory' | 'configEnvironment' | 'environment'
    >,
  ): string | Promise<string>;
  read(context: PoHeadlessExecutionContext): string | Promise<string>;
}

export interface PoHeadlessCommand {
  when?: PoHeadlessCondition;
  name: string;
  description: string;
  /** Selection-only control allowed after a coherent selection fails admission. */
  selectionRecovery?: boolean;
  execute(args: string, context: PoHeadlessExecutionContext): void | Promise<void>;
}

export type PoHeadlessEventName =
  | 'session_start'
  /** Startup admission and runtime recovery have completed; hooks may now admit work. */
  | 'session_ready'
  | 'session_shutdown'
  | 'session_tree'
  | 'before_agent_start'
  | 'agent_start'
  | 'agent_end'
  | 'agent_settled'
  | 'turn_start'
  | 'turn_end'
  | 'context'
  | 'before_provider_request'
  | 'provider_request_observed'
  /** A verified person typed a message and it was admitted. Fires before a busy run takes it. Observes only. */
  | 'person_input'
  | 'message_start'
  | 'message_update'
  | 'message_end'
  /** @deprecated Direct tools only. Use operation_before for tool and code-mode effects. */
  | 'tool_call'
  | 'tool_execution_start'
  | 'tool_execution_update'
  | 'tool_execution_end'
  /** @deprecated Direct tools only. Use operation_after for tool and code-mode effects. */
  | 'tool_result'
  /** Before a direct tool or a hooked code-mode member runs; may block, patch args or ask the person. */
  | 'operation_before'
  /** After that call, with its outcome; result patches apply only when it executed. */
  | 'operation_after'
  | 'model_select'
  | 'session_before_compact'
  | 'session_compact';

export type PoHeadlessHookEvent<E extends PoHeadlessEventName> = E extends 'provider_request_observed'
  ? import('../types/server/providerRequest').ProviderRequestObservation
  : E extends 'before_provider_request'
    ? {
        lane: string;
        runId: string;
        model: { provider: string; id: string; api?: string };
        payload: unknown;
      }
    : E extends 'session_before_compact'
      ? {
          reason: string;
          taskId?: string;
          preparation: unknown;
          instructions?: string;
          customInstructions?: string;
        }
      : E extends 'operation_before'
        ? PoOperationBeforeEvent
        : E extends 'operation_after'
          ? PoOperationAfterEvent
          : E extends 'model_select'
            ? { model: { provider: string; id: string } }
            : E extends 'person_input'
              ? {
                  readonly text: string;
                  readonly requestId: string;
                  /** Typed by the owner of this host, not by another member of the session. */
                  readonly hostOwner: boolean;
                }
              : E extends 'session_tree'
                ? Readonly<Record<string, unknown>> & { status?: 'started' | 'completed' | 'aborted' | 'failed' }
                : Readonly<Record<string, unknown>>;

export interface PoHeadlessCompactionResult {
  summary: string;
  tokensBefore: number;
  retainedTail: Record<string, unknown>[];
  usage?: Record<string, unknown>;
  details?: unknown;
  model?: string;
  source?: 'po_autocompact' | 'pi_extension' | 'native_fallback' | 'clear' | 'unknown';
}

export type PoHeadlessHookResult<E extends PoHeadlessEventName> = E extends 'before_provider_request'
  ? { payload: unknown } | void
  : E extends 'session_before_compact'
    ? {
        cancel?: boolean;
        decline?: boolean;
        compaction?: PoHeadlessCompactionResult;
      } | void
    : E extends 'context'
      ? { messages?: unknown[]; systemPrompt?: string } | void
      : E extends 'before_agent_start'
        ? { systemPrompt?: string } | void
        : E extends 'tool_call'
          ? {
              args?: Record<string, unknown>;
              block?: { reason: string; terminate?: boolean };
            } | void
          : E extends 'tool_result'
            ? {
                content?: PoHeadlessContent[];
                details?: unknown;
                isError?: boolean;
                usage?: Record<string, unknown>;
                terminate?: boolean;
              } | void
            : E extends 'operation_before'
              ? PoOperationBeforeResult | void
              : E extends 'operation_after'
                ? PoOperationAfterResult | void
                : unknown;

export const PO_HEADLESS_HOOK_STAGES = ['guard', 'prepare', 'normal', 'settle', 'finalize'] as const;
export type PoHeadlessHookStage = (typeof PO_HEADLESS_HOOK_STAGES)[number];

export type PoHeadlessHook<E extends PoHeadlessEventName = PoHeadlessEventName> = E extends PoHeadlessEventName
  ? {
      when?: PoHeadlessCondition;
      event: E;
      /** Descriptive metadata. Optional on legacy runtime registrations. */
      name?: string;
      description?: string;
      /**
       * Every lifecycle event dispatch uses the same order, skipping empty stages:
       * guard (check admission or fence stale work), prepare (set up inputs), normal
       * (main work, default), settle (read updates), finalize (last checks or cleanup).
       * A hook runs at most once per dispatch. Stages are not states or event statuses:
       * session_tree dispatches separately for started and terminal navigation statuses.
       * Prefer before/after for a specific same-stage dependency. Edges cannot override
       * stages, and ordering does not wait for background work after a handler returns.
       */
      stage?: PoHeadlessHookStage;
      /** Timeout fences context, aborts the signal and disables this generation's observer.
       * External work can continue after logical settlement. Never opt in critical prerequisites. */
      bestEffort?: boolean;
      /** Run before these hook names in the same event. Absent names are ignored. */
      before?: readonly string[];
      /** Wait for these same-event hooks to settle, not necessarily succeed. Missing names are ignored. */
      after?: readonly string[];
      /** Independent observers may overlap other opted-in observers. Decisions and startup stay serial. */
      concurrent?: boolean;
      /** Optional per-invocation timeout in ms for opt-in best-effort hooks (default 5_000 ms). */
      bestEffortTimeoutMs?: number;
      /** `'block'`: a throw or timeout blocks the operation instead of failing open. Cannot combine with `bestEffort`. */
      failure?: E extends 'operation_before' ? 'block' : never;
      handle(
        event: Readonly<PoHeadlessHookEvent<E>>,
        context: PoHeadlessExecutionContext,
      ): PoHeadlessHookResult<E> | Promise<PoHeadlessHookResult<E>>;
    }
  : never;

/** A retained package can register activity without starting disabled watchers or services. */
export interface PoHeadlessActivity {
  when?: PoHeadlessCondition;
  name: string;
  start(context: PoHeadlessExecutionContext): (() => void | Promise<void>) | Promise<() => void | Promise<void>>;
}

/** Visibility controls model discovery only, never admission for external execution. */
export function isPoHeadlessToolModelVisible(tool: Pick<PoHeadlessTool, '_meta'>): boolean {
  const visibility = tool._meta?.ui?.visibility;
  return visibility === undefined || visibility.includes('model');
}

export interface PoHeadlessCapabilitySnapshot {
  readonly revision: number;
  readonly ready: boolean;
  readonly capabilities: readonly PoHeadlessCapability[];
}

/** Detached inspection of the applied session. No handlers, payloads or results. */
export interface PoHeadlessLifecycleSnapshot {
  readonly revision: number;
  readonly ready: boolean;
  readonly hooks: readonly {
    readonly source: string;
    readonly name: string | null;
    readonly description: string | null;
    readonly event: PoHeadlessEventName;
    /** Zero-based resolved dispatch order within the event, not a package priority. */
    readonly order: number;
    readonly ordering?: {
      readonly stage: PoHeadlessHookStage;
      readonly before: readonly string[];
      readonly after: readonly string[];
      readonly concurrent: boolean;
      readonly batch: number;
      readonly batchSize: number;
      readonly cycle?: readonly number[];
      readonly disabled?: boolean;
      readonly crossStageConflicts?: readonly string[];
      readonly bestEffortPredecessor?: boolean;
    };
    readonly when?: PoHeadlessCondition;
    readonly stats: {
      readonly calls: number;
      readonly errors: number;
      readonly totalDurationMs: number;
      readonly maxDurationMs: number;
      readonly lastDurationMs: number | null;
    };
  }[];
  readonly activities: readonly { readonly source: string; readonly name: string; readonly active: boolean }[];
}

/** One package, resource, tool or hook that added text to a prompt section. */
export interface PoHeadlessPromptContribution {
  /** Stable within one snapshot revision. */
  readonly id: string;
  readonly section: string;
  readonly owner: {
    readonly kind: 'core' | 'resource' | 'tool' | 'hook';
    /** Package names. Shared tool guidelines list every owner. */
    readonly sources: readonly string[];
    /** Registered package and namespace or member behind the transport tool. */
    readonly contributors?: readonly { readonly source: string; readonly name: string }[];
    /** Resource, tool or hook name, when there is one. */
    readonly name: string | null;
  };
  readonly operation: 'base' | 'append' | 'rewrite';
  /** exact: span known. shared: one text, several owners. unavailable: a later rewrite replaced it. */
  readonly attribution: 'exact' | 'shared' | 'unavailable';
  /** UTF-16 offsets into the section text, or null when attribution is unavailable. */
  readonly span: { readonly start: number; readonly end: number } | null;
  readonly tokens: number;
}

/**
 * The system prompt the runtime last built, by section and contributor. Text is not included;
 * read it with `readPromptText`. Tokens are estimates from the same tokenizer as the Context panel.
 */
export interface PoHeadlessPromptSnapshot {
  readonly revision: number;
  readonly stage: 'base' | 'effective';
  readonly estimator: string;
  readonly totalTokens: number;
  /** In the order the runtime sends them. */
  readonly sections: readonly {
    readonly key: string;
    /** Structural: committed sections sit in the cacheable prefix; request-tail text is sent after the history. */
    readonly placement: 'committed' | 'request-tail';
    readonly fingerprint: string;
    readonly tokens: number;
    /** Fingerprint differs from the previous snapshot, or the section is new. */
    readonly changed: boolean;
  }[];
  /** Section keys present in the previous snapshot but not this one. */
  readonly removed: readonly string[];
  readonly contributions: readonly PoHeadlessPromptContribution[];
}

/** A hypothetical edit of one contribution. Spans come from the snapshot; text is never applied. */
export interface PoHeadlessPromptChange {
  readonly contribution: string;
  readonly operation: 'exclude' | 'replace';
  /** Required for replace. */
  readonly text?: string;
}

/** What a set of changes would do to the snapshot, computed without hooks, model calls or writes. */
export interface PoHeadlessPromptPreview {
  readonly revision: number;
  readonly totalTokens: number;
  readonly deltaTokens: number;
  readonly sections: readonly { readonly key: string; readonly tokens: number; readonly deltaTokens: number }[];
  /** The first committed section whose text would change, in send order: a structural estimate of where prefix caching could stop. */
  readonly firstChangedCommitted: string | null;
  /** Every change lands in request-tail sections, so the committed prefix text is unchanged. */
  readonly tailOnly: boolean;
  /** Changes that could not be previewed, such as a contribution with no span. */
  readonly rejected: readonly { readonly contribution: string; readonly reason: string }[];
}
/** Session skill discovery tools, adapted to the size of the active catalog. */
export const PO_LOAD_SKILL_TOOL = 'load_skill';
export const PO_SEARCH_SKILLS_TOOL = 'search_skills';
/** Session-scoped inventory of packages expected to provide a service contract in the active selection. */
export type PoExpectedServiceProvidersResult =
  | { readonly status: 'known'; readonly providers: readonly string[] }
  | { readonly status: 'unknown'; readonly reason: string; readonly unresolved?: readonly string[] };
