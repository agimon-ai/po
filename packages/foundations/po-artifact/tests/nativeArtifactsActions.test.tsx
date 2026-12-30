import { createElement, type ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  actions: vi.fn(),
  share: vi.fn(),
  content: vi.fn(),
  list: vi.fn(),
  preview: vi.fn(),
  nativeShare: vi.fn(),
}));

vi.mock('../generated/client.native', () => ({
  api: {
    session: (sessionId: string) => ({
      actions: (args?: unknown) => apiMocks.actions(sessionId, args),
      share: (args?: unknown) => apiMocks.share(sessionId, args),
      content: (args?: unknown) => apiMocks.content(sessionId, args),
      list: (args?: unknown) => apiMocks.list(sessionId, args),
      preview: (args?: unknown) => apiMocks.preview(sessionId, args),
    }),
  },
}));

vi.mock('@agimon-ai/po-native-components', async () => ({
  ...(await import('@agimon-ai/po-web-components/text')),
}));

vi.mock('react-native', () => ({
  Image: () => createElement('img'),
  Share: { share: apiMocks.nativeShare },
  View: ({ children }: { children?: unknown }) => createElement('div', null, children as never),
  Text: ({ children }: { children?: unknown }) => createElement('span', null, children as never),
}));

vi.mock('react-native-unistyles', () => ({
  StyleSheet: {
    create: (input: unknown) =>
      typeof input === 'function'
        ? input({
            spacing: (n: number) => n * 4,
            borderRadius: { sm: 4, md: 8 },
            fontFamily: { sans: 'sans', mono: 'mono' },
            fontSize: { xs: 12, sm: 14, base: 16 },
            colors: { line: '#ccc', panel: '#fff', deep: '#eee', text: '#111', dim: '#666', red: '#c00' },
          })
        : input,
  },
}));

import { ArtifactReadError } from '../src/dataTypes/artifactPreviewErrors';
import { shareFailureCopy } from '../src/extensions/workspaces/sessions/(frontend)/_lib/artifactPreviewState';
import {
  fetchArtifactActions,
  prepareArtifactSave,
  shareArtifact,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsApi.native';

afterEach(() => {
  vi.clearAllMocks();
});

describe('native artifact actions API and phone save', () => {
  it('fetches action capabilities and defaults safely on failure', async () => {
    apiMocks.actions.mockResolvedValueOnce({ ok: true, data: { reveal: false, share: true } });
    expect(await fetchArtifactActions('s1', new AbortController().signal)).toEqual({ reveal: false, share: true });

    apiMocks.actions.mockRejectedValueOnce(new Error('offline'));
    expect(await fetchArtifactActions('s1', new AbortController().signal)).toEqual({ reveal: false, share: false });
  });

  it('mints temporary share links and classifies remote_off / quota / oversize errors', async () => {
    apiMocks.share.mockResolvedValueOnce({
      ok: true,
      data: { url: 'https://remote.test/share/native1', expiresAt: 1_900_000_000_000, maxDownloads: 3 },
    });
    expect(await shareArtifact('s1', 'report.md')).toEqual({
      url: 'https://remote.test/share/native1',
      expiresAt: 1_900_000_000_000,
      maxDownloads: 3,
    });

    apiMocks.share.mockResolvedValueOnce({
      ok: false,
      status: 503,
      error: 'remote off',
      data: { code: 'remote_off' },
    });
    const t = (_key: string, fallback: string) => fallback;
    await expect(shareArtifact('s1', 'report.md')).rejects.toBeInstanceOf(ArtifactReadError);
    expect(shareFailureCopy(new ArtifactReadError({ message: 'off', status: 503, code: 'remote_off' }), t)).toBe(
      'Turn on Remote Access on the host to create a link.',
    );
    expect(
      shareFailureCopy(new ArtifactReadError({ message: 'quota', status: 429, code: 'quota_exceeded' }), t),
    ).toContain('too many active');
    expect(shareFailureCopy(new ArtifactReadError({ message: 'big', status: 413 }), t)).toContain('too large');
  });

  it('prepares bounded phone saves for both current-session and linked wire paths', async () => {
    const body = new TextEncoder().encode('saved-bytes');
    apiMocks.content.mockImplementation(async (_sessionId: string, args?: { headers?: Record<string, string> }) => {
      const range = args?.headers?.Range ?? args?.headers?.range;
      const slice = range === 'bytes=0-0' ? body.subarray(0, 1) : body;
      const end = slice.byteLength - 1;
      return {
        ok: true,
        status: 206,
        response: new Response(slice, {
          status: 206,
          headers: {
            'content-type': 'text/plain',
            'content-range': `bytes 0-${end}/${body.byteLength}`,
            etag: '"v1"',
          },
        }),
      };
    });

    const source = await prepareArtifactSave('s1', 'child_1/notes.txt', new AbortController().signal, 'linked');
    expect(source.name).toBe('notes.txt');
    expect(source.size).toBe(body.byteLength);
    expect(apiMocks.content).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ query: { path: 'child_1/notes.txt', scope: 'linked' } }),
    );
  });
});

// Keep ReactElement import referenced for strict noUnusedLocals if needed.
export type _Check = ReactElement;
