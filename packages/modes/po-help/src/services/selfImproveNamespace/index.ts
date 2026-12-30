import type { PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessRefreshAxis } from '@agimon-ai/po-core/headless';
import type { PoImprovementOutcome, PoImprovementProposal, PoImprovementTarget } from '@agimon-ai/po-core/help';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';

import {
  assertConfined,
  improvementFile,
  readImprovementFile,
  restoreImprovementFile,
  writeImprovementFile,
} from '../improvementApply';
import type { ImprovementFiles } from '../improvementApply/type';
import { readImprovementProposals } from '../improvementStore';
import type { ImprovementStore } from '../improvementStore/type';
import { boundedDiff, fileHash, resolveImprovementLocation, validateImprovementContent } from '../improvementValidator';
import type { ImprovementLocation } from '../improvementValidator/type';
import { scopedStatus } from './guidance';
import { checkSessionSelection, planReload } from './plan';
import { createOperationReceipts } from './receipts';
import type { SelfImproveNamespaceOptions, SelfImproveOperation, SelfImproveScope } from './type';

const MAX_OPERATIONS = 20;
const SCOPES: readonly SelfImproveScope[] = ['session', 'workspace', 'host'];
const AXES: readonly PoHeadlessRefreshAxis[] = ['preset', 'domains', 'profile'];
const OUTCOME_MESSAGE_TYPE = 'po-help/self-improve';

/** One line the agent can pass on to the person without calling operation(). */
function describeOutcome(operation: SelfImproveOperation): string {
  const what = operation.axes
    ? `Refresh ${operation.operationId} (${operation.axes.join(', ')})`
    : operation.syncResult !== undefined || operation.operationId.startsWith('sync-')
      ? `Sync ${operation.operationId} (${operation.scope} scope)`
      : `Reload ${operation.operationId} (${operation.scope} scope)`;
  const tell =
    operation.operationId.startsWith('reload-') && operation.state !== 'applied'
      ? 'Inspect dependent reconciliation in selfImprove.operation(id) and selfImprove.plugins() before retrying. A stop-first replacement may leave a package unavailable. Tell the person the outcome.'
      : 'Tell the person the outcome.';
  if (operation.state === 'failed')
    return `${what} failed: ${(operation.error ?? 'unknown error').replace(/\.$/u, '')}. ${tell}`;
  const result = operation.result;
  const synced = operation.syncResult;
  const parts = [
    result?.installed.length ? `installed ${result.installed.join(', ')}` : '',
    result?.reconciledConsumers?.length ? 'reconciled dependents: ' + result.reconciledConsumers.join(', ') : '',
    result?.removed.length ? `removed ${result.removed.join(', ')}` : '',
    result?.failed.length
      ? `failed ${result.failed.map((item) => `${item.packageName} (${item.reason})`).join(', ')}; check selfImprove.plugins() for previous builds`
      : '',
    synced?.changedPackages.length ? `staged ${synced.changedPackages.join(', ')}` : '',
  ].filter(Boolean);
  // The cross-hint: a reload that found drift suggests a sync, and a sync that staged builds suggests a reload.
  const advisory = result?.advisory ?? synced?.advisory;
  return `${what} ${operation.state}${parts.length ? `: ${parts.join('; ')}` : ''}.${advisory ? ` ${advisory}` : ''} ${tell}`;
}

