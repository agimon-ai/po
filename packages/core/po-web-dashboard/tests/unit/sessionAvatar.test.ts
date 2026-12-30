import { browserTransport } from '@agimon-ai/po-web-security/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadSessionAvatar, readSessionIconVersion } from '../../src/web/lib/sessionAvatar';

vi.mock('@agimon-ai/po-core/web', () => ({ sessionApiPath: () => '/sessions/s1' }));
vi.mock('@agimon-ai/po-web-security/browser', () => ({
  browserTransport: {
    fetch: async () => new Response('fixture', { headers: { 'Content-Type': 'image/png' } }),
  },
}));

describe('loadSessionAvatar', () => {
  const decode = vi.fn<() => Promise<void>>();
  beforeEach(() => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:portrait');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.stubGlobal(
      'Image',
      class {
        src = '';
        decode = decode;
      },
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    decode.mockReset();
  });

  it('recovers the late icon version only for the same session, workspace and profile', async () => {
    const row = { id: 's1', workspaceId: 'w1', profile: { name: 'po', iconVersion: 'v2' } };
    const fetch = vi.spyOn(browserTransport, 'fetch');
    const read = () => readSessionIconVersion('s1', 'w1', 'po', new AbortController().signal);
    for (const change of [
      { id: 's2' },
      { workspaceId: 'w2' },
      { profile: { name: 'other', iconVersion: 'v2' } },
      { profile: { name: 'po' } },
    ]) {
      fetch.mockResolvedValueOnce(Response.json({ ...row, ...change }));
      await expect(read()).resolves.toBeUndefined();
    }
    fetch.mockResolvedValueOnce(Response.json(row));
    await expect(read()).resolves.toBe('v2');
    expect(fetch).toHaveBeenLastCalledWith('/sessions/s1', expect.objectContaining({ cache: 'no-store' }));
  });

  it('transfers ownership only after decode succeeds', async () => {
    decode.mockResolvedValueOnce(undefined);
    await expect(loadSessionAvatar('s1', 'v1')).resolves.toBe('blob:portrait');
    expect(decode).toHaveBeenCalledOnce();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  });

  it('revokes corrupt images and propagates decode errors for candidate failover', async () => {
    const error = new DOMException('invalid PNG', 'EncodingError');
    decode.mockRejectedValueOnce(error);
    await expect(loadSessionAvatar('s1', 'v1')).rejects.toBe(error);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:portrait');
  });

  it('revokes the portrait when cancelled during decode', async () => {
    const controller = new AbortController();
    decode.mockImplementationOnce(async () => controller.abort());
    await expect(loadSessionAvatar('s1', 'v1', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:portrait');
  });
});
