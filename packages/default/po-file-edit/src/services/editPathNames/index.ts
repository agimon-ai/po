import { piAgentDirectory } from '@agimon-ai/po-core/piSettings';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { SUBAGENT_CHILD_ENV, SUBAGENT_PARENT_SESSION_ENV } from '@agimon-ai/po-session/childProcess';
import type { Path } from 'effect';

/** The directory this package owns, under whichever root holds agent state. */
const STATE_DIRECTORY = 'po-file-edit';

type Environment = Readonly<Record<string, string | undefined>>;

/** A stable short name for a path or session key, so state files are found from those two alone. */
export function pathHash(value: string): string {
  return sha256(value).slice(0, 16);
}

/** A subagent child writes to its parent's timeline, so the two stay one session to every reader. */
export function sessionKeyFor(sessionId: string, environment: Environment): string {
  if (environment[SUBAGENT_CHILD_ENV]) {
    const parent = environment[SUBAGENT_PARENT_SESSION_ENV];
    if (parent) return parent;
  }
  return sessionId;
}

/** Where every session's state lives: beside the other Po packages' agent state, never in the working tree. */
export function stateDirectoryFor(path: Path.Path, environment: Environment): string {
  const home = environment.HOME ?? environment.USERPROFILE;
  const configured = environment.PI_CODING_AGENT_DIR?.trim() || environment.PO_HOME?.trim();
  const root = home && path.isAbsolute(home) ? home : configured;
  if (!root || !path.isAbsolute(root))
    throw new Error('File history requires an admitted home or absolute state directory.');
  return path.join(piAgentDirectory(environment, root, path), STATE_DIRECTORY);
}

/** Snapshots sit beside their timeline and take its name, so the two are found and cleared together. */
export function snapshotsPathOf(timelinePath: string): string {
  return `${timelinePath.replace(/\.jsonl$/u, '')}.blobs`;
}