const DECLARATIONS = `type Scope = 'session' | 'workspace' | 'host';
type Axis = 'preset' | 'domains' | 'profile';
interface PackageFailure { scope: string; packageName: string; stage: 'load' | 'apply' | 'reconcile' | 'runtime' | 'rollback'; reason: string; previous?: 'restored' | 'lost' | 'none'; revision?: string; rolledBackTo?: string; recoveredAt?: string; at: string }
/** Only resolved dependents visible from this session, not a sibling inventory. */
interface LiveService { name: string; ownerScope: 'workspace'|'session'|'session-local-fallback'; dependents: { packageName: string; scope: Scope; kind?: 'inject'|'follow' }[] }
interface Drift { scope: Scope; advisory?: string; packages: { packageName: string; loaded: string | null; built: string | null; removalRevision?: string; changed: boolean; liveServices?: LiveService[] }[]; syncNeeded: boolean; syncDriftReason?: string }
type Target = 'config' | 'domains' | 'presets' | 'lint-rules' | 'review-rules' | 'mcp-config' | 'model-guidance' | 'skill' | 'prompt-template';
interface Proposal {
  proposalId: string; target: Target; path: string; gap: string; rationale: string; verification: string;
  state: 'pending' | 'applied' | 'failed' | 'rolled-back'; beforeHash: string; afterSha256: string; diff: string;
  createdAt: string; appliedAt?: string; rolledBackAt?: string; error?: string;
  outcomes: { verdict: string; evidence: string; at: string }[];
}
interface Operation {
  requestedAt?: string; packages?: string[]; receiptWarning?: string;
  operationId: string; scope: Scope; axes?: Axis[];
  /** partial: inspect installed, removed and failed separately. A previous build may be lost. */
  state: 'queued' | 'applied' | 'partial' | 'failed';
  result?: { reconciledConsumers?: string[]; installed: string[]; removed: string[]; failed: { packageName: string; reason: string }[]; syncNeeded?: boolean; syncDriftReason?: string; advisory?: string };
  syncResult?: { syncedRoots: string[]; changedPackages: string[]; reloadRecommended: boolean; advisory?: string };
  error?: string;
  /** Why the outcome follow-up could not reach you, when it did not. */
  undelivered?: string;
}
declare const selfImprove: {
  /** Packages whose current build failed to load or install, by scope. */
  plugins(): Promise<{ failures: PackageFailure[] }>;
  /** Read-only: per package of one scope, the live and the synced reload identity, and whether sources drifted from the synced builds. Call it before a host reload or sync to get expectedRevisions. */
  status(input: { scope: Scope }): Promise<Drift>;
  /** Queues a reload from the last sync; never runs po sync. Packages can have mixed outcomes. A stop-first replacement can leave a package unavailable. Host reload needs expectedRevisions (the changed packages from selfImprove.status({ scope })) and the host owner's approval. */
  reload(input: { scope: Scope; packages?: string[]; expectedRevisions?: Record<string, string> }): Promise<Operation>;
  /** Queues one po sync that stages new builds for new sessions without touching live ones; the outcome says when you might need to reload(). host needs expectedRevisions and the host owner's approval. */
  sync(input: { scope: Scope; packages?: string[]; expectedRevisions?: Record<string, string> }): Promise<Operation>;
  /** Queues a re-apply of this session's current preset, domains or profile (default: all three) after editing their config; reports its outcome like reload. */
  refresh(input?: { axes?: Axis[] }): Promise<Operation>;
  /** Inspect proposed scope order, additional host changes, build drift and approval impact. Does not execute or grant approval. */
  plan(input?: {packages?: string[]}): Promise<{ steps: {scope: Scope; action: 'blocked'|'sync'|'reload'; ownerApproval:boolean; impact:string; packages:string[]; additionalPackages:string[]; unmeasured:string[]; reason?:string}[]; missing:string[]; advice:string }>;
  /** Recent receipts in this session, including queued operations. Never repeat uncertain effects. */
  operations(): Promise<Operation[]>;
  operation(operationId: string): Promise<Operation>;
  /** Proposes one whole-file change to Po config or guidance. Validated, diffed and saved before the host owner sees the exact diff; nothing is written until they approve. Applying queues a session refresh. Targets: config, domains, presets (fixed paths under .po/), lint-rules, review-rules, mcp-config, model-guidance, skill, prompt-template (path needed). Profiles: use profileAdmin. */
  propose(input: { target: Target; path?: string; content: string; gap: string; rationale: string; verification: string }): Promise<{ proposalId: string; state: 'applied'; refresh: string }>;
  /** Durable proposal history, newest first, diffs redacted and bounded. */
  proposals(input?: { limit?: number }): Promise<{ proposals: Proposal[] }>;
  /** Records post-change verification evidence against an applied or rolled-back proposal. */
  recordOutcome(input: { proposalId: string; verdict: 'improved' | 'unchanged' | 'regressed'; evidence: string }): Promise<Proposal>;
  /** Restores the exact bytes from before an applied proposal, after the host owner approves; queues a session refresh. */
  rollback(input: { proposalId: string }): Promise<{ proposalId: string; state: 'rolled-back'; refresh: string }>;
};`;

