import { piAgentDirectory } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import type { EdgeRunnerRecord } from '../edgeBash/type';

/** Folder below the agent directory with one JSON file per finished run. The Cloudflare host routes it to its bucket. */
export const EDGE_RUN_DIRECTORY = 'po-runner-logs';
/** A finished run and its output are kept this long. */
export const EDGE_RUN_MAX_AGE_MS = 6 * 60 * 60_000;

type StoredRun = Pick<EdgeRunnerRecord, 'run' | 'output' | 'truncated' | 'droppedBytes'>;

/** Where one session's finished runs are kept in its `po/fs`. */
export function edgeRunFolder(
  path: Pick<Path.Path, 'join' | 'resolve'>,
  environment: Readonly<Record<string, string | undefined>>,
  homeDirectory: string,
  sessionId: string,
): string {
  if (!/^[a-zA-Z0-9_-]+$/u.test(sessionId)) throw new Error('Invalid runner session ID.');
  return path.join(piAgentDirectory(environment, homeDirectory, path), EDGE_RUN_DIRECTORY, sessionId);
}

function storedRun(text: string): StoredRun | undefined {
  try {
    const value = JSON.parse(text) as Partial<StoredRun> | null;
    if (typeof value?.run?.id !== 'string' || typeof value.output !== 'string') return undefined;
    return {
      run: value.run,
      output: value.output,
      truncated: value.truncated === true,
      droppedBytes: Number.isSafeInteger(value.droppedBytes) ? value.droppedBytes! : 0,
    };
  } catch {
    // A failed or partial read must not cause deletion.
    return undefined;
  }
}

/** Keeps a finished run and its bounded output, so its log is still readable after the session object restarts. */
export async function saveEdgeRun(
  fs: FileSystem,
  path: Pick<Path.Path, 'join' | 'resolve'>,
  folder: string,
  record: EdgeRunnerRecord,
): Promise<void> {
  const made = await fs.createDir(folder, { recursive: true }, BACKGROUND_CONTEXT);
  if (!made.ok) throw new Error(made.error.message);
  const stored: StoredRun = {
    run: record.run,
    output: record.output,
    truncated: record.truncated,
    droppedBytes: record.droppedBytes,
  };
  const written = await fs.writeFile(
    path.join(folder, `${record.run.id}.json`),
    JSON.stringify(stored),
    BACKGROUND_CONTEXT,
  );
  if (!written.ok) throw new Error(written.error.message);
}

export function retainedEdgeRun(run: EdgeRunnerRecord['run'], now = Date.now()): boolean {
  if (run.state === 'running') return true;
  const finished = Date.parse(run.exit?.finishedAt ?? '');
  return finished <= now && now - finished < EDGE_RUN_MAX_AGE_MS;
}

/** Only remove confirmed expired completions. The supervisor also writes live snapshots here. */
export async function loadEdgeRuns(fs: FileSystem, folder: string, now = Date.now()): Promise<EdgeRunnerRecord[]> {
  const entries = await fs.listDir(folder, BACKGROUND_CONTEXT);
  // No folder yet: this session has finished no run.
  if (!entries.ok) return [];
  const runs: EdgeRunnerRecord[] = [];
  for (const entry of entries.value) {
    if (entry.kind !== 'file' || !entry.name.endsWith('.json')) continue;
    const text = await fs.readTextFile(entry.path, BACKGROUND_CONTEXT);
    const stored = text.ok ? storedRun(text.value) : undefined;
    if (!stored || stored.run.state !== 'completed' || entry.name !== `${stored.run.id}.json`) continue;
    if (typeof stored.run.startedAt !== 'string' || !stored.run.exit) continue;
    // Only foreground runs use the command as their name. Skip redacted supervisor snapshots.
    if (typeof stored.run.command !== 'string' || stored.run.name !== stored.run.command) continue;
    if (retainedEdgeRun(stored.run, now)) runs.push({ ...stored, stop: () => undefined });
    else if (Date.parse(stored.run.exit.finishedAt) <= now - EDGE_RUN_MAX_AGE_MS)
      await fs.remove(entry.path, { recursive: false, force: true }, BACKGROUND_CONTEXT);
  }
  return runs.sort((a, b) => a.run.startedAt.localeCompare(b.run.startedAt));
}
