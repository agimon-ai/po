import type { SessionFrameSender } from '@agimon-ai/po-core/web';

import type { GitChangesView } from '../../../../../types/gitReview';

type Translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;

/**
 * Pure wording for what the review tab sends the agent, and the one send.
 *
 * Both messages go as `follow_up`: the host starts a turn when idle, or after
 * the current one, without treating a review send as an explicit Queue action.
 * A `prompt` frame instead fails while a turn runs.
 */

/** The opening line of a review, naming what was reviewed. */
export function reviewHeading(count: number, branch: string | undefined, base: string | undefined): string {
  const what = branch === undefined ? 'this checkout' : `branch ${branch}`;
  const against = base === undefined ? 'its uncommitted changes' : `its changes against ${base}`;
  const comments = count === 1 ? 'one review comment' : `${String(count)} review comments`;
  const address = count === 1 ? 'Please address it.' : 'Please address them all.';
  return `I reviewed ${what} (${against}) and left ${comments}. ${address}`;
}

/** What "ask agent to resolve" sends: the files, and the steps that finish a paused rebase. */
export function conflictPrompt(branch: string | undefined, conflicts: readonly string[]): string {
  const files =
    conflicts.length === 0 ? '- (git reports no unmerged paths yet)' : conflicts.map((file) => `- ${file}`).join('\n');
  return [
    `A rebase of ${branch ?? 'this checkout'} stopped on conflicts in:`,
    '',
    files,
    '',
    'Please resolve them:',
    '1. Fix the conflict markers in each file, keeping the intent of both sides.',
    '2. `git add` each resolved file.',
    '3. Run `GIT_EDITOR=true git rebase --continue`, and repeat if it stops again.',
    '',
    'Do not push. I will push from the cockpit once the rebase is done.',
  ].join('\n');
}

/** What "ask Po to stash or commit" sends when uncommitted changes block a pull or rebase. */
export function cleanTreePrompt(branch: string | undefined): string {
  return [
    `A cockpit pull or rebase of ${branch ?? 'this checkout'} stopped because there are uncommitted changes.`,
    'Please commit the finished work with a clear message, and stash anything unfinished.',
    'Do not pull, rebase or push. I will retry from the cockpit.',
  ].join('\n');
}

/**
 * The one sync the bar fills in: pull while the branch is behind (a push would
 * be rejected), push while it is only ahead or has no upstream yet. Nothing
 * while a rebase is paused, detached, or already level.
 */
export function suggestedSyncAction(changes: GitChangesView | undefined): 'pull' | 'push' | undefined {
  if (changes?.branch === undefined || changes.rebase !== undefined) return undefined;
  if (changes.upstream === undefined) return 'push';
  if (changes.upstream.behind > 0) return 'pull';
  return changes.upstream.ahead > 0 ? 'push' : undefined;
}

/** "2 to push, 1 new on origin/feat/git", or "Up to date with origin/feat/git". */
export function upstreamSummary(t: Translate, upstream: GitChangesView['upstream']): string {
  if (upstream === undefined) return t('git.ui.noUpstreamYet', 'No upstream yet');
  const parts = [
    ...(upstream.ahead > 0 ? [t('git.sync.toPush', '{count} to push', { count: upstream.ahead })] : []),
    ...(upstream.behind > 0
      ? [t('git.sync.newOn', '{count} new on {ref}', { count: upstream.behind, ref: upstream.ref })]
      : []),
  ];
  return parts.length === 0 ? t('git.sync.upToDate', 'Up to date with {ref}', { ref: upstream.ref }) : parts.join(', ');
}
/**
 * Hands one deferred follow-up to the session. Returns the reason it failed,
 * or undefined once sent. The sender throws when the session is disconnected.
 */
export function deliverToAgent(
  t: Translate,
  send: SessionFrameSender,
  sessionId: string,
  message: string,
): string | undefined {
  try {
    send(sessionId, { type: 'follow_up', message });
    return undefined;
  } catch (error) {
    return error instanceof Error
      ? error.message
      : t('git.ui.theSessionDidNotTakeTheMessage', 'The session did not take the message.');
  }
}
