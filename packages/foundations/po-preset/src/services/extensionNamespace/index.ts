import type { PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import {
  PO_EXTENSIONS_STATE,
  sessionExtensionReceipt,
  type PoHeadlessSelection,
  type PoSessionExtension,
} from '@agimon-ai/po-core/headless';
import { PO_LINT_VERDICT_SERVICE } from '@agimon-ai/po-core/lintVerdict';
import { Cause, Effect, Exit } from 'effect';

import { LintEvidenceFailure } from '../../dataTypes/extensionNamespaceErrors';
import type {
  ExtensionEnableInput,
  ExtensionLintEvidence,
  ExtensionLintPackageEvidence,
  ExtensionNamespaceOptions,
  ExtensionOffer,
} from './type';

export type {
  ExtensionEnableInput,
  ExtensionLintEvidence,
  ExtensionLintPackageEvidence,
  ExtensionNamespaceOptions,
  ExtensionOffer,
} from './type';

const MAX_DETAIL = 300;

function parseLintEvidence(value: unknown): ExtensionLintEvidence | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('lintEvidence must be an object.');
  }
  const { required, packages } = value as { required?: unknown; packages?: unknown };
  if (typeof required !== 'boolean' || !Array.isArray(packages)) {
    throw new Error('lintEvidence must carry required: boolean and packages: array.');
  }
  const parsed: ExtensionLintPackageEvidence[] = [];
  for (const item of packages) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new Error('lintEvidence package entry must be an object.');
    }
    const { packageName, contentRevision, sourceStamp, rulesHash } = item as Record<string, unknown>;
    if (
      typeof packageName !== 'string' ||
      typeof contentRevision !== 'string' ||
      typeof sourceStamp !== 'string' ||
      typeof rulesHash !== 'string'
    ) {
      throw new Error('lintEvidence package entry has invalid fields.');
    }
    parsed.push({ packageName, contentRevision, sourceStamp, rulesHash });
  }
  return { required, packages: parsed };
}

function layerInput(input: unknown): ExtensionEnableInput {
  const { layer, receipt, lintEvidence } = (typeof input === 'object' && input !== null ? input : {}) as Record<
    string,
    unknown
  >;
  if (typeof layer !== 'string' || layer.trim() === '')
    throw new Error('Pass { layer: string }, a layer from extensions.list.');
  if (receipt !== undefined && typeof receipt !== 'string') throw new Error('receipt must be a string.');
  const parsedEvidence = parseLintEvidence(lintEvidence);
  return {
    layer,
    ...(receipt === undefined ? {} : { receipt }),
    ...(parsedEvidence === undefined ? {} : { lintEvidence: parsedEvidence }),
  };
}

const isActive = (layer: string, selection: PoHeadlessSelection): boolean =>
  selection.activeLayers.includes(layer) || (selection.extraLayers ?? []).includes(layer);

const receiptsOf = (selection: PoHeadlessSelection): readonly string[] => selection.state?.[PO_EXTENSIONS_STATE] ?? [];

/** A receipt names its layer; a newer approval of the same layer replaces the older one. */
const receiptLayer = (receipt: string): string | undefined => {
  try {
    const parsed = JSON.parse(receipt) as { layer?: unknown };
    return typeof parsed.layer === 'string' ? parsed.layer : undefined;
  } catch {
    // Not a receipt this package wrote: it can never match a current build, so it names no layer.
    return undefined;
  }
};

const listed = (names: readonly string[]) => {
  const text = names.join(', ') || 'None';
  // safety-cap: approval card UI detail field bound
  return text.length > MAX_DETAIL ? `${text.slice(0, MAX_DETAIL - 1)}…` : text;
};

function findOffer(options: ExtensionNamespaceOptions, layer: string): PoSessionExtension {
  const offer = options.agent.sessionExtensions?.().find((entry) => entry.layer === layer);
  if (!offer) throw new Error(`No layer named ${layer} is offered here. Use extensions.list to find one.`);
  return offer;
}

/** The offer as it can be approved now: every package build is measured, so the receipt pins it exactly. */
function approvableOffer(options: ExtensionNamespaceOptions, layer: string): PoSessionExtension {
  const offer = findOffer(options, layer);
  const unmeasured = offer.packages.filter(({ contentRevision }) => contentRevision === null);
  if (unmeasured.length > 0)
    throw new Error(
      `${layer} has packages Po could not measure (${listed(unmeasured.map(({ packageName }) => packageName))}), so its exact build cannot be approved. Run po sync, then ask again. Packages linked from an editable source checkout are never measured.`,
    );
  return offer;
}

