import type { SettingsFieldContribution } from '@agimon-ai/po-core/web';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { FieldStatus, Origin } from '../../src/web/components/ContributedSettings';
import { InheritedHostSettings, WorkspaceOnlyHeading } from '../../src/web/features/plugins/InheritedHostSettings';

const field: SettingsFieldContribution = { id: 'lang', label: 'Language', kind: 'text', keyPath: ['voice', 'lang'] };

describe('Origin', () => {
  it('names a Global value even though its origin stays default', () => {
    const html = renderToStaticMarkup(createElement(Origin, { origin: 'default', scope: 'host', fromGlobal: true }));
    expect(html).toContain('From Global');
  });

  it('says nothing for a plain default', () => {
    expect(renderToStaticMarkup(createElement(Origin, { origin: 'default', scope: 'host' }))).toBe('');
  });

  it('keeps a host page quiet about a repository layer it cannot see', () => {
    expect(renderToStaticMarkup(createElement(Origin, { origin: 'repository', scope: 'host' }))).toBe('');
  });

  it('offers no reset for a Global value', () => {
    const html = renderToStaticMarkup(
      createElement(FieldStatus, {
        field,
        view: { value: 'en', origin: 'default', fromGlobal: true, scope: 'both' },
        scope: 'host',
        draft: undefined,
        busy: false,
        onDraft: vi.fn(),
      }),
    );
    expect(html).toContain('From Global');
    expect(html).not.toContain('settings-clear-lang');
  });
});

describe('InheritedHostSettings', () => {
  it('names host panels read-only with a way back to the computer', () => {
    const html = renderToStaticMarkup(
      createElement(InheritedHostSettings, {
        panels: [{ id: 'p', label: 'Shrink large pictures' }],
        computer: 'Studio Mac',
        onEdit: vi.fn(),
      }),
    );
    expect(html).toContain('Inherited from Studio Mac');
    expect(html).toContain('Shrink large pictures');
    expect(html).toContain('Edit on Studio Mac');
  });

  it('renders nothing when the host has no panels', () => {
    expect(
      renderToStaticMarkup(
        createElement(InheritedHostSettings, { panels: [], computer: 'Studio Mac', onEdit: vi.fn() }),
      ),
    ).toBe('');
  });

  it('heads workspace panels with the workspace name', () => {
    expect(renderToStaticMarkup(createElement(WorkspaceOnlyHeading, { workspace: 'sample-site' }))).toContain(
      'Only in sample-site',
    );
  });
});
