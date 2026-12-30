import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LOG_DIR_ENV } from '../../src/exports/config';
import { RunnerPaths } from '../../src/services/runnerPaths';
import { runnerEffectsForTest } from '../doubles';
import { createTestRunnerPlatform } from '../helpers/platform';

const platform = createTestRunnerPlatform();
const makePaths = (cwd?: string) => new RunnerPaths(cwd, process.env, platform, runnerEffectsForTest());
const HOUR_MS = 60 * 60 * 1000;

let directory: string;

beforeEach(() => {
  directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-runner-paths-')));
  process.env[LOG_DIR_ENV] = path.join(directory, 'logs');
  process.env.PO_SESSION_ID = 'session-a';
  process.env.PO_SESSION_TEMP_DIR = directory;
});

afterEach(() => {
  delete process.env[LOG_DIR_ENV];
  delete process.env.PO_SESSION_ID;
  delete process.env.PO_SESSION_TEMP_DIR;
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('RunnerPaths', () => {
  it('ignores a durable log override and derives paths from admitted temp', () => {
    const paths = makePaths();
    expect(paths.logPathFor('api')).toBe(path.join(directory, 'po-runner', 'session-a', 'logs', 'api.log'));
    expect(paths.rotatedLogPathFor('api')).toBe(path.join(directory, 'po-runner', 'session-a', 'logs', 'api.log.1'));
    expect(paths.statePathFor('api')).toBe(path.join(directory, 'po-runner', 'session-a', 'runs', 'api.json'));
  });

  it('resolves the repository root from a nested directory, and the directory itself outside one', async () => {
    const repository = path.join(directory, 'repo');
    const nested = path.join(repository, 'a', 'b');
    fs.mkdirSync(nested, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repository });
    const outside = path.join(directory, 'plain');
    fs.mkdirSync(outside);

    expect(await makePaths(nested).repositoryPath()).toBe(repository);
    expect(await makePaths(outside).repositoryPath()).toBe(outside);
  });
  it('requires a session id without an override', () => {
    delete process.env[LOG_DIR_ENV];
    delete process.env.PO_SESSION_ID;
    expect(() => makePaths().logDirectory()).toThrow('PO_SESSION_ID is required');
  });

  it('does not fall back to the retired PI_SESSION_ID variable', () => {
    delete process.env[LOG_DIR_ENV];
    delete process.env.PO_SESSION_ID;
    process.env.PI_SESSION_ID = 'session-a';
    try {
      expect(() => makePaths().logDirectory()).toThrow('PO_SESSION_ID is required');
    } finally {
      delete process.env.PI_SESSION_ID;
    }
  });

  it('creates a missing session temp tree owner-only so session removal accepts it', async () => {
    const sessionTemp = path.join(directory, 'sessions', 'session-a');
    process.env.PO_SESSION_TEMP_DIR = sessionTemp;
    await makePaths().ensureDirectories();
    for (const created of [path.dirname(sessionTemp), sessionTemp, path.join(sessionTemp, 'po-runner')]) {
      expect(fs.statSync(created).mode & 0o077).toBe(0);
    }
  });

  it('sweeps completed metadata and paired logs after the TTL', async () => {
    const paths = makePaths();
    await paths.ensureDirectories();
    const statePath = paths.statePathFor('expired');
    const logPath = paths.logPathFor('expired');
    const rotatedPath = paths.rotatedLogPathFor('expired');
    fs.writeFileSync(
      statePath,
      JSON.stringify({ state: 'completed', exit: { finishedAt: new Date(Date.now() - 3 * HOUR_MS).toISOString() } }),
    );
    fs.writeFileSync(logPath, 'line\n');
    fs.writeFileSync(rotatedPath, 'older\n');
    const seal = path.join(paths.stateDirectory(), 'expired.log.done');
    fs.writeFileSync(seal, '{}');

    const result = await paths.sweepHistory(HOUR_MS);

    expect(result.errors).toEqual([]);
    expect(new Set(result.removed)).toEqual(new Set([statePath, logPath, rotatedPath, seal]));
  });

  it('sweeps completed metadata asynchronously without blocking startup', async () => {
    const paths = makePaths();
    await paths.ensureDirectories();
    const statePath = paths.statePathFor('expired-async');
    const logPath = paths.logPathFor('expired-async');
    fs.writeFileSync(
      statePath,
      JSON.stringify({ state: 'completed', exit: { finishedAt: new Date(Date.now() - 3 * HOUR_MS).toISOString() } }),
    );
    fs.writeFileSync(logPath, 'line\n');

    const result = await paths.sweepHistoryAsync(HOUR_MS);

    expect(result.errors).toEqual([]);
    expect(new Set(result.removed)).toEqual(new Set([statePath, logPath]));
  });

  it('keeps running and fresh completed history', async () => {
    const paths = makePaths();
    await paths.ensureDirectories();
    fs.writeFileSync(paths.statePathFor('running'), JSON.stringify({ state: 'running' }));
    fs.writeFileSync(
      paths.statePathFor('fresh'),
      JSON.stringify({ state: 'completed', exit: { finishedAt: new Date().toISOString() } }),
    );

    expect(await paths.sweepHistory(HOUR_MS)).toEqual({ removed: [], errors: [] });
    expect(fs.existsSync(paths.statePathFor('running'))).toBe(true);
    expect(fs.existsSync(paths.statePathFor('fresh'))).toBe(true);
  });

  it('asynchronously retains running and fresh metadata while ignoring non-metadata files', async () => {
    const paths = makePaths();
    await paths.ensureDirectories();
    const runningPath = paths.statePathFor('running-async');
    const freshPath = paths.statePathFor('fresh-async');
    const socketPath = path.join(paths.stateDirectory(), 'lifeline.sock');
    fs.writeFileSync(runningPath, JSON.stringify({ state: 'running' }));
    fs.writeFileSync(freshPath, JSON.stringify({ state: 'completed', exit: { finishedAt: new Date().toISOString() } }));
    fs.writeFileSync(socketPath, '');

    await expect(paths.sweepHistoryAsync(HOUR_MS)).resolves.toEqual({ removed: [], errors: [] });
    expect(fs.existsSync(runningPath)).toBe(true);
    expect(fs.existsSync(freshPath)).toBe(true);
    expect(fs.existsSync(socketPath)).toBe(true);
  });

  it('reports malformed retained metadata without deleting it', async () => {
    const paths = makePaths();
    await paths.ensureDirectories();
    const statePath = paths.statePathFor('broken');
    fs.writeFileSync(statePath, '{');

    const result = await paths.sweepHistory(HOUR_MS);

    expect(result.errors[0]).toContain(statePath);
    expect(fs.existsSync(statePath)).toBe(true);
  });

  it('treats a missing override directory as empty history', async () => {
    process.env[LOG_DIR_ENV] = path.join(directory, 'missing', 'logs');
    expect(await makePaths().sweepHistory(HOUR_MS)).toEqual({ removed: [], errors: [] });
  });

  it('retains a completed record whose finish time cannot be parsed', async () => {
    const paths = makePaths();
    await paths.ensureDirectories();
    const statePath = paths.statePathFor('unparseable');
    fs.writeFileSync(statePath, JSON.stringify({ state: 'completed', exit: { finishedAt: 'whenever' } }));

    expect(await paths.sweepHistory(HOUR_MS)).toEqual({ removed: [], errors: [] });
    expect(fs.existsSync(statePath)).toBe(true);
  });

  it('retains metadata that is valid JSON but not a record', async () => {
    const paths = makePaths();
    await paths.ensureDirectories();
    const statePath = paths.statePathFor('scalar');
    fs.writeFileSync(statePath, '"just a string"');

    expect(await paths.sweepHistory(HOUR_MS)).toEqual({ removed: [], errors: [] });
    expect(fs.existsSync(statePath)).toBe(true);
  });

  it('ignores files in the state directory that are not metadata', async () => {
    const paths = makePaths();
    await paths.ensureDirectories();
    const socketPath = path.join(paths.stateDirectory(), 'lifeline.sock');
    fs.writeFileSync(socketPath, '');

    expect(await paths.sweepHistory(HOUR_MS)).toEqual({ removed: [], errors: [] });
    expect(fs.existsSync(socketPath)).toBe(true);
  });

  it('sweeps a completed record whose paired logs were already removed', async () => {
    const paths = makePaths();
    await paths.ensureDirectories();
    const statePath = paths.statePathFor('logless');
    fs.writeFileSync(
      statePath,
      JSON.stringify({ state: 'completed', exit: { finishedAt: new Date(Date.now() - 3 * HOUR_MS).toISOString() } }),
    );

    const result = await paths.sweepHistory(HOUR_MS);

    expect(result.errors).toEqual([]);
    expect(result.removed).toEqual([statePath]);
  });
});
