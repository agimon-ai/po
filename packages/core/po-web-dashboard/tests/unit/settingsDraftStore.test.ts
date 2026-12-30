import type { SettingsSectionContribution } from '@agimon-ai/po-core/web';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SettingsConfigView } from '../../src/types/settings';
import { readSettingsConfig, writeSettingsValue } from '../../src/web/lib/settingsApi';
import {
  loadSettingsDraft,
  saveSettingsDraft,
  setSettingsDraft,
  settingsDraftKey,
  settingsDraftStore,
} from '../../src/web/stores/settingsDraftStore';

vi.mock('../../src/web/lib/settingsApi', () => ({ readSettingsConfig: vi.fn(), writeSettingsValue: vi.fn() }));
vi.mock('../../src/web/stores/sessionStore', () => ({ refreshSessionFacts: vi.fn() }));

const section: SettingsSectionContribution = {
  id: 'test-settings',
  label: 'Test',
  detail: 'Test configuration',
  fields: [{ id: 'model', label: 'Model', kind: 'text', keyPath: ['agent', 'model'] }],
};
const target = { section, scope: 'host' as const, repoRoot: '' };
const config: SettingsConfigView = { repoRoot: '', values: {}, hashes: { host: 'original', repository: 'repository' } };

beforeEach(() => {
  settingsDraftStore.setState(() => ({}));
  vi.mocked(readSettingsConfig).mockReset().mockResolvedValue({ ok: true, config });
  vi.mocked(writeSettingsValue).mockReset();
});

describe('dashboard settings drafts', () => {
  it('retains drafts across fresh consumers and scopes them to the edited file', async () => {
    await loadSettingsDraft(target);
    setSettingsDraft(target, section.fields[0]!, 'next-model');
    await loadSettingsDraft({ ...target });
    expect(settingsDraftStore.state[settingsDraftKey(target)]?.drafts).toEqual({ 'agent.model': 'next-model' });
    expect(settingsDraftKey({ ...target, scope: 'repository', repoRoot: '/other', workspaceId: 'other' })).not.toBe(
      settingsDraftKey(target),
    );
  });

  it('admits one save across remounts and does not erase edits made while it is pending', async () => {
    await loadSettingsDraft(target);
    setSettingsDraft(target, section.fields[0]!, 'submitted');
    let acknowledge!: (value: Awaited<ReturnType<typeof writeSettingsValue>>) => void;
    vi.mocked(writeSettingsValue).mockReturnValue(
      new Promise((resolve) => {
        acknowledge = resolve;
      }),
    );
    const pending = saveSettingsDraft(target);
    expect(settingsDraftStore.state[settingsDraftKey(target)]?.busy).toBe(true);
    expect(await saveSettingsDraft({ ...target })).toBe(false);
    await loadSettingsDraft({ ...target });
    setSettingsDraft(target, section.fields[0]!, 'newer-draft');
    acknowledge({ ok: true, config: { ...config, hashes: { ...config.hashes, host: 'saved' } } });
    expect(await pending).toBe(true);
    expect(writeSettingsValue).toHaveBeenCalledTimes(1);
    expect(vi.mocked(writeSettingsValue).mock.calls[0]?.[0]).toMatchObject({ expectedHash: 'original' });
    expect(settingsDraftStore.state[settingsDraftKey(target)]).toMatchObject({
      busy: false,
      drafts: { 'agent.model': 'newer-draft' },
    });
  });

  it('retains untouched inherited fields when save acknowledges only the edited keys', async () => {
    const untouched = { value: 'low', origin: 'host', scope: 'both' } as const;
    vi.mocked(readSettingsConfig).mockResolvedValue({
      ok: true,
      config: { ...config, values: { 'agent.thinking': untouched } },
    });
    await loadSettingsDraft(target);
    setSettingsDraft(target, section.fields[0]!, 'next-model');
    const updated = { value: 'next-model', origin: 'host', scope: 'both' } as const;
    vi.mocked(writeSettingsValue).mockResolvedValue({
      ok: true,
      config: { ...config, values: { 'agent.model': updated }, hashes: { ...config.hashes, host: 'saved' } },
    });
    expect(await saveSettingsDraft(target)).toBe(true);
    expect(settingsDraftStore.state[settingsDraftKey(target)]?.config).toMatchObject({
      values: { 'agent.model': updated, 'agent.thinking': untouched },
      hashes: { host: 'saved' },
    });
  });

  it('keeps unsaved values and the conflict visible instead of silently replacing the expected hash', async () => {
    await loadSettingsDraft(target);
    setSettingsDraft(target, section.fields[0]!, 'draft');
    vi.mocked(writeSettingsValue).mockResolvedValue({
      ok: false,
      stale: true,
      error: 'Changed elsewhere',
      hash: 'external',
    });
    expect(await saveSettingsDraft(target)).toBe(false);
    expect(settingsDraftStore.state[settingsDraftKey(target)]).toMatchObject({
      busy: false,
      error: 'Changed elsewhere',
      drafts: { 'agent.model': 'draft' },
      config: { hashes: { host: 'original' } },
    });
  });
});