const TEXT_LIMIT = 300;
const EVIDENCE_LIMIT = 2000;
const MAX_OUTCOMES = 20;
const VERDICTS: readonly PoImprovementOutcome['verdict'][] = ['improved', 'unchanged', 'regressed'];
const UNAVAILABLE =
  'Self-improve proposals need po/db and po/fs on this host, which are not bound here. Nothing was proposed or changed.';
/** Session refresh only, never a host reload: config files re-apply through their axis; guidance rereads on refresh. */
const REFRESH_AXES: Record<PoImprovementTarget, readonly PoHeadlessRefreshAxis[]> = {
  config: AXES,
  domains: ['domains'],
  presets: ['preset'],
  'lint-rules': AXES,
  'review-rules': AXES,
  'mcp-config': AXES,
  'model-guidance': AXES,
  skill: AXES,
  'prompt-template': AXES,
};

/** Fails closed unless po/db and po/fs are both bound for this session. */
function requireProposals(options: SelfImproveNamespaceOptions): { files: ImprovementFiles; store: ImprovementStore } {
  const proposals = options.proposals;
  const fs = proposals?.fs();
  const store = proposals?.store();
  if (proposals === undefined || fs === undefined || store === undefined) throw new Error(UNAVAILABLE);
  return {
    files: {
      fs,
      path: proposals.path,
      configRoot: proposals.configRoot,
      ...(proposals.homeDirectory === undefined ? {} : { homeDirectory: proposals.homeDirectory }),
      ...(proposals.environment === undefined ? {} : { environment: proposals.environment }),
    },
    store,
  };
}

function boundedText(name: string, value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > TEXT_LIMIT)
    throw new Error(`${name} must be 1 to ${String(TEXT_LIMIT)} characters.`);
  return value;
}

interface ProposalInput {
  readonly location: ImprovementLocation;
  readonly content: string;
  readonly gap: string;
  readonly rationale: string;
  readonly verification: string;
}

/** Validates the agent's input: allowlist, path confinement, text bounds and the proposed bytes' schema. */
function parseProposalInput(input: unknown): ProposalInput {
  const value = (input ?? {}) as Record<string, unknown>;
  const location = resolveImprovementLocation(value.target, value.path);
  return {
    location,
    content: validateImprovementContent(location, value.content),
    gap: boundedText('gap', value.gap),
    rationale: boundedText('rationale', value.rationale),
    verification: boundedText('verification', value.verification),
  };
}

interface ResolvedProposal extends ProposalInput {
  readonly proposalId: string;
  readonly beforeHash: string;
  readonly afterSha256: string;
}

/** The detached replay arguments, rechecked: an approved card still only writes bytes matching its pinned digest. */
function parseResolvedProposal(input: unknown): ResolvedProposal {
  const parsed = parseProposalInput(input);
  const { proposalId, beforeHash, afterSha256 } = (input ?? {}) as Record<string, unknown>;
  if (typeof proposalId !== 'string' || typeof beforeHash !== 'string' || typeof afterSha256 !== 'string')
    throw new Error('This proposal replay is missing its pinned hashes. Nothing was written.');
  if (sha256(parsed.content) !== afterSha256)
    throw new Error('The proposed bytes do not match what was approved. Nothing was written.');
  return { ...parsed, proposalId, beforeHash, afterSha256 };
}

type Card = { readonly diff: string; readonly warning?: string };
type CardMemory = (key: string, card: Card) => void;
type Cards = ReadonlyMap<string, Card>;

