import { defineServiceContract } from './serverScope';

/**
 * Background model prompts that a person may reword through config, while the parts a parser or
 * validator relies on stay owned by code. Neutral by design: consumers name their own prompt ids.
 */

/** `append` adds the override after the default editable text; `replace` swaps the editable text. */
export type ModelPromptMode = 'append' | 'replace';
/** Where the editable text came from. `fallback` means an override failed and the default ran. */
export type ModelPromptSource = 'default' | 'host' | 'workspace' | 'fallback';
/** Config layer a person or approved agent writes. Host is the person's own config and wins. */
export type ModelPromptScope = 'host' | 'workspace';
/** Trusted values from code only. Never transcripts, reviewed content, history or rule prose. */
export type ModelPromptValue = string | number | boolean | null | readonly string[];
export type ModelPromptContext = Readonly<Record<string, ModelPromptValue>>;

export interface ModelPromptDefinition<C extends ModelPromptContext = ModelPromptContext> {
  /** Stable dotted id, such as `wake.steering`. Lowercase letters, digits, dots and dashes. */
  readonly id: string;
  /** Raise when the default wording changes so older overrides report as stale. */
  readonly version: number;
  /** One plain sentence about what the prompt is for. */
  readonly description: string;
  /** The only names a template may use. */
  readonly variables: readonly string[];
  /** Values used for test renders and previews. Must cover every variable. */
  readonly sample: C;
  /** The hardened editable text, in the strict Liquid subset. */
  readonly defaultTemplate: string;
  /** Built in code and appended last. Never passed through Liquid and never overridable. */
  locked(context: C): string;
  /** Set when the prompt decides whether work is accepted, so writes carry a warning. */
  readonly gate?: 'goal' | 'review';
}

export interface ModelPromptOverride {
  readonly mode: ModelPromptMode;
  readonly template: string;
  readonly baseVersion?: number;
}

export interface ModelPromptComposition {
  readonly text: string;
  readonly source: ModelPromptSource;
  /** `<id>@<version>:<source>:<hash of the editable text>`, recorded on results for traceability. */
  readonly revision: string;
  /** The override was written for an older default version. It still applies. */
  readonly stale?: boolean;
  /** Why an override fell back. Never contains template values. */
  readonly warning?: string;
}

export interface ModelPromptStatus {
  readonly id: string;
  readonly version: number;
  readonly description: string;
  readonly gate?: 'goal' | 'review';
  /** Which layer supplies the editable text now. */
  readonly source: Exclude<ModelPromptSource, 'fallback'>;
  readonly mode?: ModelPromptMode;
  readonly stale?: boolean;
  /** The winning override does not validate and the default runs instead. */
  readonly invalid?: string;
}

export interface ModelPromptLayerView {
  /** Hash of the config file text, passed back as `expectedHash` on write. Empty when the file is absent. */
  readonly hash: string;
  readonly override?: ModelPromptOverride;
}

export interface ModelPromptView extends ModelPromptStatus {
  readonly variables: readonly string[];
  readonly sample: ModelPromptContext;
  readonly defaultTemplate: string;
  /** The locked contract rendered with the sample. */
  readonly lockedSample: string;
  readonly host: ModelPromptLayerView;
  /** Absent when the session has no workspace config layer. */
  readonly workspace?: ModelPromptLayerView;
  /** The full prompt the model would get with the sample values. */
  readonly effective: ModelPromptComposition;
  /** Line diff between the default the override was written against and today, when stale and known. */
  readonly staleNote?: string;
}

export type ModelPromptValidation = { readonly ok: true } | { readonly ok: false; readonly error: string };

export interface ModelPromptService {
  /** Add definitions for list and read. Returns a disposer. A duplicate id keeps the higher version. */
  register(definitions: readonly ModelPromptDefinition<any>[]): () => void;
  list(): Promise<readonly ModelPromptStatus[]>;
  /** Throws for an unknown id. */
  read(id: string): Promise<ModelPromptView>;
  /** Build the final text. Works without registration and never throws for a bad override. */
  compose<C extends ModelPromptContext>(
    definition: ModelPromptDefinition<C>,
    context: C,
  ): Promise<ModelPromptComposition>;
  /** Check a template against the strict subset and the definition's variables. */
  validate(definition: ModelPromptDefinition<any>, template: string): ModelPromptValidation;
  /** False when this host cannot write config, so admin writes are not offered. */
  readonly writable: boolean;
  /**
   * Write or clear (`null`) one override. `expectedHash` must match the layer file read earlier,
   * checked inside the writer queue. A mismatch rejects with {@link ModelPromptConflictError}.
   */
  write(
    scope: ModelPromptScope,
    id: string,
    value: Omit<ModelPromptOverride, 'baseVersion'> | null,
    expectedHash: string,
  ): Promise<void>;
}

/** The config file changed after it was read. Nothing was written. */
export class ModelPromptConflictError extends Error {
  readonly _tag = 'ModelPromptConflictError';
  constructor() {
    super('The config changed since it was read. Read again and propose again. Nothing ran.');
    this.name = 'ModelPromptConflictError';
  }
}

/** No prompt service is bound in this session. Consumers fall back to their existing failure handling. */
export class ModelPromptUnavailableError extends Error {
  readonly _tag = 'ModelPromptUnavailableError';
  constructor(readonly promptId: string) {
    super(`The model prompt service is not available in this session, so ${promptId} cannot be built.`);
    this.name = 'ModelPromptUnavailableError';
  }
}

export const MODEL_PROMPT_ID = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/u;

export const PO_MODEL_PROMPTS_CONTRACT = defineServiceContract<ModelPromptService>()('po/model-prompts', {
  scope: 'session',
  description: 'Render background model prompts with host and workspace overrides and locked contracts.',
});
