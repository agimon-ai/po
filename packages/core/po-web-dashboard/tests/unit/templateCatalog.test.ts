import {
  DEFAULT_BACKDROP_ID,
  DEFAULT_TEMPLATE_ID,
  type WebPluginDefinition,
  type WebTemplateContribution,
} from '@agimon-ai/po-core/web';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';

import {
  activateWebPluginSession,
  bindSessionWebWorkspace,
  installHostWebPlugins,
  installSessionWebPlugins,
  installWorkspaceWebPlugins,
  removeWorkspaceWebPlugins,
  nativeTemplateCatalog,
  resetWebPlugins,
  webTemplateCatalog,
} from '../../src/web/lib/pluginRegistry';
import {
  backdropId,
  bindBundledNativeTemplates,
  bundledNativeTemplate,
  bindBundledWebTemplates,
  collectWebTemplates,
  resolveBackdrop,
  resolveNativeTemplate,
  resolveWebTemplate,
} from '../../src/web/lib/templateCatalog';

const template = (id: string): WebTemplateContribution => ({
  id,
  label: id,
  description: 'Test application',
  contractVersion: 3,
  app: () => null,
});
const plugin = (id: string, templates: WebTemplateContribution[]): WebPluginDefinition => ({ id, templates });
beforeEach(() => {
  const contribution = { templates: [template(DEFAULT_TEMPLATE_ID)] };
  bindBundledWebTemplates([
    { id: 'template-advanced', host: contribution, workspace: contribution, session: contribution },
  ]);
});
afterEach(() => {
  resetWebPlugins();
  bindBundledWebTemplates([]);
});

