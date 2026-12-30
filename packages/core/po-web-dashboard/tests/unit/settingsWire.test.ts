import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { readSettingsConfig, writeSettingsValue } from '../../src/web/lib/settingsApi';
import { settingsLockedReason } from '../../src/web/lib/settingsDraft';
import {
  repositorySettingsViewFromWire,
  settingsConfigViewFromWire,
  settingsScopeToWire,
} from '../../src/web/lib/settingsWire';

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('settings wire vocabulary', () => {
  it('reads host values and hashes', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      json({
        repoRoot: '',
        values: {
          'editor.command': { value: 'vim', origin: 'host', scope: 'host' },
        },
        hashes: { host: 'h', repository: '' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const read = await readSettingsConfig('', ['editor.command']);
    expect(read).toEqual({
      ok: true,
      config: {
        repoRoot: '',
        values: {
          'editor.command': { value: 'vim', origin: 'host', scope: 'host' },
        },
        hashes: { host: 'h', repository: '' },
      },
    });
    // A host-only key stored at host is editable on the host page and locked on a repository page.
    const entry = read.ok ? read.config.values['editor.command'] : undefined;
    expect(settingsLockedReason(entry, 'host')).toBeUndefined();
    expect(settingsLockedReason(entry, 'repository')).toBe('host only');
  });

  it('sends host scope for single-edit writes', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      json({
        repoRoot: '',
        values: {},
        hashes: { host: 'n', repository: '' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const written = await writeSettingsValue({
      repoRoot: '',
      scope: 'host',
      keyPath: ['editor', 'command'],
      value: 'nvim',
      expectedHash: 'h',
    });
    expect(written).toMatchObject({
      ok: true,
      config: { hashes: { host: 'n', repository: '' } },
    });
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(init.body as string)).toMatchObject({
      scope: 'host',
      expectedHash: 'h',
    });
    expect(settingsScopeToWire('repository')).toBe('repository');
  });

  it('normalizes repository selection origins and tolerates the new spelling', () => {
    const selection = {
      preset: { effective: 'copilot', origin: 'host' },
      domains: { origin: 'host' },
      profile: { origin: 'repository' },
    };
    expect(repositorySettingsViewFromWire({ hash: 'x', selection }).selection).toEqual({
      preset: { effective: 'copilot', origin: 'host' },
      domains: { origin: 'host' },
      profile: { origin: 'repository' },
    });
    expect(
      settingsConfigViewFromWire({
        values: {},
        hashes: { host: 'a' },
      }).hashes.host,
    ).toBe('a');
  });

  it('refuses legacy wire scopes and hash keys', () => {
    const message = "The 'global' scope was renamed to 'host'. Update this client.";
    expect(() => settingsConfigViewFromWire({ values: { key: { origin: 'global', scope: 'host' } } })).toThrow(message);
    expect(() => settingsConfigViewFromWire({ hashes: { global: 'old' } })).toThrow(message);
    expect(() => repositorySettingsViewFromWire({ selection: { preset: { origin: 'global' } } })).toThrow(message);
  });

  it('keeps fromGlobal on a default-origin value and drops anything that is not true', () => {
    const view = settingsConfigViewFromWire({
      values: {
        'voice.language': { value: 'en', origin: 'default', fromGlobal: true, scope: 'host' },
        'voice.mode': { origin: 'default', fromGlobal: 'yes', scope: 'host' },
      },
    });
    expect(view.values['voice.language']).toEqual({ value: 'en', origin: 'default', fromGlobal: true, scope: 'host' });
    expect(view.values['voice.mode']).not.toHaveProperty('fromGlobal');
  });

  it('keeps the settings vocabulary identical to po-config, its server-side source', () => {
    const block = (file: string) => {
      const text = readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');
      return text.slice(text.indexOf('/**\n * Which settings tier'));
    };
    expect(block('../../src/types/settings.ts')).toBe(block('../../../../foundations/po-config/src/types/settings.ts'));
  });
});
