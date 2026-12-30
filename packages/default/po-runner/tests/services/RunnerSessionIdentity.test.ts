import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PO_SESSION_TEMP_DIR } from '@agimon-ai/po-core/platform';
import * as childProcess from '@agimon-ai/po-session/childProcess';
import { afterEach, describe, expect, it } from 'vitest';

import { PO_SESSION_TEMP_DIR_ENV, SUBAGENT_ROOT_SESSION_ENV } from '../../src/constants/session';
import { createRunnerDependencies } from '../../src/services/runnerDependencies/sync';
import { RunnerPaths } from '../../src/services/runnerPaths';
import { resolveRootSessionId } from '../../src/services/session';
import { runnerEffectsForTest } from '../doubles';
import { createTestRunnerPlatform } from '../helpers/platform';

const platform = createTestRunnerPlatform();
const directories: string[] = [];
function directory(): string {
  const result = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-identity-'));
  directories.push(result);
  return result;
}
afterEach(() => {
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('runner session identity', () => {
  it('uses each admitted cwd and environment without inheriting ambient state', async () => {
    const root = directory();
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    fs.mkdirSync(first);
    fs.mkdirSync(second);
    execFileSync('git', ['init', '-q', first]);
    execFileSync('git', ['init', '-q', second]);
    const agentA = path.join(root, 'agent-a');
    const agentB = path.join(root, 'agent-b');
    const a = createRunnerDependencies({
      effects: runnerEffectsForTest(),
      cwd: first,
      environment: { PO_SESSION_TEMP_DIR: agentA, PI_CODING_AGENT_DIR: '/durable/agent', PO_SESSION_ID: 'a' },
    });
    const b = createRunnerDependencies({
      effects: runnerEffectsForTest(),
      cwd: second,
      environment: { PO_SESSION_TEMP_DIR: agentB, PI_CODING_AGENT_DIR: '/durable/agent', PO_SESSION_ID: 'b' },
    });

    expect(await a.paths.repositoryPath()).toBe(fs.realpathSync(first));
    expect(await b.paths.repositoryPath()).toBe(fs.realpathSync(second));
    expect(a.paths.stateDirectory()).toBe(path.join(agentA, 'po-runner', 'a', 'runs'));
    expect(b.paths.stateDirectory()).toBe(path.join(agentB, 'po-runner', 'b', 'runs'));
  });

  it('ignores log and agent overrides outside each session temp directory', () => {
    const root = directory();
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    const a = new RunnerPaths(
      first,
      { PO_SESSION_TEMP_DIR: first, PO_RUNNER_LOG_DIR: 'logs', PO_SESSION_ID: 'a' },
      platform,
    );
    const b = new RunnerPaths(
      second,
      { PO_SESSION_TEMP_DIR: second, PO_RUNNER_LOG_DIR: 'logs', PO_SESSION_ID: 'b' },
      platform,
    );
    expect(a.logDirectory()).toBe(path.join(first, 'po-runner', 'a', 'logs'));
    expect(b.logDirectory()).toBe(path.join(second, 'po-runner', 'b', 'logs'));
    expect(a.stateDirectory()).toBe(path.join(first, 'po-runner', 'a', 'runs'));
    expect(b.stateDirectory()).toBe(path.join(second, 'po-runner', 'b', 'runs'));
  });

  it('does not discover or remove historical Git-directory state', async () => {
    const repository = directory();
    execFileSync('git', ['init', '-q', repository]);
    const legacy = path.join(repository, '.git', 'doom-runner');
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'history'), 'untouched');
    const paths = new RunnerPaths(
      repository,
      {
        PI_CODING_AGENT_DIR: directory(),
        PO_SESSION_TEMP_DIR: directory(),
        PO_SESSION_ID: 'fresh',
      },
      platform,
    );
    await paths.ensureDirectories();
    expect(paths.stateDirectory()).not.toContain('.git');
    expect((await paths.sweepHistory(0)).errors).toEqual([]);
    expect(fs.readFileSync(path.join(legacy, 'history'), 'utf8')).toBe('untouched');
  });

  it('keeps its light copies of the po-core session contract in step', () => {
    expect(PO_SESSION_TEMP_DIR_ENV).toBe(PO_SESSION_TEMP_DIR);
    expect(SUBAGENT_ROOT_SESSION_ENV).toBe(childProcess.SUBAGENT_ROOT_SESSION_ENV);
    for (const [current, environment] of [
      [' own ', {}],
      ['own', { [SUBAGENT_ROOT_SESSION_ENV]: ' root ' }],
      ['own', { [SUBAGENT_ROOT_SESSION_ENV]: '  ' }],
    ] as const) {
      expect(resolveRootSessionId(current, environment)).toBe(childProcess.resolveRootSessionId(current, environment));
    }
    expect(() => resolveRootSessionId(' ', {})).toThrow('non-empty current session id');
  });
});