describe('template catalog', () => {
  it('forwards a string platformNote and drops a malformed one without disabling the layout', () => {
    const catalog = collectWebTemplates([
      plugin('noted', [{ ...template('noted-layout'), platformNote: 'Your phone uses Elegant.' }]),
      plugin('broken', [{ ...template('broken-layout'), platformNote: 42 } as unknown as WebTemplateContribution]),
    ]);
    expect(catalog.diagnostics).toEqual([]);
    expect(catalog.templates.find((entry) => entry.id === 'noted-layout')?.platformNote).toBe(
      'Your phone uses Elegant.',
    );
    const broken = catalog.templates.find((entry) => entry.id === 'broken-layout');
    expect(broken).toBeDefined();
    expect(broken && 'platformNote' in broken).toBe(false);
  });

  it('discovers an independent package and keeps first ownership on duplicate IDs', () => {
    const catalog = collectWebTemplates([
      plugin('acme', [template('acme-layout')]),
      plugin('other', [template('acme-layout'), template('other-layout')]),
    ]);
    expect(catalog.templates.map((entry) => [entry.id, entry.pluginId])).toEqual([
      ['acme-layout', 'acme'],
      ['other-layout', 'other'],
    ]);
    expect(catalog.diagnostics[0]?.kind).toBe('duplicate-template');
  });

  it('isolates bad metadata and unsupported contracts', () => {
    const bad = { ...template('old'), contractVersion: 99 } as unknown as WebTemplateContribution;
    const throwing: WebPluginDefinition = {
      id: 'throwing',
      get templates(): WebTemplateContribution[] {
        throw new Error('broken metadata');
      },
    };
    const catalog = collectWebTemplates([throwing, plugin('bad', [bad]), plugin('good', [template('good-layout')])]);
    expect(catalog.templates.map((entry) => entry.id)).toEqual(['good-layout']);
    expect(catalog.diagnostics.map((entry) => entry.kind)).toEqual(['invalid-template', 'invalid-template']);
  });

  it('keeps late-bound picker copy on a registered layout and ignores invalid optional copy', () => {
    const translated: WebTemplateContribution = {
      ...template('translated'),
      translateCopy: (t) => ({ label: t('fixture.layout.label', 'Translated'), description: 'Example' }),
    };
    const invalid = { ...template('invalid'), translateCopy: true } as unknown as WebTemplateContribution;
    installHostWebPlugins([{ id: 'layouts', host: { templates: [translated, invalid] } }]);
    const { templates } = webTemplateCatalog({ scope: 'host' });
    expect(templates.find(({ id }) => id === 'translated')?.translateCopy?.(() => '布局').label).toBe('布局');
    expect(templates.find(({ id }) => id === 'invalid')).toMatchObject({ label: 'invalid' });
    expect(templates.find(({ id }) => id === 'invalid')?.translateCopy).toBeUndefined();
  });

  it('resolves configured, Advanced, deterministic fallback, and recovery without rewriting the ID', () => {
    const templates = collectWebTemplates([
      plugin('layouts', [template('z-layout'), template('a-layout'), template(DEFAULT_TEMPLATE_ID)]),
    ]).templates;
    expect(resolveWebTemplate(templates, 'z-layout').template?.id).toBe('z-layout');
    expect(resolveWebTemplate(templates, 'missing').template?.id).toBe(DEFAULT_TEMPLATE_ID);
    expect(resolveWebTemplate(templates, 'missing').warning).toContain('missing');
    expect(resolveWebTemplate(templates, undefined, [DEFAULT_TEMPLATE_ID]).template?.id).toBe('a-layout');
    expect(resolveWebTemplate([], 'missing').template).toBeUndefined();
  });

  it('defaults to Elegant regardless of template order and keeps Advanced a choice', () => {
    const advanced = template('po-template-advanced');
    const elegant = template('po-template-elegant');
    for (const entries of [
      [advanced, elegant],
      [elegant, advanced],
    ]) {
      const { templates } = collectWebTemplates([plugin('layouts', entries)]);
      expect(resolveWebTemplate(templates, undefined)).toEqual({
        template: templates.find((entry) => entry.id === elegant.id),
        warning: undefined,
      });
      expect(resolveWebTemplate(templates, advanced.id).template?.id).toBe(advanced.id);
    }
  });
  it('uses the host-supplied fallback after a composition replacement, but keeps a synchronized owner first', () => {
    installHostWebPlugins([]);
    expect(webTemplateCatalog({ scope: 'host' }).templates).toEqual([
      expect.objectContaining({ id: DEFAULT_TEMPLATE_ID, pluginId: 'template-advanced' }),
    ]);

    installHostWebPlugins([{ id: 'remote-advanced', host: { templates: [template(DEFAULT_TEMPLATE_ID)] } }]);
    expect(webTemplateCatalog({ scope: 'host' }).templates).toEqual([
      expect.objectContaining({ id: DEFAULT_TEMPLATE_ID, pluginId: 'remote-advanced' }),
    ]);
  });

  it('fills only the gaps from bundled templates, without duplicate diagnostics', () => {
    const contribution = { templates: [template('po-template-advanced'), template('po-template-elegant')] };
    bindBundledWebTemplates([{ id: 'bundled', host: contribution }]);
    installHostWebPlugins([{ id: 'host', host: { templates: [template('po-template-elegant')] } }]);
    const catalog = webTemplateCatalog({ scope: 'host' });
    expect(catalog.templates.map((entry) => [entry.id, entry.pluginId])).toEqual([
      ['po-template-elegant', 'host'],
      ['po-template-advanced', 'bundled'],
    ]);
    expect(catalog.diagnostics).toEqual([]);
  });

  it('keeps workspace and session contributions out of unrelated Settings catalogs', () => {
    installHostWebPlugins([{ id: 'global-layout', host: { templates: [template('global-layout')] } }]);
    installWorkspaceWebPlugins('one', [
      { id: 'workspace-layout', workspace: { templates: [template('workspace-layout')] } },
    ]);
    bindSessionWebWorkspace('s1', 'one');
    installSessionWebPlugins('s1', [{ id: 'session-layout', session: { templates: [template('session-layout')] } }]);
    activateWebPluginSession('s1');
    const ids = (catalog: ReturnType<typeof webTemplateCatalog>) => catalog.templates.map((entry) => entry.id);
    expect(ids(webTemplateCatalog({ scope: 'host' }))).toEqual(['global-layout', DEFAULT_TEMPLATE_ID]);
    expect(ids(webTemplateCatalog({ scope: 'workspace', workspaceId: 'two' }))).toEqual([
      'global-layout',
      DEFAULT_TEMPLATE_ID,
    ]);
    expect(ids(webTemplateCatalog({ scope: 'workspace', workspaceId: 'one' }))).toEqual([
      'global-layout',
      'workspace-layout',
      DEFAULT_TEMPLATE_ID,
    ]);
    expect(ids(webTemplateCatalog({ scope: 'session', workspaceId: 'one', sessionId: 's1' }))).toEqual([
      'global-layout',
      'workspace-layout',
      'session-layout',
      DEFAULT_TEMPLATE_ID,
    ]);
    removeWorkspaceWebPlugins('one');
    expect(ids(webTemplateCatalog({ scope: 'workspace', workspaceId: 'one' }))).toEqual([
      'global-layout',
      DEFAULT_TEMPLATE_ID,
    ]);
  });
});

