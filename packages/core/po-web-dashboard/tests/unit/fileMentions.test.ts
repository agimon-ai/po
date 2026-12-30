import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { beforeEach as beforeEachApiRoutes } from 'vitest';
beforeEachApiRoutes(() => bindSessionApiWorkspace(() => 'test-workspace'));
import { describe, expect, it } from 'vitest';

import { sessionAssetError } from '../../src/dataTypes/sessionAssetError';
import { sessionAssetErrorKind, sessionAttachmentUrl, sessionFileUrl } from '../../src/types/media';
import { mediaKindFor, parseFileMentions } from '../../src/web/lib/fileMentions';

describe('parseFileMentions', () => {
  it('finds @ tokens at the start and after whitespace, once each', () => {
    expect(parseFileMentions('@docs/a.svg this and @docs/a.svg again\n@notes/b.md')).toEqual([
      { path: 'docs/a.svg', kind: 'image' },
      { path: 'notes/b.md', kind: 'file' },
    ]);
  });

  it('ignores an @ inside a word, such as an email address', () => {
    expect(parseFileMentions('mail me@example.com about it')).toEqual([]);
  });

  it('sheds the punctuation a sentence hangs on a path', () => {
    expect(parseFileMentions('look at @clip.mp4, then @deck.pdf.')).toEqual([
      { path: 'clip.mp4', kind: 'video' },
      { path: 'deck.pdf', kind: 'pdf' },
    ]);
  });

  it('drops a bare @ with nothing after it', () => {
    expect(parseFileMentions('ping @ someone')).toEqual([]);
  });
});

describe('mediaKindFor', () => {
  it('classifies by extension regardless of case, and falls back to a plain file', () => {
    expect(mediaKindFor('A.PNG')).toBe('image');
    expect(mediaKindFor('a.webm')).toBe('video');
    expect(mediaKindFor('Makefile')).toBe('file');
    expect(mediaKindFor('src/x.ts')).toBe('file');
  });

  it('reads a trailing slash as a directory, whatever the last segment looks like', () => {
    expect(mediaKindFor('packages/clients/po-web/')).toBe('directory');
    expect(mediaKindFor('assets/logo.png/')).toBe('directory');
    expect(parseFileMentions('check @packages/clients/po-web/ and @src/a.ts')).toEqual([
      { path: 'packages/clients/po-web/', kind: 'directory' },
      { path: 'src/a.ts', kind: 'file' },
    ]);
  });
});

describe('sessionFileUrl', () => {
  it('encodes both the session and the path', () => {
    expect(sessionFileUrl('s 1', 'docs/a b.svg')).toBe(
      '/api/workspaces/test-workspace/sessions/s%201/file?path=docs%2Fa%20b.svg',
    );
  });

  it('routes space references, and the old host shelf as Personal, to the session-scoped Space route', () => {
    expect(sessionFileUrl('s1', '@artifact:host/plans/a b.md')).toBe(
      '/api/plugins/space/sessions/s1/content?space=personal&path=plans%2Fa%20b.md',
    );
    expect(sessionFileUrl('s1', '@space:team/a.md')).toBe(
      '/api/plugins/space/sessions/s1/content?space=team&path=a.md',
    );
  });

  it('keeps the qualified session id so a remote Space read routes to its owning host', () => {
    expect(sessionFileUrl('11111111-1111-4111-8111-111111111111/s1', 'space:team/a.md')).toBe(
      '/api/plugins/space/sessions/11111111-1111-4111-8111-111111111111%2Fs1/content?space=team&path=a.md',
    );
  });

  it('reads an uploaded attachment from its session and classifies failures by status', () => {
    const url = sessionAttachmentUrl('s1', '/tmp/po/a b.png');
    expect(url).toBe('/api/workspaces/test-workspace/sessions/s1/attachments?path=%2Ftmp%2Fpo%2Fa%20b.png');
    expect(sessionAssetErrorKind(url, 404)).toBe('expired');
    expect(sessionAssetErrorKind(sessionFileUrl('s1', 'a.png'), 404)).toBe('not-found');
    expect(sessionAssetErrorKind(url, 401)).toBe('no-access');
    expect(sessionAssetErrorKind(url, 403)).toBe('no-access');
    expect(sessionAssetErrorKind(url, undefined)).toBe('offline');
    expect(sessionAssetErrorKind(url, 502)).toBe('failed');
    expect(sessionAssetError(url, 404)).toMatchObject({ kind: 'expired', status: 404, retryable: false });
    expect(sessionAssetError(url, 500).retryable).toBe(true);
    expect(sessionAssetError(url, undefined).retryable).toBe(true);
  });

  it('keeps session artifact references on the session artifact route', () => {
    expect(sessionFileUrl('s1', 'artifact:plans/a.md')).toBe(
      '/api/workspaces/test-workspace/sessions/s1/plugins/artifacts/content?path=plans%2Fa.md',
    );
  });
});
