import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import type { PoLintVerdictService } from '@agimon-ai/po-core/lintVerdict';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { Context } from 'effect';

export interface ExtensionNamespaceOptions {
  readonly invocation: Context.Service.Shape<typeof PoInvocation>;
  readonly sessionId: string;
  readonly lintVerdict?: () => PoLintVerdictService | undefined;
  readonly agent: Pick<
    PoHeadlessHostService,
    'context' | 'changeSelection' | 'sessionExtensions' | 'inspectSessionExtension' | 'expectedServiceProviders'
  >;
}

/** One layer the session's host offers, as `extensions.list` reports it. */
export interface ExtensionOffer {
  readonly layer: string;
  readonly packages: readonly string[];
  /** Loaded in this session now, by its preset or by an approval. */
  readonly active: boolean;
  /** False when a package build is unmeasured, so the person cannot approve an exact build. */
  readonly approvable: boolean;
  /** Set when approvable is false: why, and how to make the layer approvable. */
  readonly unavailableReason?: string;
}

/** Clean code-lint verdict pinned for one local package at approval time (no volatile timestamp). */
export interface ExtensionLintPackageEvidence {
  readonly packageName: string;
  readonly contentRevision: string;
  readonly sourceStamp: string;
  readonly rulesHash: string;
}

/** Pinned code-lint evidence stored beside the build receipt for replay verification. */
export interface ExtensionLintEvidence {
  readonly required: boolean;
  readonly packages: readonly ExtensionLintPackageEvidence[];
}

/** What a person approves: the layer, the exact receipt of its current builds, and pinned lint evidence. */
export interface ExtensionEnableInput {
  readonly layer: string;
  readonly receipt?: string;
  readonly lintEvidence?: ExtensionLintEvidence;
}