/** Every proposal changes files shared by later sessions, so the host owner approves the exact diff. */
function proposePolicy(
  options: SelfImproveNamespaceOptions,
  remember: CardMemory,
  cards: Cards,
  newId: () => string,
  now: () => Date,
): PoApprovalPolicy {
  return {
    requirement: 'human',
    ownerOnly: true,
    conflictKey: (_input, resolved) => {
      const path = (resolved[0] as { path?: unknown } | undefined)?.path;
      return typeof path === 'string' ? `self-improve:propose:${path}` : undefined;
    },
    resolve: async (args) => {
      options.assertActive();
      const { files, store } = requireProposals(options);
      const input = parseProposalInput(args[0]);
      const file = improvementFile(files, input.location);
      await assertConfined(files, file);
      const before = await readImprovementFile(files, file);
      const diff = boundedDiff(input.location, before, input.content);
      const proposal: PoImprovementProposal = {
        proposalId: newId(),
        sessionId: options.sessionId,
        target: input.location.target,
        path: input.location.path,
        gap: input.gap,
        rationale: input.rationale,
        verification: input.verification,
        state: 'pending',
        beforeHash: fileHash(input.location.path, before),
        afterSha256: sha256(input.content),
        diff,
        createdAt: now().toISOString(),
        outcomes: [],
      };
      await store.save(proposal);
      remember(proposal.proposalId, { diff });
      return [
        {
          proposalId: proposal.proposalId,
          target: proposal.target,
          path: proposal.path,
          content: input.content,
          gap: proposal.gap,
          rationale: proposal.rationale,
          verification: proposal.verification,
          beforeHash: proposal.beforeHash,
          afterSha256: proposal.afterSha256,
        },
      ];
    },
    describe: async (input) => {
      const value = (input ?? {}) as Record<string, string | undefined>;
      const proposalId = value.proposalId ?? '';
      const diff =
        cards.get(proposalId)?.diff ?? (await options.proposals?.store()?.get(proposalId))?.proposal.diff ?? '';
      return {
        source: 'Self-improve',
        // safety-cap: approval card UI title bound
        title: `Change ${String(value.path)}`.slice(0, 120),
        summary:
          'Writes this exact change to Po config or guidance shared by later sessions, then refreshes this session.',
        details: [
          // safety-cap: approval card UI detail bound
          { label: 'Target', value: `${String(value.target)} (${String(value.path)})`.slice(0, TEXT_LIMIT) },
          {
            label: 'Reach',
            // safety-cap: approval card UI detail bound
            value: `Every session using ${options.proposals?.configRoot ?? 'this config root'}`.slice(0, TEXT_LIMIT),
          },
          { label: 'Gap', value: String(value.gap) },
          { label: 'Rationale', value: String(value.rationale) },
          { label: 'Verification plan', value: String(value.verification) },
          { label: 'Undo', value: `selfImprove.rollback({ proposalId: '${proposalId}' })` },
        ],
        content: diff,
      };
    },
  };
}

/** The applied proposal a rollback restores, its confined location and absolute file. */
async function rollbackTarget(files: ImprovementFiles, store: ImprovementStore, proposalId: string) {
  const row = await store.get(proposalId);
  if (row === undefined) throw new Error(`No proposal '${proposalId}'.`);
  if (row.proposal.state !== 'applied' || row.snapshot === undefined)
    throw new Error(`Proposal ${proposalId} is ${row.proposal.state}; only an applied proposal can be rolled back.`);
  const location = resolveImprovementLocation(row.proposal.target, row.proposal.path);
  const file = improvementFile(files, location);
  await assertConfined(files, file);
  return { row, location, file };
}

/** A rollback rewrites shared files too; the owner sees the current-to-before diff and any edits since. */
function rollbackPolicy(options: SelfImproveNamespaceOptions, remember: CardMemory, cards: Cards): PoApprovalPolicy {
  return {
    requirement: 'human',
    ownerOnly: true,
    conflictKey: (input) => {
      const id = (input as { proposalId?: unknown } | undefined)?.proposalId;
      return typeof id === 'string' ? `self-improve:rollback:${id}` : undefined;
    },
    resolve: async (args) => {
      options.assertActive();
      const { files, store } = requireProposals(options);
      const proposalId = (args[0] as { proposalId?: unknown } | undefined)?.proposalId;
      if (typeof proposalId !== 'string') throw new Error('rollback needs a proposalId.');
      const { row, location, file } = await rollbackTarget(files, store, proposalId);
      const current = await readImprovementFile(files, file);
      const currentHash = fileHash(location.path, current);
      const snapshot = row.snapshot!;
      const diff = boundedDiff(location, current, snapshot.exists ? (snapshot.content ?? '') : undefined);
      remember(`rollback:${proposalId}`, {
        diff,
        ...(currentHash === row.proposal.afterSha256
          ? {}
          : { warning: `${location.path} was edited after this proposal applied; those edits are undone too.` }),
      });
      return [{ proposalId, currentHash }];
    },
    describe: (input) => {
      const proposalId = String((input as { proposalId?: unknown } | undefined)?.proposalId);
      const card = cards.get(`rollback:${proposalId}`);
      return {
        source: 'Self-improve',
        // safety-cap: approval card UI title bound
        title: `Roll back ${proposalId}`.slice(0, 120),
        summary: 'Restores the exact bytes from before this proposal applied, then refreshes this session.',
        details: [
          { label: 'Proposal', value: proposalId.slice(0, TEXT_LIMIT) },
          ...(card?.warning ? [{ label: 'Warning', value: card.warning.slice(0, TEXT_LIMIT) }] : []),
        ],
        content: card?.diff ?? '',
      };
    },
  };
}

