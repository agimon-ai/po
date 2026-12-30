import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { SOURCE_RESOLVER } from '../helpers/sourceResolver';
import { workflowScenario } from '../scenarios/harness';

const WORKFLOW = 'crash.workflow.yml';
const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const HARNESS = new URL('../scenarios/harness.ts', import.meta.url).href;

/** Two shell jobs; the second records its process group and blocks on its first run, where the owner dies. */
const CRASH = `name: Crash
jobs:
  first:
    steps:
      - name: First
        run: echo first >> "$SCENARIO_LOG"
  second:
    needs: [first]
    steps:
      - name: Second
        run: |
          echo second >> "$SCENARIO_LOG"
          folder="$(dirname "$SCENARIO_LOG")"
          if [ ! -f "$folder/once" ]; then
            touch "$folder/once"
            echo $$ > "$folder/marker.tmp" && mv "$folder/marker.tmp" "$folder/marker"
            sleep 30
          fi
`;

let root: string | undefined;
let owner: ChildProcess | undefined;
let scenario: Awaited<ReturnType<typeof workflowScenario>> | undefined;

const kill = (target: number) => {
  try {
    process.kill(target, 'SIGKILL');
  } catch {
    // Already gone.
  }
};

afterEach(async () => {
  if (owner?.pid !== undefined) kill(-owner.pid);
  const marker = root === undefined ? undefined : path.join(root, 'marker');
  // The step's own process group outlives the owner; never signal group 0, which is this test runner's.
  const group = marker !== undefined && fs.existsSync(marker) ? Number(fs.readFileSync(marker, 'utf8').trim()) : 0;
  if (Number.isInteger(group) && group > 0) kill(-group);
  await scenario?.dispose();
  if (root !== undefined) fs.rmSync(root, { recursive: true, force: true });
  root = owner = scenario = undefined;
});

describe('workflow crash restart', () => {
  it('replays only the unfinished job after the owner process is SIGKILLed', async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-crash-restart-')));
    const script = `${SOURCE_RESOLVER}
const {workflowScenario} = await import(${JSON.stringify(HARNESS)});
const s = await workflowScenario({workflows: {${JSON.stringify(WORKFLOW)}: ${JSON.stringify(CRASH)}},
  shared: ${JSON.stringify(root)}, ownPid: true});
process.stdout.write(JSON.stringify(await s.launch(${JSON.stringify(WORKFLOW)})));
setInterval(() => undefined, 60_000);`;
    // Its own process group, so one kill takes the owner down the way a crashed host goes.
    const child = (owner = spawn(
      process.execPath,
      ['--experimental-transform-types', '--no-warnings', '--input-type=module', '-e', script],
      { cwd: PACKAGE_ROOT, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
    ));
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (data: Buffer) => void (stdout += data.toString()));
    child.stderr?.on('data', (data: Buffer) => void (stderr += data.toString()));
    const exited = new Promise((resolve) => child.on('exit', resolve));
    const exitedEarly = exited.then((code) =>
      Promise.reject(new Error(`The owner exited before the kill (${String(code)}). ${stderr}`)),
    );
    exitedEarly.catch(() => undefined);

    const marker = path.join(root, 'marker');
    await Promise.race([
      vi.waitFor(() => {
        if (!fs.existsSync(marker) || stdout === '') throw new Error(`The second job has not started. ${stderr}`);
      }, 10_000),
      exitedEarly,
    ]);
    const { runKey, runId } = JSON.parse(stdout) as { runKey: string; runId: string };
    process.kill(-child.pid!, 'SIGKILL');
    await exited;

    // A new server process mounts the owner session over the same database and home, then the restart scan runs.
    const s = (scenario = await workflowScenario({ workflows: { [WORKFLOW]: CRASH }, shared: root }));
    await s.sweep('revived');

    const run = await s.untilSettled(runKey);
    expect(run).toMatchObject({ stage: 'completed', outcome: 'success' });
    expect(run.runId).not.toBe(runId);
    expect(s.shellLog()).toEqual(['first', 'second', 'second']);
    expect(await s.resumable()).toEqual([]);
    expect(s.notices).toEqual([]);
  }, 30_000);
});
