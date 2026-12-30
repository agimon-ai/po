import { t } from '@agimon-ai/po-core/web';
import { describe, expect, it, vi } from 'vitest';

import { browseSettingsSection } from '../../src/extensions/(frontend)/_lib/browseSettings';
import { readBrowseConfig, writeBrowseValue } from '../../src/extensions/(frontend)/setting/_lib/browsePanel';

const config = () =>
  Response.json({
    values: {
      'browse.engine': { value: 'cloak', origin: 'host' },
      'browse.fallback': { value: 'chrome-for-testing', origin: 'default' },
    },
    hashes: { host: 'hash-1' },
  });

describe('native Browser control settings', () => {
  it('uses the supplied translator for settings and request failures', async () => {
    const translate: typeof t = (key, _fallback, vars) => `${key}:${vars?.status ?? ''}`;
    expect(browseSettingsSection(translate).label).toBe('browse.settings.controlLower:');
    expect(browseSettingsSection(translate).fields[0]?.label).toBe('browse.ui.browserEngine:');
    expect(await readBrowseConfig(translate, async () => new Response(null, { status: 503 }))).toEqual({
      ok: false,
      error: 'browse.request.status:503',
    });
  });
  it('reads only the host browser keys and retains the hash', async () => {
    const request = vi.fn(async () => config());
    expect(await readBrowseConfig(t, request)).toEqual({
      ok: true,
      config: { values: { engine: 'cloak' }, hash: 'hash-1' },
    });
    expect(request).toHaveBeenCalledWith('/api/settings?repoRoot=&key=browse.engine&key=browse.fallback');
  });

  it('writes through step-up with optimistic concurrency, then re-reads', async () => {
    const request = vi.fn().mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(config());
    expect((await writeBrowseValue(t, request, 'fallback', null, 'hash-1')).ok).toBe(true);
    expect(request).toHaveBeenNthCalledWith(1, '/api/settings/value', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        repoRoot: '',
        scope: 'host',
        keyPath: ['browse', 'fallback'],
        value: null,
        expectedHash: 'hash-1',
      }),
    });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('never reports success for a conflict, denial, cancelled step-up or malformed response', async () => {
    const conflict = vi.fn(async () => new Response(null, { status: 409 }));
    expect(await writeBrowseValue(t, conflict, 'engine', 'cloak', 'old')).toMatchObject({ ok: false, conflict: true });
    expect(conflict).toHaveBeenCalledTimes(1);
    expect(
      await writeBrowseValue(
        t,
        async () => Response.json({ error: 'Denied' }, { status: 403 }),
        'engine',
        'cloak',
        'h',
      ),
    ).toEqual({ ok: false, error: 'Denied' });
    expect(
      (
        await writeBrowseValue(
          t,
          async () => {
            throw new Error('cancelled');
          },
          'engine',
          'cloak',
          'h',
        )
      ).ok,
    ).toBe(false);
    expect((await readBrowseConfig(t, async () => Response.json({ values: {} }))).ok).toBe(false);
  });

  it('refuses values outside the offered choices before sending', async () => {
    const request = vi.fn(async () => config());
    expect((await writeBrowseValue(t, request, 'engine', 'unknown', 'h')).ok).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it('verifies a write whose answer was lost before trying it once more', async () => {
    const landed = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method) throw new Error('offline');
      return config();
    });
    expect((await writeBrowseValue(t, landed, 'engine', 'cloak', 'h')).ok).toBe(true);
    expect(landed.mock.calls.filter(([, init]) => init?.method)).toHaveLength(1);

    let writes = 0;
    const lost = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method && writes++ === 0) throw new Error('offline');
      return config();
    });
    await writeBrowseValue(t, lost, 'engine', 'chrome-for-testing', 'h');
    expect(writes).toBe(2);
    expect(lost.mock.calls.filter(([, init]) => init?.method).at(-1)?.[1]?.body as string).toContain('hash-1');
  });

  it('never retries a write the server answered', async () => {
    for (const status of [409, 403]) {
      const request = vi.fn(async () => Response.json({ error: 'No' }, { status }));
      expect((await writeBrowseValue(t, request, 'engine', 'cloak', 'h')).ok).toBe(false);
      expect(request).toHaveBeenCalledTimes(1);
    }
  });
});