/** The approved revisions of a host call: required, a plain record of package name to reload identity. */
function expectedRevisionsOf(input: unknown): Readonly<Record<string, string>> {
  const { expectedRevisions } = (input ?? {}) as { expectedRevisions?: unknown };
  if (
    typeof expectedRevisions !== 'object' ||
    expectedRevisions === null ||
    Array.isArray(expectedRevisions) ||
    !Object.values(expectedRevisions).every((value) => typeof value === 'string')
  )
    throw new Error(
      "A host reload or sync needs expectedRevisions: call selfImprove.status({ scope: 'host' }) and pass the changed packages with their built or removal revisions.",
    );
  return { ...(expectedRevisions as Record<string, string>) };
}

/**
 * A host reload or sync reaches every session, so the host owner approves the exact package revisions; session and
 * workspace calls run unattended. The replay carries only what the owner approved, and the host re-checks it.
 */
function hostReloadPolicy(
  options: SelfImproveNamespaceOptions,
  action: 'reload' | 'sync' = 'reload',
): PoApprovalPolicy {
  return {
    requirement: 'human',
    ownerOnly: true,
    applies: (input) => {
      if ((input as { scope?: unknown } | undefined)?.scope !== 'host') return false;
      // Refuse before asking anyone: an approval must name exact revisions.
      expectedRevisionsOf(input);
      return true;
    },
    conflictKey: `self-improve:${action}:host`,
    // The replay carries only the scope and the exact revisions the owner approved; packages and confirm are dropped.
    resolve: (args) => [
      { scope: 'host', expectedRevisions: expectedRevisionsOf(Array.isArray(args) ? args[0] : args) },
    ],
    describe: (input) => {
      const failures = options.failures();
      const revisions = Object.entries(expectedRevisionsOf(input));
      return {
        source: 'Self-improve',
        title: action === 'reload' ? 'Reload Po packages on this host' : 'Sync Po packages on this host',
        summary:
          action === 'reload'
            ? 'Applies these revisions to every session on this host. Removal suspends dependent plugins. Some packages may succeed while others fail. A failed stop-first replacement can leave a package unavailable.'
            : 'Rebuilds and stages exactly these packages for new sessions; live sessions keep running until a reload.',
        details: [
          { label: 'Scope', value: 'host (every session)' },
          {
            label: 'Packages',
            value: revisions.length
              ? // safety-cap: approval card UI detail bound
                revisions
                  .map(([name, revision]) =>
                    revision.startsWith('remove:') ? `Remove ${name} @ ${revision.slice(7)}` : `${name} @ ${revision}`,
                  )
                  .join(', ')
                  .slice(0, 600)
              : 'none',
          },
          {
            label: 'Current failures',
            value: failures.length
              ? // safety-cap: approval card UI detail bound
                failures
                  .map((item) => `${item.packageName} (${item.reason})`)
                  .join(', ')
                  .slice(0, 300)
              : 'none',
          },
        ],
      };
    },
  };
}

function parseScope(input: unknown, action: string): SelfImproveScope {
  const { scope } = (input ?? {}) as { scope?: unknown };
  if (scope === 'global') throw new Error("The 'global' scope was renamed to 'host'. Update this client.");
  if (!SCOPES.includes(scope as SelfImproveScope))
    throw new Error(`${action} needs scope 'session', 'workspace' or 'host'.`);
  return scope as SelfImproveScope;
}

/**
 * The service request for one reload or sync. Host calls need the owner's approval and the exact approved revisions;
 * there is no confirm flag that grants anything. Session and workspace calls may name packages and run unattended.
 */
