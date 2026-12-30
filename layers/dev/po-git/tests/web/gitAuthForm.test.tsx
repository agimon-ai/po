import { renderPlugin } from '@agimon-ai/po-web-dashboard/testing';
import { describe, expect, it, vi } from 'vitest';

import { GitAuthForm } from '../../src/extensions/workspaces/(frontend)/repository-settings-panel/_components/GitAuthForm';

describe('Git auth form', () => {
  it('keeps Save off until something changes and stacks the HTTPS fields on a phone', () => {
    const view = renderPlugin(GitAuthForm, {
      saved: { method: 'https', https: { host: 'github.com', username: 'me', hasToken: true } },
      saving: false,
      onSave: vi.fn(),
    });
    expect(view.error).toBeUndefined();
    expect(view.html).toMatch(/<button(?=[^>]*data-testid="git-auth-save")[^>]*disabled/u);
    expect(view.html).toContain('grid grid-cols-1 gap-3 sm:grid-cols-2');
    expect(view.html).not.toContain('git-auth-problem');
  });
});
