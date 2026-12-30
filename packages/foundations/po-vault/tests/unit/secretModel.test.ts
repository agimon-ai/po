import { registerLocaleCatalog, resetLocaleForTests, setLocale, t } from '@agimon-ai/po-core/web';
import { afterEach, describe, expect, it } from 'vitest';

import {
  entryDetail,
  entryId,
  moveCopy,
  protectionCopy,
  savedCount,
} from '../../src/extensions/(frontend)/setting/_lib/vaultSettingsModel';
import {
  EMPTY_SECRET_DRAFT,
  savedSecretsOf,
  secretNameOf,
  secretPutRequest,
  secretReference,
} from '../../src/extensions/workspaces/sessions/(frontend)/fill/_lib/secretModel';

const draft = { ...EMPTY_SECRET_DRAFT, name: 'GITHUB_LOGIN', value: 'hunter2' };

afterEach(() => resetLocaleForTests());

describe('localized vault presentation', () => {
  it('keeps identifiers intact and formats copy and dates in the selected language', () => {
    const entry = { namespace: 'mcp.github', key: 'oauth', revision: 2, updatedAt: 0, shared: false };
    expect(savedCount([entry], t)).toBe('1 saved');
    expect(protectionCopy(t).loading.title).toBe('Opening the vault');
    registerLocaleCatalog('zh-CN', {
      'vault.ui.openingTheVault': '正在打开凭据库',
      'vault.ui.savedCount': '已保存 {count} 项',
      'vault.ui.entryDetail': '更新于 {date} · 版本 {revision}',
      'vault.ui.shareWithYourAccountConfirm': '共享到你的账户？',
    });
    setLocale('zh-CN');
    expect(protectionCopy(t).loading.title).toBe('正在打开凭据库');
    expect(savedCount([], t)).toBe('已保存 0 项');
    expect(savedCount([entry, entry], t)).toBe('已保存 2 项');
    const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(0));
    expect(entryDetail(entry, t, 'zh-CN')).toBe(`更新于 ${date} · 版本 2`);
    expect(moveCopy(entry, t).title).toBe('共享到你的账户？');
    expect(entryId(entry)).toBe('mcp.github/oauth');
    expect(secretReference('GITHUB_LOGIN')).toBe('{{ secrets.GITHUB_LOGIN }}');
    // An untranslated message keeps its English fallback.
    expect(moveCopy(entry, t).confirm).toBe('Share secret');
  });
});

describe('composer secret model', () => {
  it('builds the vault entry po-profile resolves, with origins normalised from what the person typed', () => {
    const result = secretPutRequest(
      { ...draft, sites: 'github.com, https://github.com/login http://localhost:3000', iosApps: 'com.github.app' },
      true,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.request).toMatchObject({
      namespace: 'secrets',
      key: 'GITHUB_LOGIN',
      expectRevision: null,
      shared: true,
    });
    expect(JSON.parse(result.request.text)).toEqual({
      value: 'hunter2',
      purposes: ['browser', 'input'],
      allowedOrigins: ['https://github.com', 'http://localhost:3000'],
      allowedTargets: { ios: ['com.github.app'] },
    });
  });

  it('keeps an apps-only secret off the browser', () => {
    const result = secretPutRequest({ ...draft, macApps: 'com.example.desktop' }, false);
    expect(result.ok && JSON.parse(result.request.text)).toEqual({
      value: 'hunter2',
      purposes: ['input'],
      allowedTargets: { computer: ['com.example.desktop'] },
    });
  });

  it.each([
    [{ name: 'github' }, 'name'],
    [{ value: '' }, 'value'],
    [{}, 'sites'],
    [{ sites: '*.github.com' }, 'sites'],
    [{ sites: 'ftp://github.com' }, 'sites'],
    [{ sites: 'https://me:pw@github.com' }, 'sites'],
    [{ sites: 'github.com', iosApps: 'not an id!' }, 'iosApps'],
  ])('refuses %j at %s', (change, field) => {
    expect(secretPutRequest({ ...draft, ...change }, false)).toMatchObject({ ok: false, field });
  });

  it('names, references and lists only secrets', () => {
    expect(secretNameOf('github login-2')).toBe('GITHUB_LOGIN_2');
    expect(secretReference('GITHUB_LOGIN')).toBe('{{ secrets.GITHUB_LOGIN }}');
    expect(
      savedSecretsOf({
        protection: 'keyring',
        account: false,
        entries: [
          { namespace: 'secrets', key: 'A', revision: 1, updatedAt: 0, shared: true },
          { namespace: 'mcp.github', key: 'oauth', revision: 1, updatedAt: 0, shared: false },
        ],
      }),
    ).toEqual([{ name: 'A', shared: true }]);
  });
});