function hostRequest(
  scope: SelfImproveScope,
  input: unknown,
  /** The run's approved call, present only when the owner approved this exact call. */
  approved: unknown,
  action: 'reload' | 'sync',
): { scope: SelfImproveScope; packages?: string[]; expectedRevisions?: Readonly<Record<string, string>> } {
  const { packages, confirm } = (input ?? {}) as { packages?: unknown; confirm?: unknown };
  if (confirm !== undefined)
    throw new Error('confirm grants nothing; host changes need expectedRevisions and approval.');
  if (packages !== undefined && (!Array.isArray(packages) || !packages.every((name) => typeof name === 'string')))
    throw new Error('packages must be a list of package names.');
  if (scope !== 'host') return { scope, ...(packages === undefined ? {} : { packages: packages as string[] }) };
  const expectedRevisions = expectedRevisionsOf(input);
  if (approved === undefined || approved === false)
    throw new Error(`A host ${action} changes every session and needs the host owner's approval. Nothing was queued.`);
  return { scope, expectedRevisions };
}

export function createSelfImproveNamespace(options: SelfImproveNamespaceOptions): PoCodemodeNamespace {
  const receipts = createOperationReceipts(options);
  const newOperation = (
    action: string,
    scope: SelfImproveScope,
    packages?: readonly string[],
  ): SelfImproveOperation => ({
    operationId: action + '-' + (options.operationSuffix?.() ?? crypto.randomUUID()),
    scope,
    state: 'queued',
    ...(options.operationStore
      ? { requestedAt: new Date().toISOString(), ...(packages ? { packages: [...packages] } : {}) }
      : {}),
  });
  // Bind delivery while the tool call is live: a continuation after the request ends can no longer
  // enter the session, so a late admitMessage would fail and the agent would never hear the outcome.
  const bindDelivery = (): ((operation: SelfImproveOperation) => Promise<unknown>) => {
    const message = (operation: SelfImproveOperation) => ({
      type: OUTCOME_MESSAGE_TYPE,
      text: [describeOutcome(operation), operation.receiptWarning].filter(Boolean).join(' '),
      display: true,
    });
    let complete: ReturnType<NonNullable<SelfImproveNamespaceOptions['bindCompletion']>> | undefined;
    try {
      complete = options.bindCompletion?.();
    } catch {
      // Fall back to admitMessage; its failure is recorded on the operation.
      complete = undefined;
    }
    if (complete !== undefined) {
      const send = complete;
      const requestId = `po-help-self-improve:${options.sessionId}:${crypto.randomUUID()}`;
      return (operation) => send(message(operation), requestId);
    }
    return async (operation) => options.admitMessage?.(message(operation), 'followUp');
  };
  // Turn a synchronous provider failure into a terminal receipt, never a permanently queued action.
  const invoke = async <T>(call: () => Promise<T>) => call();
  // The agent hears the outcome on its own instead of being asked whether a queued reload worked.
  const begin = async (queued: SelfImproveOperation) => {
    const deliver = bindDelivery();
    const save = await receipts.start(queued);
    return async (operation: SelfImproveOperation) => {
      const result = await save(operation);
      try {
        await deliver(result);
      } catch (error) {
        await save({ ...result, undelivered: error instanceof Error ? error.message : String(error) });
      }
    };
  };
  const queueRefresh = async (axes: readonly PoHeadlessRefreshAxis[]): Promise<SelfImproveOperation> => {
    const queued = { ...newOperation('refresh', 'session'), axes: [...new Set(axes)] };
    const finish = await begin(queued);
    // A refresh waits for this tool round to end.
    void invoke(() => options.service.refresh({ sessionId: options.sessionId, axes: queued.axes })).then(
      () => finish({ ...queued, state: 'applied' }),
      (error: unknown) =>
        finish({ ...queued, state: 'failed', error: error instanceof Error ? error.message : String(error) }),
    );
    return queued;
  };
  // Diffs computed while a card is created, so describe shows exactly what resolve pinned.
  const cards = new Map<string, { readonly diff: string; readonly warning?: string }>();
  const rememberCard = (key: string, card: { readonly diff: string; readonly warning?: string }) => {
    cards.set(key, card);
    for (const old of cards.keys()) {
      if (cards.size <= MAX_OPERATIONS) break;
      cards.delete(old);
    }
  };
  const newId = options.proposals?.newId ?? (() => `improve-${crypto.randomUUID()}`);
  const now = options.proposals?.now ?? (() => new Date());
  const propose = proposePolicy(options, rememberCard, cards, newId, now);
  const rollback = rollbackPolicy(options, rememberCard, cards);
  return {
    name: 'selfImprove',
    access: {
      caller: 'main',
      effect: 'write',
      members: {
        plugins: { effect: 'read' },
        status: { effect: 'read' },
        operation: { effect: 'read' },
        operations: { effect: 'read' },
        plan: { effect: 'read' },
        proposals: { effect: 'read' },
      },
    },
    summary:
      "Reload Po's own packages after editing them, refresh this session's mode, domains and profile config, or propose, track and roll back owner-approved config and guidance changes, without restarting. Help mode, main agent only.",
    declarations: DECLARATIONS,
    approval: { reload: hostReloadPolicy(options), sync: hostReloadPolicy(options, 'sync'), propose, rollback },
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('The selfImprove namespace belongs to another session.');
      const check = () => {
        run.signal.throwIfAborted();
        options.assertActive();
        if (run.caller !== 'main') throw new Error('Only the main agent may reload or refresh Po.');
      };
      return {
        plugins: async () => {
          check();
          return { failures: JSON.parse(JSON.stringify(options.failures())) as unknown };
        },
        plan: async (input?: unknown) => {
          check();
          return planReload(options, input);
        },
        operations: async () => {
          check();
          return JSON.parse(JSON.stringify(await receipts.list()));
        },
        status: async (input: unknown) => {
          check();
          const scope = parseScope(input, 'status');
          if (options.service.status === undefined) throw new Error('This host does not report package status.');
          return JSON.parse(
            JSON.stringify(
              scopedStatus(
                scope,
                await options.service.status({ scope, sessionId: options.sessionId }),
                options.services,
              ),
            ),
          ) as unknown;
        },
        sync: async (input: unknown) => {
          check();
          const scope = parseScope(input, 'sync');
          const sync = options.service.sync?.bind(options.service);
          if (sync === undefined) throw new Error('This host does not offer a separate sync; use reload.');
          const request = hostRequest(scope, input, run.approvedCall, 'sync');
          const queued = newOperation(
            'sync',
            scope,
            request.packages ?? (request.expectedRevisions && Object.keys(request.expectedRevisions)),
          );
          const finish = await begin(queued);
          void invoke(() => sync({ ...request, sessionId: options.sessionId })).then(
            (syncResult) =>
              finish({
                ...queued,
                state: 'applied',
                syncResult: JSON.parse(JSON.stringify(syncResult)) as SelfImproveOperation['syncResult'],
              }),
            (error: unknown) =>
              finish({ ...queued, state: 'failed', error: error instanceof Error ? error.message : String(error) }),
          );
          return { ...queued };
        },
        reload: async (input: unknown) => {
          check();
          const scope = parseScope(input, 'reload');
          const request = hostRequest(scope, input, run.approvedCall, 'reload');
          if (scope === 'session') {
            await checkSessionSelection(options, request.packages);
            check();
          }
          const queued = newOperation(
            'reload',
            scope,
            request.packages ?? (request.expectedRevisions && Object.keys(request.expectedRevisions)),
          );
          const finish = await begin(queued);
          // Not awaited: a session reload waits for this tool round to end.
          void invoke(() => options.service.reload({ ...request, sessionId: options.sessionId })).then(
            (result) =>
              finish({
                ...queued,
                state: result.failed.length === 0 ? 'applied' : 'partial',
                result: JSON.parse(JSON.stringify(result)) as SelfImproveOperation['result'],
              }),
            (error: unknown) =>
              finish({ ...queued, state: 'failed', error: error instanceof Error ? error.message : String(error) }),
          );
          return { ...queued };
        },
        refresh: async (input: unknown) => {
          check();
          const { axes = AXES } = (input ?? {}) as { axes?: unknown };
          if (
            !Array.isArray(axes) ||
            axes.length === 0 ||
            !axes.every((axis) => AXES.includes(axis as PoHeadlessRefreshAxis))
          )
            throw new Error("refresh axes are 'preset', 'domains' and 'profile'.");
          return JSON.parse(
            JSON.stringify(await queueRefresh(axes as PoHeadlessRefreshAxis[])),
          ) as SelfImproveOperation;
        },
        propose: async (input: unknown) => {
          check();
          if (!run.approvedCall)
            throw new Error("A self-improve proposal needs the host owner's approval. Nothing was written.");
          const { files, store } = requireProposals(options);
          const pinned = parseResolvedProposal(input);
          const row = await store.get(pinned.proposalId);
          if (row === undefined) throw new Error(`No proposal '${pinned.proposalId}'. Nothing was written.`);
          if (row.proposal.state !== 'pending')
            throw new Error(`Proposal ${pinned.proposalId} is already ${row.proposal.state}. Nothing was written.`);
          const fail = async (message: string) => {
            // safety-cap: stored proposal failure message bound
            await store.save({ ...row.proposal, state: 'failed', error: message.slice(0, 300) });
            return new Error(message);
          };
          const file = improvementFile(files, pinned.location);
          await assertConfined(files, file);
          const before = await readImprovementFile(files, file);
          if (fileHash(pinned.location.path, before) !== pinned.beforeHash)
            throw await fail(
              `${pinned.location.path} changed since it was proposed. Nothing was written; propose again.`,
            );
          const snapshot = before === undefined ? { exists: false } : { exists: true, content: before };
          // The prior bytes are durable before the write, so a crash mid-write can still roll back.
          await store.save(row.proposal, snapshot);
          try {
            await writeImprovementFile(files, pinned.location, file, pinned.content, snapshot);
          } catch (error) {
            throw await fail(error instanceof Error ? error.message : String(error));
          }
          await store.save({ ...row.proposal, state: 'applied', appliedAt: now().toISOString() }, snapshot);
          const refresh = await queueRefresh(REFRESH_AXES[pinned.location.target]);
          return { proposalId: pinned.proposalId, state: 'applied', refresh: refresh.operationId };
        },
        proposals: async (input: unknown) => {
          check();
          const { limit } = (input ?? {}) as { limit?: unknown };
          return readImprovementProposals(options.proposals?.store(), typeof limit === 'number' ? { limit } : {});
        },
        recordOutcome: async (input: unknown) => {
          check();
          const { store } = requireProposals(options);
          const { proposalId, verdict, evidence } = (input ?? {}) as Record<string, unknown>;
          if (typeof proposalId !== 'string') throw new Error('recordOutcome needs a proposalId.');
          if (!VERDICTS.includes(verdict as PoImprovementOutcome['verdict']))
            throw new Error("verdict is 'improved', 'unchanged' or 'regressed'.");
          if (typeof evidence !== 'string' || evidence.trim() === '' || evidence.length > EVIDENCE_LIMIT)
            throw new Error(`evidence must be 1 to ${String(EVIDENCE_LIMIT)} characters of what you observed.`);
          const row = await store.get(proposalId);
          if (row === undefined) throw new Error(`No proposal '${proposalId}'.`);
          if (row.proposal.state !== 'applied' && row.proposal.state !== 'rolled-back')
            throw new Error(`Proposal ${proposalId} is ${row.proposal.state}; record outcomes after it is applied.`);
          const outcome: PoImprovementOutcome = {
            verdict: verdict as PoImprovementOutcome['verdict'],
            evidence,
            at: now().toISOString(),
          };
          const updated: PoImprovementProposal = {
            ...row.proposal,
            outcomes: [...row.proposal.outcomes, outcome].slice(-MAX_OUTCOMES),
          };
          await store.save(updated);
          return JSON.parse(JSON.stringify(updated)) as PoImprovementProposal;
        },
        rollback: async (input: unknown) => {
          check();
          if (!run.approvedCall) throw new Error("A rollback needs the host owner's approval. Nothing was restored.");
          const { files, store } = requireProposals(options);
          const { proposalId, currentHash } = (input ?? {}) as { proposalId?: unknown; currentHash?: unknown };
          if (typeof proposalId !== 'string' || typeof currentHash !== 'string')
            throw new Error('rollback replay is missing its pinned proposal.');
          const { row, location, file } = await rollbackTarget(files, store, proposalId);
          if (fileHash(location.path, await readImprovementFile(files, file)) !== currentHash)
            throw new Error(
              `${location.path} changed since the rollback was approved. Nothing was restored; ask again.`,
            );
          await restoreImprovementFile(files, file, row.snapshot!);
          await store.save({ ...row.proposal, state: 'rolled-back', rolledBackAt: now().toISOString() });
          const refresh = await queueRefresh(REFRESH_AXES[location.target]);
          return { proposalId, state: 'rolled-back', refresh: refresh.operationId };
        },
        operation: async (operationId: unknown) => {
          check();
          const operation = typeof operationId === 'string' ? await receipts.get(operationId) : undefined;
          if (operation === undefined) throw new Error(`No operation '${String(operationId)}'.`);
          return JSON.parse(JSON.stringify(operation)) as SelfImproveOperation;
        },
      };
    },
  };
}