async function evaluateLintEvidence(
  options: ExtensionNamespaceOptions,
  offer: PoSessionExtension,
  receipt: string,
  signal?: AbortSignal,
): Promise<{ readonly evidence: ExtensionLintEvidence; readonly summary: string }> {
  const asError = (cause: unknown) => new LintEvidenceFailure({ cause });
  const exit = await options.invocation.runExit(
    Effect.gen(function* () {
      const verdictService = options.lintVerdict?.();
      const inspected =
        verdictService && options.agent.inspectSessionExtension
          ? yield* Effect.tryPromise({ try: () => options.agent.inspectSessionExtension!(offer.layer), catch: asError })
          : undefined;
      return yield* Effect.try({
        try: () => lintEvidence(options, receipt, verdictService, inspected),
        catch: asError,
      });
    }),
    { signal },
  );
  if (Exit.isFailure(exit)) {
    signal?.throwIfAborted();
    {
      const failure = Cause.squash(exit.cause);
      throw failure instanceof LintEvidenceFailure ? failure.cause : failure;
    }
  }
  return exit.value;
}

function lintEvidence(
  options: ExtensionNamespaceOptions,
  receipt: string,
  verdictService: ReturnType<NonNullable<ExtensionNamespaceOptions['lintVerdict']>>,
  inspected: PoSessionExtension | undefined,
) {
  if (verdictService !== undefined) {
    if (!inspected || sessionExtensionReceipt(inspected) !== receipt) {
      throw new Error('The offered builds changed before approval. Try again.');
    }
    const packages: ExtensionLintPackageEvidence[] = [];
    const lines: string[] = [];
    for (const { packageName, contentRevision, source } of inspected.packages) {
      if (source?.kind === 'registry') continue;
      const verdict =
        source?.buildCurrent &&
        contentRevision !== null &&
        verdictService.currentVerdict(packageName, contentRevision, source.sourceStamp);
      if (!verdict || contentRevision === null) {
        throw new Error(`Lint evidence for ${packageName} changed. Try again.`);
      }
      packages.push({
        packageName,
        contentRevision,
        sourceStamp: verdict.sourceStamp,
        rulesHash: verdict.rulesHash,
      });
      lines.push(
        `${packageName}: clean, ${verdict.files} files, rules ${verdict.rulesHash.slice(0, 12)}, build ${contentRevision.slice(0, 12)}, ${verdict.checkedAt}`,
      );
    }
    return {
      evidence: { required: true, packages },
      summary: lines.length > 0 ? listed(lines) : 'not checked (registry packages only)',
    };
  }

  const expected = options.agent.expectedServiceProviders?.(PO_LINT_VERDICT_SERVICE);
  if (expected === undefined) {
    throw new Error(
      'Code lint verdict service (po/lint-verdict) is not mounted and the host did not report expected providers. Refusing fail-closed; restart or update the host.',
    );
  }
  if (expected.status === 'unknown') {
    const names = expected.unresolved?.length ? ` (${listed(expected.unresolved)})` : '';
    throw new Error(
      `Cannot verify whether code lint is expected because active packages are unresolved or unbuilt${names}: ${expected.reason} Run po sync / build, then try again.`,
    );
  }
  if (expected.providers.length > 0) {
    throw new Error(
      `Expected code lint verdict provider(s) ${listed(expected.providers)} are selected but po/lint-verdict is not mounted. Rebuild or restart this session, then try again.`,
    );
  }
  return {
    evidence: { required: false, packages: [] },
    summary: 'not checked (code lint is not loaded)',
  };
}

function sameLintEvidence(left: ExtensionLintEvidence, right: ExtensionLintEvidence): boolean {
  if (left.required !== right.required || left.packages.length !== right.packages.length) return false;
  return left.packages.every((pkg, index) => {
    const other = right.packages[index];
    return (
      other !== undefined &&
      pkg.packageName === other.packageName &&
      pkg.contentRevision === other.contentRevision &&
      pkg.sourceStamp === other.sourceStamp &&
      pkg.rulesHash === other.rulesHash
    );
  });
}

function createEnableApproval(options: ExtensionNamespaceOptions): PoApprovalPolicy {
  return {
    requirement: 'human',
    // An already loaded layer needs no change, so nothing to approve.
    applies(input) {
      return !isActive(layerInput(input).layer, options.agent.context.selection);
    },
    // Pin the builds and current lint evidence the person sees, so any rebuild or rule change before replay is refused.
    async resolve([input]) {
      const offer = approvableOffer(options, layerInput(input).layer);
      const receipt = sessionExtensionReceipt(offer);
      const { evidence } = await evaluateLintEvidence(options, offer, receipt);
      return [{ layer: offer.layer, receipt, lintEvidence: evidence }];
    },
    async describe(input) {
      const pinned = layerInput(input);
      const offer = approvableOffer(options, pinned.layer);
      const currentReceipt = sessionExtensionReceipt(offer);
      if (pinned.receipt !== currentReceipt) {
        throw new Error('The offered builds changed before approval. Try again.');
      }
      const { evidence, summary } = await evaluateLintEvidence(options, offer, currentReceipt);
      if (pinned.lintEvidence === undefined || !sameLintEvidence(pinned.lintEvidence, evidence)) {
        throw new Error('Lint evidence changed before approval. Try again.');
      }
      return {
        source: 'Extensions',
        title: 'Turn on a workspace layer for this session',
        summary: `Load the packages of layer ${offer.layer} in this session only, from this workspace's presets.yaml. Other sessions and presets.yaml do not change. Its packages run with this session's access, and turning the layer off later stops its tools and skills but does not undo what they did.`,
        details: [
          { label: 'Layer', value: offer.layer },
          { label: 'Packages', value: listed(offer.packages.map(({ packageName }) => packageName)) },
          {
            label: 'Builds',
            value: listed(
              offer.packages.map(
                ({ packageName, contentRevision }) => `${packageName} ${String(contentRevision).slice(0, 12)}`,
              ),
            ),
          },
          { label: 'Lint', value: summary },
        ],
      };
    },
  };
}

