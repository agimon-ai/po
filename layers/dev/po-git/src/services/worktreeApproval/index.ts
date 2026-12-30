import type { PoApprovalDescription } from '@agimon-ai/po-core/approval';

import type { PrunePlan } from '../worktreeNaming';
import { pruneIds, type WorktreeClosePreview } from '../worktreeOperations';
import type { WorktreeApprovalOptions, WorktreeApprovalPolicies, WorktreeApprovalPreview } from './type';

/** The card's own content cap, well under the approval input limit, so a long file list never refuses the card. */
const CONTENT_LIMIT_BYTES = 64 * 1024;
const SOURCE = 'Git';

type Options = Record<string, unknown>;

/** Whole lines up to the cap, then `+N more`, so the person sees exactly what was cut. */
function listContent(lines: readonly string[]): string {
  const kept: string[] = [];
  let size = 0;
  for (const [index, line] of lines.entries()) {
    const bytes = new TextEncoder().encode(line).length + 1;
    if (size + bytes > CONTENT_LIMIT_BYTES - 32) {
      kept.push(`+${String(lines.length - index)} more`);
      break;
    }
    kept.push(line);
    size += bytes;
  }
  return kept.join('\n');
}

function closePreview(preview: WorktreeClosePreview, force: boolean): WorktreeApprovalPreview {
  const { record, dirtyFiles, stopsUnownedSession } = preview;
  const dirty =
    dirtyFiles === undefined
      ? 'dirty state unknown (git status failed)'
      : dirtyFiles.length === 0
        ? 'clean'
        : `${String(dirtyFiles.length)} uncommitted file(s)`;
  return {
    summary: stopsUnownedSession
      ? `Stops live session ${record.sessionId}, which this session does not own, and deletes the checkout.`
      : 'Force-closes the worktree and deletes its checkout, discarding uncommitted work.',
    details: [
      { label: 'Worktree', value: `${record.id} (${record.branch})` },
      { label: 'Path', value: record.path },
      {
        label: 'Session',
        value: stopsUnownedSession ? `${record.sessionId} (live, not this session's)` : record.sessionId,
      },
      { label: 'Force', value: force ? 'yes' : 'no' },
      { label: 'Uncommitted', value: dirty },
      { label: 'HEAD', value: preview.pins.expectedHeadSha },
    ],
    content: listContent([
      ...(dirtyFiles ?? []),
      ...(force ? ['Ignored files such as .env are deleted with the checkout.'] : []),
    ]),
  };
}

function prunePreview(plan: PrunePlan): WorktreeApprovalPreview {
  const kept = plan.keptDirty.length + plan.keptUnknown.length;
  return {
    summary: `Removes ${String(plan.remove.length)} orphaned checkout(s) and forgets ${String(plan.forget.length)} missing record(s).`,
    details: [
      { label: 'Remove', value: String(plan.remove.length) },
      { label: 'Forget', value: String(plan.forget.length) },
      { label: 'Kept', value: `${String(kept)} with uncommitted or unknown work` },
    ],
    content: listContent([
      ...plan.remove.map((record) => `remove ${record.id} ${record.branch} ${record.path}`),
      ...plan.forget.map((record) => `forget ${record.id} ${record.branch}`),
    ]),
  };
}

function describe(title: string, preview: unknown): PoApprovalDescription {
  // resolve always sets the preview; without it the card would describe nothing, so refuse instead.
  if (typeof preview !== 'object' || preview === null) throw new Error('the approval preview is missing');
  const { summary, details, content } = preview as WorktreeApprovalPreview;
  return { source: SOURCE, title, summary, details, ...(content === '' ? {} : { content }) };
}

const asOptions = (value: unknown): Options | undefined =>
  value === undefined
    ? {}
    : typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Options)
      : undefined;

/**
 * Person approval for the two worktree actions that destroy work the caller may not own.
 *
 * close asks only with force, or when it would stop a live session neither run nor
 * parented by the caller; prune asks only when its plan destroys something. Every
 * other call runs ungated. `resolve` pins the evidence the card shows, and the
 * operation refuses with `approval_stale` when the tree has moved by replay.
 */
export function createWorktreeApprovalPolicies(options: WorktreeApprovalOptions): WorktreeApprovalPolicies {
  const { operations, context } = options;
  const inspect = async (id: string, settings: Options) => {
    const force = settings.force === true;
    return { force, preview: await operations.inspectClose(context(), id, force) };
  };
  const plan = (settings: Options): Promise<PrunePlan> | undefined =>
    settings.dryRun === true ? undefined : operations.previewPrune(context());

  const close = {
    async applies(id: unknown, settings: unknown): Promise<boolean> {
      const parsed = asOptions(settings);
      // Malformed input is refused by validation when it runs, before anything is touched.
      if (typeof id !== 'string' || parsed === undefined) return false;
      const { force, preview } = await inspect(id, parsed);
      return force || preview.stopsUnownedSession;
    },
    async resolve(id: string, settings: Options): Promise<Options> {
      const { force, preview } = await inspect(id, settings);
      return { ...settings, ...preview.pins, approvalPreview: closePreview(preview, force) };
    },
  };
  const prune = {
    async applies(settings: unknown): Promise<boolean> {
      const parsed = asOptions(settings);
      if (parsed === undefined) return false;
      const pending = await plan(parsed);
      return pending !== undefined && pruneIds(pending).length > 0;
    },
    async resolve(settings: Options): Promise<Options> {
      const pending = await operations.previewPrune(context());
      return { ...settings, expectedIds: pruneIds(pending), approvalPreview: prunePreview(pending) };
    },
  };

  return {
    namespace: {
      close: {
        requirement: 'human',
        applies: (_input, ctx) => close.applies(ctx?.arguments[0], ctx?.arguments[1]),
        resolve: async (args) => [args[0], await close.resolve(args[0] as string, asOptions(args[1]) ?? {})],
        describe: (_input, ctx) => describe('Close worktree', asOptions(ctx?.arguments[1])?.approvalPreview),
      },
      prune: {
        requirement: 'human',
        applies: (_input, ctx) => prune.applies(ctx?.arguments[0]),
        resolve: async (args) => [await prune.resolve(asOptions(args[0]) ?? {})],
        describe: (_input, ctx) => describe('Prune worktrees', asOptions(ctx?.arguments[0])?.approvalPreview),
      },
    },
    tool: {
      requirement: 'human',
      async applies(input) {
        const params = asOptions(input);
        if (params?.action === 'close_worktree') return close.applies(params.id, params);
        if (params?.action === 'prune') return prune.applies(params);
        return false;
      },
      async resolve(args) {
        const params = asOptions(args[0]) ?? {};
        return [
          params.action === 'close_worktree'
            ? await close.resolve(String(params.id), params)
            : await prune.resolve(params),
        ];
      },
      describe(input) {
        const params = asOptions(input) ?? {};
        return describe(params.action === 'prune' ? 'Prune worktrees' : 'Close worktree', params.approvalPreview);
      },
    },
  };
}

/**
 * Pins an ungated agent prune to an empty plan, so an orphan that appears between
 * the approval check and the run is refused with `approval_stale`, not destroyed unasked.
 */
export function pinUnapprovedPrune<T extends { action: string; dryRun?: boolean; expectedIds?: string[] }>(
  params: T,
): T {
  return params.action === 'prune' && params.dryRun !== true && params.expectedIds === undefined
    ? { ...params, expectedIds: [] }
    : params;
}
