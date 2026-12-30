import { describe, expect, it, vi } from 'vitest';

import {
  BG_THRESHOLD_MS_ENV,
  DEFAULT_BG_THRESHOLD_MS,
  DEFAULT_LOG_MAX_BYTES,
  DEFAULT_LOG_TTL_MS,
  DEFAULT_RESULT_MAX_BYTES,
  getBackgroundThresholdMs,
  getLogMaxBytes,
  getLogTtlMs,
  getResultMaxBytes,
  LOG_MAX_BYTES_ENV,
  LOG_TTL_MS_ENV,
  RESULT_MAX_BYTES_ENV,
} from '../src/exports/config';
import { runnerEffectsForTest } from './doubles';

const cases = [
  {
    name: 'background threshold',
    read: getBackgroundThresholdMs,
    env: BG_THRESHOLD_MS_ENV,
    fallback: DEFAULT_BG_THRESHOLD_MS,
  },
  { name: 'result ceiling', read: getResultMaxBytes, env: RESULT_MAX_BYTES_ENV, fallback: DEFAULT_RESULT_MAX_BYTES },
  { name: 'log ceiling', read: getLogMaxBytes, env: LOG_MAX_BYTES_ENV, fallback: DEFAULT_LOG_MAX_BYTES },
  { name: 'log retention', read: getLogTtlMs, env: LOG_TTL_MS_ENV, fallback: DEFAULT_LOG_TTL_MS },
];

describe.each(cases)('$name', ({ read, env, fallback }) => {
  it('falls back when unset', () => {
    expect(read({})).toBe(fallback);
  });

  it('does not inherit process overrides', () => {
    vi.stubEnv(env, '1234');
    try {
      expect(read()).toBe(fallback);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reads a positive override', () => {
    expect(read({ [env]: '1234' })).toBe(1234);
  });

  it.each(['', '0', '-1', 'soon'])('falls back on the unusable value %j', (value) => {
    expect(read({ [env]: value })).toBe(fallback);
  });
});

it('copies and freezes dependency settings without changing legacy reader defaults', async () => {
  const { createRunnerDependencies } = await import('../src/services/runnerDependencies/sync');
  const { getRunnerSettings, setRunnerSettings } = await import('../src/services/runnerConfig');
  const patterns = ['FIRST'];
  const settings = { maxResultBytes: 1234, errorPatterns: patterns };
  const container = createRunnerDependencies({ effects: runnerEffectsForTest(), environment: {}, settings });
  const previous = getRunnerSettings();
  try {
    settings.maxResultBytes = 9999;
    patterns.push('SECOND');
    setRunnerSettings({ maxResultBytes: 5678 });
    expect(() => container.paths).toThrow('admitted working directory');
    expect(container.settings).toEqual({ maxResultBytes: 1234, errorPatterns: ['FIRST'] });
    expect(Object.isFrozen(container.settings)).toBe(true);
    expect(Object.isFrozen(container.settings?.errorPatterns)).toBe(true);
    expect(getResultMaxBytes({}, container.settings)).toBe(1234);
    expect(getResultMaxBytes({ PO_RUNNER_RESULT_MAX_BYTES: '4321' }, container.settings)).toBe(4321);
    expect(getResultMaxBytes({})).toBe(5678);
    expect(createRunnerDependencies({ effects: runnerEffectsForTest(), environment: {} }).settings).toBeUndefined();
  } finally {
    setRunnerSettings(previous);
  }
});
