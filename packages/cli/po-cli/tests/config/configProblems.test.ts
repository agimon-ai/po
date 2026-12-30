import type { ConfigDiagnostic } from '@agimon-ai/po-config/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadDomainsAsync: vi.fn(),
  loadProfilesAsync: vi.fn(),
  readPoConfigLenient: vi.fn(),
  readPoConfig: vi.fn(),
  readPresetsConfigLenient: vi.fn(),
  readPresetsConfig: vi.fn(),
}));

vi.mock('@agimon-ai/po-config/config', () => ({
  readPoConfigLenient: mocks.readPoConfigLenient,
  readPoConfig: mocks.readPoConfig,
}));
vi.mock('@agimon-ai/po-config/presets', () => ({
  readPresetsConfigLenient: mocks.readPresetsConfigLenient,
  readPresetsConfig: mocks.readPresetsConfig,
}));
vi.mock('@agimon-ai/po-config/domains', () => ({
  loadDomainsAsync: mocks.loadDomainsAsync,
}));
vi.mock('@agimon-ai/po-config/profiles', () => ({
  loadProfilesAsync: mocks.loadProfilesAsync,
}));

import { collectConfigProblemsAsync, formatConfigDiagnostic } from '../../src/cli/commands/doctor/configProblems';

function diagnostic(overrides: Partial<ConfigDiagnostic> = {}): ConfigDiagnostic {
  return {
    filePath: '/repo/.po/config.yaml',
    path: 'server.port',
    kind: 'invalid-value',
    message: 'must be a positive integer',
    severity: 'warning',
    ...overrides,
  } as ConfigDiagnostic;
}

describe('formatConfigDiagnostic', () => {
  it('avoids repeating the path for root diagnostics or messages that already include it', () => {
    expect(formatConfigDiagnostic(diagnostic({ path: '<root>', message: 'invalid YAML' }))).toBe(
      '/repo/.po/config.yaml: invalid YAML',
    );
    expect(formatConfigDiagnostic(diagnostic({ path: 'projectTrust', message: 'projectTrust must be valid' }))).toBe(
      '/repo/.po/config.yaml: projectTrust must be valid',
    );
    expect(formatConfigDiagnostic(diagnostic())).toBe(
      '/repo/.po/config.yaml: server.port (must be a positive integer)',
    );
  });
});

describe('collectConfigProblems fallback paths', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readPoConfigLenient.mockResolvedValue({ diagnostics: [] });
    mocks.readPoConfig.mockResolvedValue({});
    mocks.readPresetsConfigLenient.mockResolvedValue({ diagnostics: [] });
    mocks.readPresetsConfig.mockResolvedValue({});
    mocks.loadDomainsAsync.mockResolvedValue([]);
    mocks.loadProfilesAsync.mockResolvedValue([]);
  });

  it('captures strict async rejections and non-Error values when lenient async checks are clean', async () => {
    mocks.readPoConfig.mockRejectedValue(new Error('async strict config error'));
    mocks.readPresetsConfig.mockRejectedValue('async presets string error');
    mocks.loadDomainsAsync.mockRejectedValue(new Error('async strict config error'));
    mocks.loadProfilesAsync.mockRejectedValue(new Error('async profile failure'));

    const report = await collectConfigProblemsAsync('/repo', '/home');

    expect(report.diagnostics).toEqual([]);
    expect(report.sections['config.yaml']).toEqual(['async strict config error']);
    expect(report.sections['presets.yaml']).toEqual(['async presets string error']);
    expect(report.sections['domains.yaml']).toEqual([]);
    expect(report.sections['profiles.yaml']).toEqual(['async profile failure']);
    expect(report.problems).toEqual([
      'async strict config error',
      'async presets string error',
      'async profile failure',
    ]);
  });

  it('catches lenient async loader rejections and deduplicates suffixed config errors', async () => {
    mocks.readPoConfigLenient.mockRejectedValue(new Error('/repo/.po/config.yaml: permission denied'));
    mocks.readPresetsConfigLenient.mockRejectedValue(new Error('presets permission denied'));
    mocks.loadDomainsAsync.mockRejectedValue(new Error('permission denied'));
    mocks.loadProfilesAsync.mockRejectedValue(new Error('invalid profile entry'));

    const report = await collectConfigProblemsAsync('/repo', '/home', {});

    expect(report.sections['config.yaml']).toEqual(['/repo/.po/config.yaml: permission denied']);
    expect(report.sections['presets.yaml']).toEqual(['presets permission denied']);
    expect(report.sections['domains.yaml']).toEqual([]);
    expect(report.sections['profiles.yaml']).toEqual(['invalid profile entry']);
  });

  it('skips strict async checks when lenient async diagnostics are returned', async () => {
    const configDiag = diagnostic({ path: 'legacyKey', message: 'legacyKey is ignored' });
    const presetDiag = diagnostic({
      filePath: '/repo/.po/presets.yaml',
      path: '<root>',
      message: 'deprecated presets syntax',
    });
    mocks.readPoConfigLenient.mockResolvedValue({ diagnostics: [configDiag] });
    mocks.readPresetsConfigLenient.mockResolvedValue({ diagnostics: [presetDiag] });

    const report = await collectConfigProblemsAsync('/repo', '/home', {});

    expect(mocks.readPoConfig).not.toHaveBeenCalled();
    expect(mocks.readPresetsConfig).not.toHaveBeenCalled();
    expect(report.diagnostics).toEqual([configDiag, presetDiag]);
    expect(report.sections['config.yaml']).toEqual(['/repo/.po/config.yaml: legacyKey is ignored']);
    expect(report.sections['presets.yaml']).toEqual(['/repo/.po/presets.yaml: deprecated presets syntax']);
  });
});
