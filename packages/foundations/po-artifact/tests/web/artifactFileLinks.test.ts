import { beforeEach, describe, expect, it } from 'vitest';

import { artifacts, artifactsChannel } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsStore';
import { artifactTabId } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactView';
import artifactLinks from '../../src/extensions/workspaces/sessions/(frontend)/file-links/artifacts.web';
import type { ArtifactItem } from '../../src/types/artifacts';

const item = (path: string): ArtifactItem => ({ path, name: path.split('/').at(-1) ?? path, size: 1, modifiedAt: 1 });

beforeEach(() => {
  artifacts.reset();
  artifactsChannel.apply('s1', {
    items: [item('visual-review/index.md'), item('visual-review/shot.png'), item('a/notes.md'), item('b/notes.md')],
  });
});

describe('bare artifact paths in a message', () => {
  it('resolves an exact listed path', () => {
    expect(artifactLinks.resolve('s1', 'visual-review/index.md')?.id).toBe(
      artifactTabId('s1', 'visual-review/index.md'),
    );
    expect(artifactLinks.resolve('s1', './visual-review/index.md')?.id).toBe(
      artifactTabId('s1', 'visual-review/index.md'),
    );
  });

  it('resolves a basename only when one listed file has it', () => {
    expect(artifactLinks.resolve('s1', 'index.md')?.id).toBe(artifactTabId('s1', 'visual-review/index.md'));
    expect(artifactLinks.resolve('s1', 'notes.md')).toBeUndefined();
  });

  it('resolves a folder that holds listed files, with or without a trailing slash', () => {
    for (const path of ['visual-review/', 'visual-review']) {
      const tab = artifactLinks.resolve('s1', path);
      expect(tab?.id).toBe(artifactTabId('s1', 'visual-review'));
      expect(tab?.label).toBe('visual-review');
    }
  });

  it('leaves unknown paths, identifiers and other sessions plain', () => {
    for (const path of ['useState', '--flag', 'src/index.md', 'visual', '/abs/index.md', 'runtime.ts:130']) {
      expect(artifactLinks.resolve('s1', path)).toBeUndefined();
    }
    expect(artifactLinks.resolve('s2', 'index.md')).toBeUndefined();
    expect(artifactLinks.resolve(null, 'index.md')).toBeUndefined();
  });

  it('changes the fingerprint when the listed paths change', () => {
    const before = artifactLinks.fingerprint?.('s1');
    artifactsChannel.apply('s1', { items: [item('visual-review/index.md')] });
    expect(artifactLinks.fingerprint?.('s1')).not.toBe(before);
  });
});