// Mutable checkouts stay unapprovable on purpose: Node caches ESM by URL, so a pinned build must be immutable.
const unmeasuredReason = (packages: readonly { packageName: string }[]) =>
  `Po cannot pin an exact build of ${listed(packages.map(({ packageName }) => packageName))}. Run po sync for installed packages; linked source checkouts never qualify. To load it anyway, enable Help (modes.enable({ id: 'help', reason })) and propose a presets.yaml change with selfImprove.propose.`;

/** Workspace layers this session's host offers, with whether each is loaded now. Reads only. */
export function listExtensions(options: ExtensionNamespaceOptions): ExtensionOffer[] {
  const selection = options.agent.context.selection;
  return (options.agent.sessionExtensions?.() ?? []).map((offer) => {
    const unmeasured = offer.packages.filter(({ contentRevision }) => contentRevision === null);
    return {
      layer: offer.layer,
      packages: offer.packages.map(({ packageName }) => packageName),
      active: isActive(offer.layer, selection),
      approvable: unmeasured.length === 0,
      ...(unmeasured.length === 0 ? {} : { unavailableReason: unmeasuredReason(unmeasured) }),
    };
  });
}

export function createExtensionNamespace(options: ExtensionNamespaceOptions): PoCodemodeNamespace {
  const selection = () => options.agent.context.selection;
  const setReceipts = (values: readonly string[]) =>
    options.agent.changeSelection({ axis: 'state', key: PO_EXTENSIONS_STATE, values });
  return {
    name: 'extensions',
    // enable and disable change only this session's layers.
    access: {
      caller: 'main',
      effect: 'session',
      members: {
        list: { effect: 'read' },
      },
    },
    summary:
      "List the layers this workspace's presets.yaml declares, and turn one on for this session only, with the person approving. Never edits presets.yaml.",
    declarations: `declare const extensions: {
  /** Layers this workspace offers. active means it loads in this session now; approvable false means Po cannot pin its build (run po sync; linked source checkouts never qualify). */
  list(): Promise<{ layer: string; packages: string[]; active: boolean; approvable: boolean; unavailableReason?: string }[]>;
  /** Asks the person, then loads the layer's exact current builds in this session only. Main agent only. */
  enable(input: { layer: string }): Promise<{ layer: string; active: boolean }>;
  /** Stops a layer this session turned on. Its tools and skills go; effects it already had remain. No approval. */
  disable(input: { layer: string }): Promise<{ layer: string; active: boolean }>;
};`,
    approval: { enable: createEnableApproval(options) },
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('Extensions namespace belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const check = () => {
        if (disposed) throw new Error('Extensions namespace run is disposed.');
        run.signal.throwIfAborted();
      };
      return {
        async list(): Promise<ExtensionOffer[]> {
          check();
          return listExtensions(options);
        },
        async enable(input: unknown) {
          if (run.caller !== 'main') throw new Error('Only the main agent can turn on a layer.');
          const pinned = layerInput(input);
          check();
          if (isActive(pinned.layer, selection())) return { layer: pinned.layer, active: true };
          const offer = approvableOffer(options, pinned.layer);
          const receipt = sessionExtensionReceipt(offer);
          if (pinned.receipt !== receipt)
            throw new Error(
              `${pinned.layer} changed since it was approved, or was never approved. Ask again so the person sees the current builds.`,
            );
          const { evidence } = await evaluateLintEvidence(options, offer, receipt, run.signal);
          if (pinned.lintEvidence === undefined) {
            if (evidence.required) {
              throw new Error(
                `Lint evidence for ${pinned.layer} is required now, but this legacy approval did not record lint evidence. Ask again.`,
              );
            }
          } else if (!sameLintEvidence(pinned.lintEvidence, evidence)) {
            throw new Error(
              `Lint evidence for ${pinned.layer} changed since it was approved. Ask again so the person sees the current checks.`,
            );
          }
          check();
          await setReceipts([
            ...receiptsOf(selection()).filter((entry) => receiptLayer(entry) !== pinned.layer),
            receipt,
          ]);
          return { layer: pinned.layer, active: isActive(pinned.layer, selection()) };
        },
        async disable(input: unknown) {
          const { layer } = layerInput(input);
          check();
          const current = receiptsOf(selection());
          const remaining = current.filter((entry) => receiptLayer(entry) !== layer);
          if (remaining.length !== current.length) await setReceipts(remaining);
          return { layer, active: isActive(layer, selection()) };
        },
      };
    },
  };
}
