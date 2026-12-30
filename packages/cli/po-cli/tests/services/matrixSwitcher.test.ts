import { disposeHarnessStateAsync, loadHarnessStateAsync } from '@agimon-ai/po-config/harnessStore';
import type { PresetsConfig } from '@agimon-ai/po-config/presets';
import { applyPresetAsync } from '@agimon-ai/po-config/selectionSwitch';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { afterEach, describe, expect, it } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import { projectHarnessEnvironment } from '../../src/exports/harnessState';
import { extensionLayers, needsRelaunch } from '../../src/exports/matrixSwitcher';

const config: PresetsConfig = {
  layers: {
    scaffolding: { baseDirectory: '/repo', hookGroups: ['scaffolding'] },
    guardrails: { baseDirectory: '/repo', extensions: ['repositoryHooks'], hookGroups: ['guardrails'] },
    'vibe-lint': { baseDirectory: '/repo', packages: ['@agimon-ai/vibe-lint'] },
    task: { baseDirectory: '/repo', packages: ['@agimon-ai/po-task'] },
    team: { baseDirectory: '/repo', packages: ['@agimon-ai/po-team'] },
  },
  defaultPreset: 'copilot',
  preset: {
    copilot: {
      description: 'Copilot test mode.',
      layers: ['guardrails', 'vibe-lint', 'scaffolding', 'task'],
    },
    marketing: { description: 'Marketing test mode.', layers: ['task'] },
  },
};

const environments: Record<string, string | undefined>[] = [];
const harnessHost = () => {
  const temporaryDirectory = cliHost.runtime.temporaryDirectory;
  if (temporaryDirectory === undefined) throw new Error('Test requires cliHost.runtime.temporaryDirectory.');
  return { pid: cliHost.hostProcess.pid, temporaryDirectory };
};

afterEach(async () => {
  const fs = cliHost.files();
  while (environments.length > 0) {
    await disposeHarnessStateAsync(fs, environments.pop()!, BACKGROUND_CONTEXT, cliHost.path, harnessHost());
  }
});

describe('base switching', () => {
  it('ignores legacy hook environment when applying another base', async () => {
    const environment: Record<string, string | undefined> = { PO_HOOKS_ENABLED: '0' };
    environments.push(environment);
    const fs = cliHost.files();
    const initial = await loadHarnessStateAsync(
      fs,
      environment,
      BACKGROUND_CONTEXT,
      undefined,
      cliHost.path,
      harnessHost(),
    );

    await applyPresetAsync(
      fs,
      config,
      'copilot',
      initial.state,
      BACKGROUND_CONTEXT,
      { environment, host: harnessHost() },
      cliHost.path,
    );

    expect(
      (await loadHarnessStateAsync(fs, environment, BACKGROUND_CONTEXT, undefined, cliHost.path, harnessHost())).state,
    ).toMatchObject({
      preset: 'copilot',
      layers: ['guardrails', 'vibe-lint', 'scaffolding', 'task'],
    });
  });

  it('refreshes the child extension projection with a reloaded composition', async () => {
    const environment: Record<string, string | undefined> = {};
    environments.push(environment);
    const fs = cliHost.files();
    projectHarnessEnvironment({ childExtensions: ['/child/old.mjs'] }, environment, cliHost.path);
    const initial = await loadHarnessStateAsync(
      fs,
      environment,
      BACKGROUND_CONTEXT,
      undefined,
      cliHost.path,
      harnessHost(),
    );

    await applyPresetAsync(
      fs,
      config,
      'marketing',
      initial.state,
      BACKGROUND_CONTEXT,
      {
        environment,
        host: harnessHost(),
        compositionFingerprint: 'candidate-fingerprint',
        childExtensions: ['/child/config.mjs', '/child/task.mjs'],
      },
      cliHost.path,
    );

    expect(
      (await loadHarnessStateAsync(fs, environment, BACKGROUND_CONTEXT, undefined, cliHost.path, harnessHost())).state,
    ).toMatchObject({
      preset: 'marketing',
      compositionFingerprint: 'candidate-fingerprint',
      childExtensions: ['/child/config.mjs', '/child/task.mjs'],
    });
  });
});

describe('extension-set staleness', () => {
  it('counts only layers that contribute extensions or packages', () => {
    expect(extensionLayers(config, ['guardrails', 'vibe-lint', 'scaffolding'])).toEqual(['guardrails', 'vibe-lint']);
    expect(extensionLayers(config, ['scaffolding'])).toEqual([]);
    expect(extensionLayers(config, ['unknown'])).toEqual([]);
  });

  it('does not demand a relaunch for a hook-only change', () => {
    expect(needsRelaunch(config, ['guardrails'], ['guardrails', 'scaffolding'])).toBe(false);
  });

  it('demands a relaunch when the extension set changes', () => {
    expect(needsRelaunch(config, ['guardrails'], ['guardrails', 'vibe-lint'])).toBe(true);
    expect(needsRelaunch(config, ['guardrails'], [])).toBe(true);
    expect(needsRelaunch(config, ['task'], ['task', 'team'])).toBe(true);
  });

  it('treats authored activation ordering as part of the extension closure', () => {
    expect(needsRelaunch(config, ['vibe-lint', 'guardrails'], ['guardrails', 'vibe-lint'])).toBe(true);
  });
});
