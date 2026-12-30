import { describe, expect, it } from 'vitest';

import {
  authorFileName,
  authorMarkdownImagePath,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorFiles';
import { authorNativeMarkdownImagePath } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorFiles.native';
import { isReadOnlyAuthorPath } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorFileSave';

describe('po-author Space Markdown image containment (Web + Native)', () => {
  it('contains Markdown relative images strictly inside the Space root on Web and Native', () => {
    expect(isReadOnlyAuthorPath('artifact:note.md')).toBe(true);
    expect(isReadOnlyAuthorPath('space:personal/note.md')).toBe(false);
    expect(authorFileName('space:personal/reports/brief.md')).toBe('brief.md');

    for (const resolveImg of [authorMarkdownImagePath, authorNativeMarkdownImagePath]) {
      expect(resolveImg('space:personal/reports/brief.md', 'chart.png')).toBe('space:personal/reports/chart.png');
      expect(resolveImg('space:personal/reports/brief.md', '../assets/logo.png')).toBe(
        'space:personal/assets/logo.png',
      );
      expect(() => resolveImg('space:personal/reports/brief.md', '../../decoy.png')).toThrow(/outside this space/u);
      expect(() => resolveImg('space:personal/brief.md', '../decoy.png')).toThrow(/outside this space/u);
      expect(() => resolveImg('space:personal/brief.md', '/etc/passwd')).toThrow(/relative path/u);
    }
  });
});