describe('native template catalog', () => {
  const phone = (id: string) => ({
    id,
    label: id,
    description: 'Phone layout',
    contractVersion: 2 as const,
    screens: { sessions: () => null, session: () => null },
  });
  const ids = (catalog: { templates: readonly { id: string }[] }) => catalog.templates.map((entry) => entry.id);

  it('reads nativeTemplates at the mount, separate from web templates and without the web fallback', () => {
    installHostWebPlugins([
      { id: 'layouts', host: { templates: [template('web-only')], nativeTemplates: [phone('global-phone')] } },
    ]);
    installWorkspaceWebPlugins('one', [
      { id: 'workspace', workspace: { nativeTemplates: [phone('workspace-phone')] } },
    ]);
    expect(ids(nativeTemplateCatalog({ scope: 'host' }))).toEqual(['global-phone']);
    expect(ids(nativeTemplateCatalog({ scope: 'workspace', workspaceId: 'one' }))).toEqual([
      'global-phone',
      'workspace-phone',
    ]);
    expect(ids(webTemplateCatalog({ scope: 'host' }))).toEqual(['web-only', DEFAULT_TEMPLATE_ID]);
  });

  it('reports an invalid phone layout instead of offering it', () => {
    installHostWebPlugins([
      {
        id: 'bad',
        host: { nativeTemplates: [{ ...phone('bad'), screens: {} } as unknown as ReturnType<typeof phone>] },
      },
    ]);
    const catalog = nativeTemplateCatalog({ scope: 'host' });
    expect(catalog.templates).toEqual([]);
    expect(catalog.diagnostics.map((entry) => entry.kind)).toEqual(['invalid-template']);
  });

  it("refuses an older computer's v1 layouts and keeps the bundled v2 default whole", () => {
    const advanced = { nativeTemplates: [phone(DEFAULT_TEMPLATE_ID)] };
    bindBundledNativeTemplates([{ id: 'template-advanced', host: advanced }]);
    try {
      installHostWebPlugins([
        {
          id: 'old-computer',
          host: {
            nativeTemplates: [
              { ...phone(DEFAULT_TEMPLATE_ID), contractVersion: 1 } as unknown as ReturnType<typeof phone>,
            ],
          },
        },
      ]);
      const catalog = nativeTemplateCatalog({ scope: 'host' });
      expect(catalog.templates.map((entry) => [entry.id, entry.pluginId])).toEqual([
        [DEFAULT_TEMPLATE_ID, 'template-advanced'],
      ]);
      expect(catalog.diagnostics.map((entry) => entry.kind)).toEqual(['invalid-template']);
      expect(resolveNativeTemplate(catalog.templates, undefined)?.screens.session).toBeTypeOf('function');
    } finally {
      bindBundledNativeTemplates([]);
    }
  });

  it('falls back to the bundled Advanced like the cockpit, and resolves configured, Advanced, then first', () => {
    const advanced = { nativeTemplates: [phone(DEFAULT_TEMPLATE_ID)] };
    bindBundledNativeTemplates([{ id: 'template-advanced', host: advanced, workspace: advanced }]);
    try {
      expect(ids(nativeTemplateCatalog({ scope: 'host' }))).toEqual([DEFAULT_TEMPLATE_ID]);
      installHostWebPlugins([{ id: 'acme', host: { nativeTemplates: [phone('acme-phone')] } }]);
      const { templates } = nativeTemplateCatalog({ scope: 'workspace', workspaceId: 'one' });
      expect(templates.map((entry) => entry.id)).toEqual(['acme-phone', DEFAULT_TEMPLATE_ID]);
      expect(resolveNativeTemplate(templates, 'acme-phone')?.id).toBe('acme-phone');
      expect(resolveNativeTemplate(templates, undefined)?.id).toBe(DEFAULT_TEMPLATE_ID);
      expect(resolveNativeTemplate(templates, 'missing')?.id).toBe(DEFAULT_TEMPLATE_ID);
      expect(resolveNativeTemplate(templates, undefined, [DEFAULT_TEMPLATE_ID])?.id).toBe('acme-phone');
      expect(bundledNativeTemplate(DEFAULT_TEMPLATE_ID)?.id).toBe(DEFAULT_TEMPLATE_ID);
      expect(bundledNativeTemplate('missing')).toBeUndefined();
    } finally {
      bindBundledNativeTemplates([]);
    }
  });

  it('resolves one backdrop: configured, then the bamboo, and none on request or when nothing is installed', () => {
    const bamboo = { pluginId: 'backdrop-bamboo', id: 'bamboo' };
    const stars = { pluginId: 'acme', id: 'stars' };
    expect(resolveBackdrop([stars, bamboo], 'acme/stars')).toBe(stars);
    expect(resolveBackdrop([stars, bamboo], undefined)).toBe(bamboo);
    expect(resolveBackdrop([stars, bamboo], 'gone/away')).toBe(bamboo);
    expect(resolveBackdrop([stars, bamboo], 'none')).toBeUndefined();
    expect(resolveBackdrop([stars], undefined)).toBeUndefined();
    expect(backdropId(bamboo)).toBe(DEFAULT_BACKDROP_ID);
  });

  it('names a cloud host backdrop without the runtime host prefix, so config accepts it', () => {
    const hosted = { pluginId: '00000000-0000-4000-8000-0000000c10d0/backdrop-bamboo', id: 'bamboo' };
    expect(backdropId(hosted)).toBe(DEFAULT_BACKDROP_ID);
    expect(resolveBackdrop([hosted], undefined)).toBe(hosted);
  });
});
