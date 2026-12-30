import type { Shell } from '@agimon-ai/po-agent/env';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';

import type { SessionGitStatus } from './type';

const GIT_TIMEOUT_SECONDS = 5;
const BRANCH_HEAD_PREFIX = '# branch.head ';
const BRANCH_OID_PREFIX = '# branch.oid ';
const DETACHED_HEAD = '(detached)';
const SHORT_OID_LENGTH = 7;

/**
 * Reads the branch and dirty flag for a session cwd with one `git status` call.
 * Resolves undefined when the cwd is not a git work tree, git is unavailable, or the
 * environment has no shell (the edge), which the session summary documents as "no git status".
 */
export async function readSessionGitStatus(cwd: string, shell: Shell): Promise<SessionGitStatus | undefined> {
  let stdout = '';
  const result = await shell
    .exec(
      ['git', 'status', '--porcelain=v2', '--branch', '--untracked-files=no'],
      {
        cwd,
        timeout: GIT_TIMEOUT_SECONDS,
        onOutput: (text, _context, info) => {
          if (info.stream === 'stdout') stdout += text;
        },
      },
      BACKGROUND_CONTEXT,
    )
    .catch(() => undefined);
  if (!result?.ok || result.value.exitCode !== 0) return undefined;
  let head: string | undefined;
  let oid: string | undefined;
  let dirty = false;
  for (const line of stdout.split('\n')) {
    if (line.startsWith(BRANCH_HEAD_PREFIX)) head = line.slice(BRANCH_HEAD_PREFIX.length).trim();
    else if (line.startsWith(BRANCH_OID_PREFIX)) oid = line.slice(BRANCH_OID_PREFIX.length).trim();
    else if (line !== '' && !line.startsWith('#')) dirty = true;
  }
  const branch = head === DETACHED_HEAD ? oid?.slice(0, SHORT_OID_LENGTH) : head;
  return branch ? { branch, dirty } : undefined;
}
